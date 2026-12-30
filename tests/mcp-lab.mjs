import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensurePlugAndPlayBootstrap } from '../src/core/catalog.js';
import { closeAllDbs, getProjectDbById, runImmediateTransaction } from '../src/core/db.js';
import { createTask, enqueuePendingDelivery, listQueuedDeliveries, manageEpic } from '../src/core/engine.js';
import { bindPrimaryChatSession, provisionGitTeamProject } from '../src/core/provision.js';
import { activationFor } from '../src/mcp/runtime-loader.js';

export const here = fileURLToPath(new URL('..', import.meta.url));
export const modes = ['manifest', 'direct'];
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const packet = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });

export function copyPackage(source, target) {
  for (const name of ['src', 'orca-plugin.json', 'package.json']) {
    fs.cpSync(path.join(source, name), path.join(target, name), { recursive: true });
  }
  return target;
}

// Match JSON-RPC IDs by type and value. Fail on any unsolicited stdout,
// duplicate response, missing final line or second handshake.
function connection(mode, pkg, env, cwd) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'orca-plugin.json')));
  const server = manifest.contributes.mcpServers.find(s => s.name === 'team-hub');
  assert.equal(server.command, 'node');
  assert.deepEqual(server.args.slice(0, 2), ['--no-warnings','-e']);
  const args = mode === 'manifest' ? server.args : ['--no-warnings', path.join(env.TEAM_HUB_HOME, 'mcp-entry.mjs')];
  const child = spawn(process.execPath, args, { env, cwd, stdio: ['pipe','pipe','pipe'] });
  const exited = once(child, 'close');
  const pending = new Map();
  const received = [], sent = [], changes = [];
  let fault;
  const stats = { handshakes:0 };
  function failed(err) {
    fault ||= err;
    for (const p of pending.values()) p.reject(fault);
    pending.clear();
  }
  child.stderr.resume();
  child.stdin.on('error', failed);
  child.on('error', failed);
  child.on('close', () => { if (pending.size) failed(new Error('EOF during request')); });
  createInterface({ input:child.stdout }).on('line', line => {
    try {
      const response = JSON.parse(line);
      assert.equal(response.jsonrpc, '2.0');
      if (response.method === 'notifications/tools/list_changed' && !('id' in response)) {
        changes.push(received.length);
        return;
      }
      assert.ok(pending.has(response.id), 'unmatched or duplicate frame');
      received.push(response.id);
      pending.get(response.id).resolve(response);
      pending.delete(response.id);
    } catch { failed(new Error('Unexpected MCP stdout or response id')); }
  });
  function rpc(request) {
    if (fault) throw fault;
    const { id } = request;
    if (request.method === 'initialize') assert.equal(++stats.handshakes,1);
    if (id === undefined) {
      child.stdin.write(JSON.stringify(request) + '\n');
      return;
    }
    assert.ok(!pending.has(id));
    sent.push(id);
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => failed(new Error('Missing reply ' + id)), 9000);
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify(request) + '\n');
    }).finally(() => clearTimeout(timer));
  }
  async function close() {
    child.stdin.end();
    // Only a test child created here can be cleaned up on a test timeout.
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
    try {
      const [code] = await exited;
      if (fault) throw fault;
      assert.equal(code, 0);
      assert.deepEqual(received, sent);
    } finally { clearTimeout(timeout); }
  }
  return {
    child, rpc, received, changes, close, stats,
    async init() {
      const reply = await rpc(packet(1, 'initialize', { protocolVersion:'2025-03-26',
        capabilities:{}, clientInfo:{ name:'local-test', version:'1' } }));
      assert.equal(reply.result.serverInfo.name, 'team-hub');
      assert.equal(reply.result.capabilities.tools.listChanged, true);
      rpc(packet(undefined, 'notifications/initialized'));
      return reply.result.serverInfo.version;
    },
    async list(id) {
      const reply = await rpc(packet(id, 'tools/list'));
      assert.ok(reply.result?.tools);
      return reply.result.tools;
    },
  };
}

