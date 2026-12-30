import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const TARGET_COMMENT = /^\s*\/\/\s*team-hub-mcp-target:\s*(.+?)\s*$/m;
const MAX_FINGERPRINT_BYTES = 64 * 1024 * 1024;
const RUNTIME_PROBE_TIMEOUT_MS = 2000;

function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function packageRootFor(targetPath) {
  return path.resolve(path.dirname(targetPath), '..', '..');
}

function readManifest(root) {
  const manifestPath = path.join(root, 'orca-plugin.json');
  if (!fileExists(manifestPath)) {
    throw new Error('Team-Hub 激活目标缺少 orca-plugin.json。');
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('Team-Hub 激活目标的插件清单无效。');
  }
  const servers = Array.isArray(manifest?.contributes?.mcpServers)
    ? manifest.contributes.mcpServers
    : [];
  if (
    manifest?.id !== 'team-hub' ||
    manifest?.main !== 'src/plugin/worker.js' ||
    !servers.some((server) => server?.name === 'team-hub')
  ) {
    throw new Error('MCP 激活目标不是受信任的 Team-Hub 插件包。');
  }
  return { manifest, manifestPath };
}

function listPackageFiles(root) {
  const files = [];
  const visit = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error('MCP 激活目标包含不受信任的软链。');
      }
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  visit(path.join(root, 'src'));
  for (const name of ['package.json', 'orca-plugin.json']) {
    const file = path.join(root, name);
    if (fileExists(file)) files.push(file);
  }
  return files.sort();
}

function packageFingerprint(root) {
  const hash = createHash('sha256');
  let totalBytes = 0;
  for (const file of listPackageFiles(root)) {
    const relative = path.relative(root, file);
    const content = fs.readFileSync(file);
    totalBytes += content.byteLength;
    if (totalBytes > MAX_FINGERPRINT_BYTES) {
      throw new Error('MCP 激活目标过大，拒绝加载。');
    }
    hash.update(relative);
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function trustedTarget(targetPath) {
  const realTarget = fs.realpathSync(targetPath);
  const root = fs.realpathSync(packageRootFor(realTarget));
  const expected = path.join(root, 'src', 'mcp', 'server.js');
  if (realTarget !== expected || !fileExists(realTarget)) {
    throw new Error('MCP 激活目标必须是插件包内的 src/mcp/server.js。');
  }
  const { manifest } = readManifest(root);
  return {
    target: realTarget,
    root,
    fingerprint: packageFingerprint(root),
    packageVersion: String(manifest.version || ''),
  };
}

export function resolveActiveRuntimeSpec({ currentSourcePath, env = process.env } = {}) {
  if (!currentSourcePath || !path.isAbsolute(currentSourcePath)) {
    throw new Error('缺少当前 Team-Hub MCP 源码路径。');
  }
  let fallback = null;
  let fallbackError = null;
  try {
    fallback = trustedTarget(currentSourcePath);
  } catch (err) {
    fallbackError = err;
  }
  const homeBase = env.TEAM_HUB_HOME || path.join(os.homedir(), '.team-hub');
  const entryPath = path.join(homeBase, 'mcp-entry.mjs');
  if (!fileExists(entryPath)) {
    if (fallback) return fallback;
    throw fallbackError;
  }

  let raw;
  try {
    raw = fs.readFileSync(entryPath, 'utf8');
  } catch {
    if (fallback) return fallback;
    throw fallbackError;
  }
  const match = raw.match(TARGET_COMMENT);
  if (!match?.[1] || !path.isAbsolute(match[1])) {
    if (fallback) return fallback;
    throw new Error('Team-Hub MCP 入口缺少合法的激活目标。');
  }
  try {
    return trustedTarget(match[1].trim());
  } catch (err) {
    if (fallback) return fallback;
    throw err;
  }
}

function idKey(id) {
  return `${typeof id}:${JSON.stringify(id)}`;
}

function internalError(id, message) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32001, message },
  };
}

class RuntimeProcess {
  constructor(spec, { env, generation, hostPid }) {
    this.spec = spec;
    this.env = env;
    this.generation = generation;
    this.hostPid = hostPid;
    this.child = null;
    this.buffer = '';
    this.pending = new Map();
    this.stderr = '';
    this.exitError = null;
  }

