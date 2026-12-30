// The installer embeds this module verbatim in the private, atomic mcp-entry.mjs.
// Keep the connection independent of the lifetime of its original package.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const PROBE_MS = 1500;
const HEADER = '// team-hub-mcp-target: ';
const BOOT = 'src/mcp/runtime-loader.js';
const BRIDGE = 'src/mcp/runtime-worker.js';
const HOOKS = 'src/mcp/runtime-hooks.js';
const SERVER = 'src/mcp/server.js';

function checkFile(file, limit) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > limit || !(st.mode & 0o444) ||
      fs.realpathSync(file) !== file || (process.getuid && (st.mode & 0o022))) {
    throw new Error('Invalid MCP package file');
  }
  return st;
}

// Keep the bytes we verified. A later directory replacement must never change
// the dependency graph of a running request (including lazy imports).
export function activationFor(root) {
  if (!path.isAbsolute(root) || /[\r\n\u2028\u2029]/.test(root) || fs.realpathSync(root) !== root) {
    throw new Error('Invalid MCP plugin root');
  }
  const files = new Map();
  const hash = createHash('sha256');
  let remaining = 32 * 1024 * 1024;
  function read(name) {
    const file = path.join(root, name);
    const stat = checkFile(file, remaining);
    const bytes = fs.readFileSync(file);
    if (stat.size !== bytes.length) throw new Error('Incomplete package');
    remaining -= bytes.length;
    hash.update(name).update('\0').update(createHash('sha256').update(bytes).digest());
    return bytes.toString('utf8');
  }

  const manifest = JSON.parse(read('orca-plugin.json'));
  const pkg = JSON.parse(read('package.json'));
  const command = manifest.contributes?.mcpServers?.find(s => s.name === 'team-hub');
  if (manifest.id !== 'team-hub' || manifest.main !== 'src/plugin/worker.js' ||
      manifest.execution !== 'trusted-worker' || pkg.name !== 'team-hub' || pkg.type !== 'module' ||
      !pkg.version || manifest.version !== pkg.version || command?.command !== 'node' ||
      !command.args?.some(arg => arg.includes('mcp-entry.mjs'))) {
    throw new Error('Invalid Team-Hub package');
  }

  function visit(dir) {
    const folder = path.join(root, dir);
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('Unexpected source link');
    for (const item of fs.readdirSync(folder, { withFileTypes: true }).sort((a,b) =>
      Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))) {
      const name = dir + '/' + item.name;
      if (item.isDirectory()) visit(name);
      else if (!item.isFile()) throw new Error('Unexpected source file');
      else if (/\.[cm]?js$/.test(name)) files.set(name, read(name));
    }
  }
  visit('src');
  for (const name of [SERVER, BOOT, BRIDGE, HOOKS, manifest.main, 'src/core/engine.js', 'src/core/db.js']) {
    if (!files.get(name)) throw new Error('Incomplete Team-Hub package');
  }
  const target = path.join(root, SERVER);
  const digest = hash.digest('hex');
  const key = createHash('sha256').update(target).update('\0').update(digest).digest('hex');
  const launcher = [
    HEADER + target, '// team-hub-activation-v1: ' + key, files.get(BOOT),
    'export function startStdioServer() { return startStdioHost(fileURLToPath(import.meta.url)); }',
    'if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) startStdioServer();',
    '',
  ].join('\n');
  if (Buffer.byteLength(launcher) > 512 * 1024) throw new Error('MCP entry too large');
  return { root, target, launcher, key, digest, files, version: manifest.version };
}

export function activePackage(entry) {
  const stat = checkFile(entry, 512 * 1024);
  const directory = fs.statSync(path.dirname(entry));
  if (process.getuid && (stat.uid !== process.getuid() || directory.uid !== process.getuid() ||
      (directory.mode & 0o022))) throw new Error('Unsafe MCP launcher directory');
  const text = fs.readFileSync(entry, 'utf8');
  if (!/^\/\/ team-hub-mcp-target: [^\r\n]+\n\/\/ team-hub-activation-v1: [0-9a-f]{64}\n/.test(text)) {
    throw new Error('Incomplete activation');
  }
  const target = text.slice(HEADER.length, text.indexOf('\n'));
  const root = path.dirname(path.dirname(path.dirname(target)));
  if (target !== path.join(root, SERVER)) throw new Error('Invalid MCP target');
  const spec = activationFor(root);
  // Neither an old comment nor a partially installed tree authorizes code.
  if (spec.launcher !== text) throw new Error('MCP activation mismatch');
  return spec;
}

