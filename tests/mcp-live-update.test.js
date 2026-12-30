import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeAllDbs } from '../src/core/db.js';
import { ensurePlugAndPlayBootstrap } from '../src/core/catalog.js';
import { provisionGitTeamProject } from '../src/core/provision.js';

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

function copyPackage(source, target) {
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(path.join(source, 'src'), path.join(target, 'src'), { recursive: true });
  for (const file of ['orca-plugin.json', 'package.json']) {
    fs.copyFileSync(path.join(source, file), path.join(target, file));
  }
}

class JsonRpcClient {
  constructor(child) {
    this.child = child;
    this.buffer = '';
    this.waiters = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(JSON.parse(line));
      }
    });
    child.stdout.on('error', (err) => this.#fail(err));
    child.on('error', (err) => this.#fail(err));
    child.on('exit', (code) => {
      if (code !== 0) this.#fail(new Error(`MCP host exited ${code}`));
    });
  }

  #fail(error) {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  request(message) {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  notify(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async close() {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await new Promise((resolve, reject) => {
      this.child.once('error', reject);
      this.child.once('close', resolve);
    });
  }
}

function startHost({ packageRoot, hubHome, direct }) {
  const entry = path.join(hubHome, 'mcp-entry.mjs');
  const executable = direct ? path.join(packageRoot, 'src', 'mcp', 'server.js') : entry;
  const child = spawn(process.execPath, ['--no-warnings', executable], {
    cwd: packageRoot,
    env: {
      ...process.env,
      TEAM_HUB_HOME: hubHome,
      ORCA_USER_DATA_PATH: path.dirname(hubHome),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new JsonRpcClient(child);
}

async function initialize(client) {
  const response = await client.request({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'task008-live-update-test', version: '1' },
    },
  });
  assert.equal(response.result.serverInfo.name, 'team-hub');
  assert.equal(response.result.serverInfo.version, '1.5.1');
  client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function toolList(client, id) {
  const response = await client.request({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
  assert.equal(response.result.tools.length, 11);
  return response.result.tools;
}

async function runtimeMetadata(client, id, worktreePath) {
  const response = await client.request({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: {
      name: 'team_status',
      arguments: { worktree_path: worktreePath },
    },
  });
  const payload = JSON.parse(response.result.content[0].text);
  return payload.mcp_runtime;
}

test('stable stdio host switches same-path source and dependency fingerprints without reconnecting', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task008-live-update-')));
  const packageRoot = path.join(base, 'package');
  const hubHome = path.join(base, '.team-hub');
  const repoRoot = path.join(base, 'projects', 'mcp-probe');
  fs.mkdirSync(path.dirname(repoRoot), { recursive: true });
  fs.mkdirSync(path.join(base, 'worktrees'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repoRoot]);
  execFileSync('git', ['-C', repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    'commit', '--allow-empty', '-qm', 'initial']);
  const project = await provisionGitTeamProject({
    repoPath: repoRoot,
    roles: ['lead'],
    env: { TEAM_HUB_HOME: hubHome, ORCA_USER_DATA_PATH: base },
  });
  const probeWorktree = project.members[0].worktree_path;
  copyPackage(PROJECT_ROOT, packageRoot);
  ensurePlugAndPlayBootstrap({ pluginRoot: packageRoot, env: { TEAM_HUB_HOME: hubHome } });

  t.after(() => {
    closeAllDbs();
    fs.rmSync(base, { recursive: true, force: true });
  });

  for (const direct of [false, true]) {
    const client = startHost({ packageRoot, hubHome, direct });
    await initialize(client);
    const beforeTools = await toolList(client, direct ? 10 : 2);
    const beforeRuntime = await runtimeMetadata(client, direct ? 11 : 3, probeWorktree);
    assert.equal(beforeRuntime.host_pid > 0, true);
    assert.equal(beforeRuntime.runtime_generation, 1);
    assert.match(beforeRuntime.active_source_sha256, /^[0-9a-f]{64}$/);
    assert.equal(beforeRuntime.active_package_version, '1.1.0');
    assert.match(beforeRuntime.recovery_guidance.safe_boundary, /下一次安全调用/);

    const serverPath = path.join(packageRoot, 'src', 'mcp', 'server.js');
    const originalServer = fs.readFileSync(serverPath, 'utf8');
    fs.writeFileSync(
      serverPath,
      originalServer.replace(
        'Inspect live project status',
        'Inspect live project status after a same-path runtime update'
      ),
      'utf8'
    );
    const afterTools = await toolList(client, direct ? 12 : 4);
    assert.notDeepEqual(afterTools, beforeTools);
    const afterRuntime = await runtimeMetadata(client, direct ? 13 : 5, probeWorktree);
    assert.equal(afterRuntime.host_pid, beforeRuntime.host_pid);
    assert.equal(afterRuntime.runtime_generation, 2);
    assert.notEqual(afterRuntime.pid, beforeRuntime.pid);

    const governancePath = path.join(packageRoot, 'src', 'core', 'governance.js');
    const originalGovernance = fs.readFileSync(governancePath, 'utf8');
    fs.writeFileSync(governancePath, `${originalGovernance}\n// dependency fingerprint probe\n`, 'utf8');
    const dependencyRuntime = await runtimeMetadata(client, direct ? 14 : 6, probeWorktree);
    assert.equal(dependencyRuntime.host_pid, beforeRuntime.host_pid);
    assert.equal(dependencyRuntime.runtime_generation, 3);
    assert.notEqual(dependencyRuntime.pid, afterRuntime.pid);

    fs.writeFileSync(serverPath, 'export default ;\n', 'utf8');
    const retainedTools = await toolList(client, direct ? 15 : 7);
    assert.deepEqual(retainedTools, afterTools);
    const retainedRuntime = await runtimeMetadata(client, direct ? 16 : 8, probeWorktree);
    assert.equal(retainedRuntime.runtime_generation, 3);
    assert.equal(retainedRuntime.host_pid, beforeRuntime.host_pid);
    assert.equal(retainedRuntime.recovery_guidance.unsupported_host.length > 0, true);

    fs.writeFileSync(serverPath, originalServer, 'utf8');
    fs.writeFileSync(governancePath, originalGovernance, 'utf8');
    await client.close();
  }
});