  async start() {
    const childEnv = {
      ...this.env,
      TEAM_HUB_MCP_WORKER: '1',
      TEAM_HUB_MCP_SUPPRESS_READY: '1',
      TEAM_HUB_RUNTIME_HOST_PID: String(this.hostPid),
      TEAM_HUB_RUNTIME_GENERATION: String(this.generation),
      TEAM_HUB_RUNTIME_SOURCE_SHA256: this.spec.fingerprint,
      TEAM_HUB_RUNTIME_PACKAGE_VERSION: this.spec.packageVersion,
    };
    this.child = spawn(process.execPath, ['--no-warnings', this.spec.target], {
      cwd: this.spec.root,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.#readStdout(chunk));
    this.child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-4000);
    });
    this.child.on('error', (err) => this.#failPending(err));
    this.child.on('exit', (code, signal) => {
      if (code !== 0 || signal) {
        this.exitError = new Error(`MCP runtime exited (${code ?? 'null'}/${signal || 'none'}).`);
      }
      this.#failPending(this.exitError || new Error('MCP runtime exited.'));
    });
    await new Promise((resolve, reject) => {
      const onSpawn = () => {
        cleanup();
        resolve();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        this.child.off('spawn', onSpawn);
        this.child.off('error', onError);
      };
      this.child.once('spawn', onSpawn);
      this.child.once('error', onError);
    });
    await this.request(
      { jsonrpc: '2.0', id: '__team_hub_runtime_probe__', method: 'ping' },
      { timeoutMs: RUNTIME_PROBE_TIMEOUT_MS }
    );
    return this;
  }

  #readStdout(chunk) {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const raw = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!raw) continue;
      let message;
      try {
        message = JSON.parse(raw);
      } catch {
        this.#failPending(new Error('MCP runtime returned non-JSON stdout.'));
        continue;
      }
      const id = message?.id;
      const pending = this.pending.get(idKey(id));
      if (pending) {
        this.pending.delete(idKey(id));
        if (pending.timer) clearTimeout(pending.timer);
        pending.resolve(message);
      }
    }
  }

  #failPending(error) {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(message, { timeoutMs = 0 } = {}) {
    if (!this.child?.stdin || this.child.exitCode !== null || this.child.killed) {
      return Promise.reject(this.exitError || new Error('MCP runtime is unavailable.'));
    }
    const expectsResponse = Object.prototype.hasOwnProperty.call(message, 'id');
    const raw = `${JSON.stringify(message)}\n`;
    if (!expectsResponse) {
      this.child.stdin.write(raw);
      return Promise.resolve(null);
    }
    const key = idKey(message.id);
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pending.delete(key)) return;
          reject(new Error(`MCP runtime probe timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
      }
      this.pending.set(key, pending);
      try {
        this.child.stdin.write(raw, (err) => {
          if (err) {
            this.pending.delete(key);
            if (pending.timer) clearTimeout(pending.timer);
            reject(err);
          }
        });
      } catch (err) {
        this.pending.delete(key);
        if (pending.timer) clearTimeout(pending.timer);
        reject(err);
      }
    });
  }

  async close() {
    if (!this.child || this.child.exitCode !== null) return;
    this.#failPending(new Error('MCP runtime closed after a safe request boundary.'));
    const child = this.child;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      child.stdin.end();
    } catch {
      // The child may have exited between the guard and stdin.end().
    }
    await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (child.exitCode === null) child.kill('SIGTERM');
  }
}

export function startStdioHost({ currentSourcePath, env = process.env } = {}) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  let active = null;
  let generation = 0;

  const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

  const ensureRuntime = async () => {
    let spec;
    try {
      spec = resolveActiveRuntimeSpec({ currentSourcePath, env });
    } catch (err) {
      if (active) return active;
      throw err;
    }
    const key = `${spec.target}:${spec.fingerprint}`;
    if (active?.key === key) return active.runtime;
    const next = new RuntimeProcess(spec, {
      env,
      generation: generation + 1,
      hostPid: process.pid,
    });
    try {
      await next.start();
    } catch (err) {
      await next.close();
      if (active) return active.runtime;
      throw err;
    }
    const previous = active?.runtime || null;
    generation += 1;
    active = { key, runtime: next };
    if (previous) await previous.close();
    return next;
  };

  const processLine = async (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      message = null;
    }
    const isNotification = Boolean(message && !Object.prototype.hasOwnProperty.call(message, 'id'));
    let runtime;
    try {
      runtime = await ensureRuntime();
    } catch (err) {
      if (!isNotification) {
        write(internalError(message?.id ?? null, `无法加载受信任的 Team-Hub MCP 运行时：${err.message}`));
      }
      return;
    }
    try {
      const response = await runtime.request(
        message || { jsonrpc: '2.0', id: null, method: '__invalid_json__' }
      );
      if (response) write(response);
    } catch (err) {
      if (!isNotification) {
        write(internalError(message?.id ?? null, `Team-Hub MCP 请求未完成：${err.message}`));
      }
    }
  };

  rl.on('line', (rawLine) => {
    chain = chain.then(() => processLine(rawLine)).catch((err) => {
      console.error(`[team-hub-mcp] stable host error: ${err.message}`);
    });
  });

  const shutdown = async () => {
    try {
      await chain;
      await active?.runtime.close();
    } catch (err) {
      console.error(`[team-hub-mcp] stable host shutdown error: ${err.message}`);
    }
  };

  rl.on('close', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    shutdown().finally(() => process.exit(0));
  });

  console.error('[team-hub-mcp] Stable stdio host ready');
}