function moduleUrl(source) {
  return new URL('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

// A single request is dispatched at a time. Only preparation is timed out.
// A worker has no access to the client's streams and runs no plugin lifecycle.
class Runtime {
  constructor(spec, generation, entry) {
    this.key = spec.key;
    this.worker = new Worker(moduleUrl(spec.files.get(BRIDGE)), {
      execArgv: [], stdin: true, stdout: true, stderr: true,
      workerData: {
        hooks: moduleUrl(spec.files.get(HOOKS)).href,
        root: pathToFileURL(spec.root + path.sep).href,
        entry, key: spec.key,
        files: spec.files,
        runtime: {
          host_pid: process.pid, runtime_generation: generation, runtime_switch_count: generation - 1,
          active_source_sha256: spec.digest, active_package_version: spec.version,
        },
      },
    });
    this.worker.stdin.end();
    this.worker.stdout.resume();
    this.worker.stderr.resume();
    this.worker.on('error', () => this.fail());
    this.worker.on('exit', () => this.fail());
    this.worker.on('messageerror', () => this.fail());
    this.worker.on('message', packet => {
      if (!this.waiter || packet?.kind !== this.waiter.kind) return this.fail();
      this.waiter.resolve(packet);
      this.waiter = null;
    });
  }

  fail() {
    this.failed = true;
    this.waiter?.reject(new Error('MCP runtime unavailable'));
    this.waiter = null;
  }

  wait(kind) {
    return new Promise((resolve, reject) => {
      if (this.failed || this.waiter) return reject(new Error('MCP runtime unavailable'));
      this.waiter = { kind, resolve, reject };
    });
  }

  async prepare() {
    const timeout = setTimeout(() => this.fail(), PROBE_MS);
    try {
      const { tools } = await this.wait('ready');
      if (!Array.isArray(tools) || !tools.some(tool => tool.name === 'team_status') ||
          new Set(tools.map(tool => tool.name)).size !== tools.length ||
          !tools.every(tool => tool.name && tool.inputSchema?.required?.includes('worktree_path'))) {
        throw new Error('Invalid MCP tools');
      }
      this.tools = JSON.stringify(tools);
    } finally {
      clearTimeout(timeout);
    }
  }

  async request(message, retained) {
    this.worker.postMessage({ message, retained });
    const { response } = await this.wait('reply');
    if (!response || response.id !== message.id || response.jsonrpc !== '2.0' ||
        ('result' in response) === ('error' in response)) throw new Error('Invalid MCP response');
    return response;
  }

  async close() {
    if (!this.failed) {
      // The active handler has already finished. Give SQLite a chance to close.
      const deadline = setTimeout(() => this.fail(), 250);
      try {
        this.worker.postMessage({ close: true });
        await this.wait('closed');
      } catch { /* A failed candidate has no live request. */ }
      finally { clearTimeout(deadline); }
    }
    await this.worker.terminate();
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function send(packet) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(packet) + '\n', err => err ? reject(err) : resolve());
  });
}

let started = false;
export async function startStdioHost(entry) {
  if (started) return;
  started = true;
  let active;
  let generation = 0;
  let initialized = false;
  let previousTools;
  let failedKey;
  let retryAfter = 0;

  async function select() {
    let candidate;
    let spec;
    try {
      spec = activePackage(entry);
      if (active?.key === spec.key && !active.failed) return true;
      if (spec.key === failedKey && Date.now() < retryAfter) return false;
      candidate = new Runtime(spec, generation + 1, entry);
      await candidate.prepare();
      // Don't publish a candidate superseded while its imports were loading.
      if (candidate.failed || activePackage(entry).key !== spec.key) throw new Error('Activation changed');
    } catch {
      if (candidate) {
        candidate.fail();
        await candidate.close();
        failedKey = spec.key;
        retryAfter = Date.now() + 3000;
      }
      return false;
    }
    const old = active;
    active = candidate;
    generation++;
    failedKey = undefined;
    await old?.close();
    return true;
  }

  async function handle(line) {
    let message;
    try { message = JSON.parse(line); }
    catch { return send(rpcError(null, -32700, 'Parse error')); }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return send(rpcError(null, -32600, 'Invalid Request'));
    }
    // No supported notification carries business work. In particular never
    // dispatch a tools/call without an id, even when boot has failed.
    if (!Object.hasOwn(message, 'id')) return;
    const { id, method } = message;
    if (typeof id !== 'string' && typeof id !== 'number' && id !== null) {
      return send(rpcError(null, -32600, 'Invalid Request'));
    }
    if (active?.failed) {
      await active.close();
      active = null;
    }
    const current = await select();
    if (!active || active.failed) return send(rpcError(id, -32001, 'No verified Team-Hub runtime'));
    if (initialized && active.tools !== previousTools) {
      await send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
    previousTools = active.tools;
    let response;
    try {
      response = await active.request(message, !current);
    } catch {
      // An operation may already have committed. Never retry this frame.
      active.fail();
      await active.close();
      active = null;
      return send(rpcError(id, -32002, 'Outcome unknown. Check the ledger before retrying.'));
    }
    if (method === 'initialize' && response.result) {
      initialized = true;
      response.result.capabilities.tools.listChanged = true;
    }
    await send(response);
  }

  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const stop = () => { process.stdin.pause(); input.close(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    for await (const line of input) {
      if (line.trim()) await handle(line);
    }
  } catch {
    process.stderr.write('Team-Hub MCP transport closed. Verify pending receipts.\n');
  } finally {
    stop();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await active?.close();
  }
}