export async function lab(mode, run, { first = here, second = here, web = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-check-')));
  const home = path.join(root, 'home');
  const env = { PATH: process.env.PATH, HOME:root, TMPDIR:root, TEAM_HUB_HOME:home,
    ORCA_USER_DATA_PATH:path.join(root, 'orca') };
  if (process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = '1';
  const entry = path.join(home, 'mcp-entry.mjs');
  let client;
  try {
    const repo = path.join(root, 'sample');
    execFileSync('git', ['init','-qb','main',repo]);
    execFileSync('git', ['-C',repo,'-c','user.name=Test','-c','user.email=test@example.org',
      'commit','--allow-empty','-qm','start']);
    const project = await provisionGitTeamProject({ repoPath:repo, templateId:'core_team', env });
    const role = name => project.members.find(m => m.role === name).worktree_path;
    const { epic } = await manageEpic({ worktreePath:role('lead'), action:'create', title:'MCP',
      goal:'Verify updates', archSpec:'Local transports', env });
    const { task } = await createTask({ worktreePath:role('pm'), epicId:epic.id, title:'Check a connection',
      description:'Local round trip', decisionScope:'routine', assigneeRole:'general_dev', env });
    const { db } = await getProjectDbById(project.project_id, { env });
    runImmediateTransaction(db, tx => enqueuePendingDelivery(tx, {
      targetRole:'pm', dedupKey:'held', body:'retain',
    }));
    const queue = listQueuedDeliveries(db, 'pm').map(row => row.id);
    const a = copyPackage(first, path.join(root, 'release a'));
    const b = copyPackage(second, path.join(root, 'release b'));
    const installers = new Map();
    if (first !== here || second !== here) {
      for (const dir of [a,b]) {
        const catalog = await import(pathToFileURL(path.join(dir,'src/core/catalog.js')));
        installers.set(dir,catalog.ensurePlugAndPlayBootstrap);
      }
    }
    const boot = (pluginRoot, installer = pluginRoot) => {
      const activate = installers.get(installer) || ensurePlugAndPlayBootstrap;
      return activate({ pluginRoot, env }).mcp_entry_updated;
    };
    assert.equal(boot(a), true);
    assert.equal(boot(a), false);
    const worktree = role('general_dev');
    const caller = { worktree_path:worktree, claimed_role:'general_dev' };
    const sessionId = randomUUID();
    await bindPrimaryChatSession({ projectId:project.project_id, role:'general_dev', sessionId, env });
    const clientEnv = { ...env, ORCA_AGENT_SESSION_ID:sessionId, TEAM_HUB_MCP_SERVER_PATH:path.join(repo, 'server.js') };
    if (web) clientEnv.TEAM_HUB_WEB_LEAD = '1';
    client = connection(mode, a, clientEnv, worktree);
    const request = (id, name, args) => packet(id, 'tools/call', { name, arguments:{ ...caller, ...args } });
    async function call(id, name, args) {
      const frame = await client.rpc(request(id, name, args));
      assert.ok(!frame.error && frame.result?.isError === false, 'failed call ' + id);
      const body = JSON.parse(frame.result.content[0].text);
      const member = db.prepare('SELECT orca_chat_session_id FROM member_profiles WHERE role=?').get('general_dev');
      assert.ok(member.orca_chat_session_id === sessionId);
      assert.equal(body.identity.role, 'general_dev');
      assert.equal(body.identity.worktreeRoot, worktree);
      assert.equal(body.mcp_runtime.host_pid, client.child.pid);
      assert.equal(body.mcp_runtime.governance_checks, true);
      return body;
    }
    let token;
    async function claim(id) {
      const body = await call(id, 'task_claim', { task_id:task.id, branch_name:'team/update' });
      assert.ok(body.claimed && body.lease_token);
      token = body.lease_token;
    }
    async function status(id) {
      const body = await call(id, 'team_status', { include_events:false });
      assert.ok(body.role_guide && Array.isArray(body.governance_warnings));
      assert.equal(body.project.project_id, project.project_id);
      if (token) {
        const active = body.my_active_tasks.find(item => item.task_id === task.id);
        assert.ok(active && active.lease_token === token && active.branch_name === 'team/update');
      }
      return body.mcp_runtime;
    }
    const comment = { task_id:task.id, action:'comment', comment_body:'one', expected_version:2 };
    await run({ ...client, root, a, b, entry, home, boot, claim, status, call, request, comment, db });
    assert.deepEqual(listQueuedDeliveries(db, 'pm').map(row => row.id), queue);
  } finally {
    try { await client?.close(); }
    finally { closeAllDbs(); fs.rmSync(root, { recursive:true, force:true }); }
  }
}

// Wait for the real handler's atomic registry update under an isolated SQLite
// writer lock. This proves the request started on A before we activate B.
export async function roundTrip(f, verify = () => {}) {
  const { a,b,boot,status,list,rpc,comment,call,request,db } = f;
  const version = await f.init();
  const toolsA = await list(2);
  assert.equal(toolsA.length, 11);
  await f.claim(3);
  const before = await status(4);
  assert.equal(before.active_source_sha256, activationFor(a).digest);
  assert.equal(before.runtime_generation, 1);
  const registry = path.join(f.home,'registry.json');
  const inode = fs.statSync(registry).ino;
  db.exec('BEGIN IMMEDIATE');
  let results;
  try {
    const write = call(5,'task_arbitrate',comment);
    write.catch(() => {}); // Retain the assertion for Promise.all below while we hold the lock.
    const limit = Date.now() + 2500;
    while (fs.statSync(registry).ino === inode && Date.now() < limit) await sleep(5);
    assert.notEqual(fs.statSync(registry).ino, inode);
    assert.equal(boot(b), true);
    results = Promise.all([write, status(6), list('6'), rpc(packet(7,'ping'))]);
    results.catch(() => {});
    await sleep(1600);
  } finally { db.exec('ROLLBACK'); }
  const [written, after, toolsB, ping] = await results;
  assert.equal(written.mcp_runtime.runtime_generation, 1);
  assert.equal(written.mcp_runtime.active_source_sha256, before.active_source_sha256);
  assert.equal(after.runtime_generation, 2);
  assert.equal(after.active_source_sha256, activationFor(b).digest);
  assert.notEqual(after.thread_id, before.thread_id);
  assert.deepEqual(ping.result, {});
  const repeat = await rpc(request(8,'task_arbitrate',comment));
  assert.equal(JSON.parse(repeat.result.content[0].text).error.code, 'STALE_VERSION');
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_comments').get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE event_type='TASK_COMMENTED'").get().n, 1);
  assert.equal(boot(a), true);
  const restored = await status(9);
  assert.equal(restored.runtime_generation,3);
  assert.equal(restored.active_source_sha256,before.active_source_sha256);
  assert.deepEqual(await list(10), toolsA);
  assert.deepEqual(f.received,[1,2,3,4,5,6,'6',7,8,9,10]);
  verify({ version, before, after, restored, toolsA, toolsB, written:written.mcp_runtime });
}
