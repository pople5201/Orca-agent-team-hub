import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { closeAllDbs, getProjectDbById, runImmediateTransaction } from '../src/core/db.js';
import { provisionGitTeamProject, updateMemberProfile } from '../src/core/provision.js';
import {
  enqueuePendingDelivery, getTeamStatus, listQueuedDeliveries, manageEpic, notifyRole,
} from '../src/core/engine.js';
import { maybeAutoWakeOnNewEvents } from '../src/plugin/worker.js';

const monitoring = { state: 'working', workingMode: 'monitoring', mainAgentState: 'done' };
const done = { state: 'done' };

// Every assertion below uses the real event watcher, drain, CLI subprocess and
// outbox. The mock records actual list and send calls, never marks a row itself.
async function fixture(t, mode, dual = false, preset = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-'));
  const repo = path.join(root, 'repo');
  const cli = path.join(root, 'mock.cjs');
  const trace = path.join(root, 'trace');
  const original = { ...process.env };
  const env = { TEAM_HUB_HOME: path.join(root, 'hub'), ORCA_USER_DATA_PATH: root,
    ORCA_CLI_COMMAND: cli, EGO_BROWSER_COMMAND: cli };
  const records = new DatabaseSync(path.join(root, 'agent-session-domain.db'));
  t.after(() => {
    records.close();
    closeAllDbs();
    for (const key of Object.keys(env)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  const lead = mode === 'lead', merged = mode === 'merged';
  const role = lead ? 'lead' : mode === 'worker' ? 'general_dev' : 'pm';
  const sender = merged ? 'builder' : mode === 'ordinary' ? 'general_dev' : 'pm';
  const id = 'original';
  execFileSync('git', ['init', '-qb', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  const project = await provisionGitTeamProject({ repoPath: repo, templateId: merged ? 'lite_tool' : 'core_team' });
  const tree = name => project.members.find(m => m.role === name).worktree_path;
  const projectId = project.project_id;
  const worktree = tree(role), worktreeId = (dual ? 'repo::' : 'local::') + worktree;
  const key = 'wt2:local:fixture', workspaceId = dual ? 'identity:' + key : worktreeId;
  const workspace = { id: workspaceId, path: worktree, hostId: 'local', projectId: 'repo' };
  const row = { id: worktreeId, path: worktree, identity: { key }, hostId: 'local', repoId: 'repo' };
  const trees = rows => fs.writeFileSync(path.join(root, 'trees'), JSON.stringify(rows));
  trees([row]);
  records.exec(`
    CREATE TABLE agent_session_records(session_id,record_json,adopted_native_id);
    CREATE TABLE agent_session_tabs(session_id,tab_id);
    CREATE TABLE journal_chat_state(session_id,last_activity_at);
  `);
  const createdAt = Date.now() - 86400000;
  const record = (fields = {}) => JSON.stringify({ provider: 'codex', createdAt,
    location: { workspaceId: worktreeId }, ...fields });
  records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(id, record(), 'native');
  records.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run(id, 'tab');
  const change = fields => records.prepare('UPDATE agent_session_records SET record_json=?').run(record(fields));
  const bind = (chat, orcaWorkspaceId = workspaceId) =>
    updateMemberProfile({ projectId, role, orcaWorkspaceId, orcaChatSessionId: chat });
  await bind(id, preset ? workspaceId : null);
  const status = await getTeamStatus({ worktreePath: tree('pm') });
  assert.equal(status.governance_mode, merged ? 'merged_pm' : 'three_tier');
  const epicId = lead ? (await manageEpic({ worktreePath: worktree, action: 'create', sourceSessionId: id,
    title: 'fixture', goal: 'report', archSpec: 'test' })).epic.id : null;

  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2);
const file = __dirname + '/trace';
const mark = s => fs.appendFileSync(file, s);
const output = result => process.stdout.write(JSON.stringify({ ok: true, result }));
if (args[0] === 'worktree' && args[1] === 'list') {
  mark('W');
  if (args[args.indexOf('--repo') + 1] !== 'path:' + __dirname + '/repo' ||
      args[args.indexOf('--environment') + 1] !== 'local') process.exit(2);
  output({ worktrees: JSON.parse(fs.readFileSync(__dirname + '/trees')) });
} else if (args[0] === 'agent' && args[1] === 'list') {
  mark('L');
  const inventory = JSON.parse(fs.readFileSync(__dirname + '/inventory'));
  if (inventory.agents === null) process.exit(1);
  output(inventory);
} else if (args[0] === 'orchestration' && args[1] === 'send') {
  const arg = flag => args[args.indexOf(flag) + 1];
  const body = arg('--body');
  const hits = body.match(/result-[1-5]/g) || [];
  if (arg('--to') !== 'orca_session_id:original' || arg('--from') !== 'team_hub') mark('X');
  mark('S' + hits.length + new Set(hits).size + (body.includes('ordinary-only') ? 'P' : ''));
  const receipt = fs.readFileSync(__dirname + '/receipt', 'utf8');
  if (receipt === 'unknown') process.stdout.write('{}');
  else if (receipt === 'reject') process.stdout.write(JSON.stringify({ok:false,error:{code:'rejected'}}));
  else { mark('R'); output({ id: 'accepted' }); }
} else { mark('X'); process.exit(2); }
`, { mode: 0o700 });
  const detail = fields => ({ kind: 'chat', hostId: 'local', agent: 'codex', orcaSessionId: id,
    worktreeId, updatedAt: Date.now(), ...fields });
  const inventory = (agents, truncated = false) =>
    fs.writeFileSync(path.join(root, 'inventory'), JSON.stringify({ agents, truncated }));
  let onHost, count, onWorkspace, listings;
  const orca = {
    host: {
      has: key => ['workspace.list', 'agents.list'].includes(key),
      async call(key, options) {
        if (key === 'workspace.list') return onWorkspace?.(++listings) ?? { workspaces: [workspace] };
        assert.equal(options.workspaceId, workspaceId);
        fs.appendFileSync(trace, 'H');
        return { agents: await onHost(++count) };
      },
    },
    panels: { post() {} },
    log(message) { if (/error|failed/i.test(message)) throw Error('worker error'); },
  };
  const tick = () => maybeAutoWakeOnNewEvents(orca, { autoWakeOnHandoff: true });
  await tick();
  const send = async (message, targetRole = merged ? 'lead' : role) => {
    const result = await notifyRole({ worktreePath: tree(sender), targetRole, epicId, message });
    assert.equal(result.notification.target_role, role);
    if (merged && targetRole === 'lead') assert.equal(result.notification.rerouted_from, 'lead');
  };
  for (let i = 1; i <= 5; i++) await send('result-' + i);
  const open = async () => (await getProjectDbById(projectId)).db;
  let db = await open();
  const queued = () => listQueuedDeliveries(db, role);
  const rows = queued();
  assert.equal(rows.length, 5);
  assert.ok(rows.every(r => r.target_session_id === (lead ? id : null)));
  const replay = (changes = {}) => runImmediateTransaction(db, tx => {
    for (const r of rows) enqueuePendingDelivery(tx, {
      targetRole: role, targetSessionId: r.target_session_id, triggerEventId: r.trigger_event_id,
      dedupKey: r.dedup_key, subject: r.subject, body: r.body, ...changes,
    });
  });
  const poll = async ({ fields = monitoring, agents = [detail(fields)], state = fields.state,
    host, workspaces, receipt = 'ok' } = {}) => {
    count = listings = 0;
    onWorkspace = workspaces;
    inventory(agents);
    fs.writeFileSync(trace, '');
    fs.writeFileSync(path.join(root, 'receipt'), receipt);
    onHost = host || (() => [{ sessionId: 'native', state, stateStartedAt: Date.now() }]);
    await tick();
    return fs.readFileSync(trace, 'utf8');
  };
  function verify(pending, delivered = 0, events = 0) {
    assert.equal(queued().length, pending);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM pending_deliveries WHERE status='DELIVERED'").get().n, delivered);
    const wakes = db.prepare("SELECT payload_json FROM events WHERE event_type='ROLE_WAKE_DISPATCHED'").all();
    assert.equal(wakes.length, events);
    let count = 0;
    for (const row of wakes) {
      const data = JSON.parse(row.payload_json);
      assert.ok(data.target_role === role && data.session_id === id && !data.fallback);
      count += data.bundled_count;
    }
    assert.equal(count, delivered);
  }
  const hold = async (options, label) => {
    const result = await poll(options);
    assert.match(result, /^[LHW]+$/, label);
    verify(5);
    assert.ok(queued().every(r => r.attempts === 0 && !r.last_error), label);
    return result;
  };
  return { hold, verify, queued, poll, replay, send, change, bind, detail, inventory, records, trees, row, workspace,
    binding: () => db.prepare('SELECT orca_workspace_id FROM member_profiles WHERE role=?').get(role).orca_workspace_id,
    async reopen() { closeAllDbs(); db = await open(); } };
}

for (const mode of ['lead', 'merged']) {
  for (const fields of [done, monitoring]) {
    test(mode + ': empty workspace ID resolves on ' + fields.state + ' without changing the profile', async t => {
      const f = await fixture(t, mode, true, false);
      assert.equal(f.binding(), null);
      if (fields === monitoring) await f.reopen();
      f.workspace.kind = 'git';
      f.trees([{ ...f.row, identity: { ...f.row.identity, executionHostId: 'local' } }]);
      const dispatch = await f.poll({ fields, workspaces: () => ({
        workspaces: [f.workspace, { id: 'remote', hostId: 'remote', path: '/elsewhere' }],
        truncated: false, offlineHosts: ['remote'],
      }) });
      const repeat = await f.poll({ fields });
      assert.deepEqual([dispatch, repeat], ['LWHWHLS55R', '']);
      f.verify(0, 5, 1);
      assert.equal(f.binding(), null);
    });
  }

  // Keep all other evidence stable across both reads. The activity is old,
  // but the independent CLI and host observations are from this poll.
  for (const conflict of ['agent truncated', 'workspace truncated', 'execution host', 'pane key', 'folder']) {
    test(mode + ': retain five reports on ' + conflict + ', then recover once', async t => {
      const f = await fixture(t, mode, true);
      const at = Date.now() - 3600000;
      const chat = f.detail({ ...monitoring, updatedAt: at, paneKey: 'first' });
      const host = { sessionId: 'native', state: 'working', stateStartedAt: at - 10000 };
      f.records.prepare('INSERT INTO journal_chat_state VALUES (?,?)').run('original', at);
      if (conflict === 'execution host') {
        f.trees([{ ...f.row, identity: { ...f.row.identity, executionHostId: 'ssh:remote' } }]);
      }
      if (conflict === 'folder') f.workspace.kind = 'folder';
      const options = { agents: [chat], host: () => [host] };
      await f.hold({ ...options,
        workspaces: n => ({ workspaces: [f.workspace], truncated: n >= 2 && conflict === 'workspace truncated' }),
        host(n) {
          if (n === 2 && conflict === 'pane key') f.inventory([{ ...chat, paneKey: 'second' }]);
          if (n === 2 && conflict === 'agent truncated') f.inventory([chat], true);
          return [host];
        },
      });
      f.trees([f.row]);
      f.workspace.kind = 'git';
      assert.equal(await f.poll(options), 'LWHWHLS55R');
      f.verify(0, 5, 1);
      assert.equal(await f.poll(options), '');
      f.verify(0, 5, 1);
    });
  }

  test(mode + ': empty workspace ID rejects ambiguous inventories and a concurrent rebind', async t => {
    const f = await fixture(t, mode, true, false);
    const w = f.workspace;
    for (const result of [{ workspaces: [] }, { workspaces: [w], truncated: true },
      { workspaces: [w, { ...w, id: 'other' }] }, { workspaces: [w, { ...w, path: '/other' }] },
      { workspaces: [{ ...w, hostId: 'remote' }] }, { workspaces: [{ ...w, kind: 'folder' }] }]) {
      await f.hold({ fields: done, workspaces: () => result });
      assert.equal(f.binding(), null);
    }
    await f.reopen();
    for (const rows of [[], [f.row, f.row], [{ ...f.row, repoId: 'different' }],
      [{ ...f.row, identity: { ...f.row.identity, executionHostId: 'remote' } }],
      [{ ...f.row, identity: { key: 'wt2:local:wrong' } }]]) {
      f.trees(rows);
      await f.hold();
      assert.equal(f.binding(), null);
    }
    f.trees([f.row]);
    await f.hold({ fields: done, workspaces: n => ({ workspaces: [w], truncated: n === 2 }) });
    await f.hold({ fields: done, workspaces: n => ({
      workspaces: n === 1 ? [w] : [{ ...w, id: 'identity:wt2:local:next' }],
    }) });
    await f.hold({ host: async n => {
      if (n === 2) await f.bind('original', 'identity:wt2:local:other');
      return [{ sessionId: 'native', state: 'working', stateStartedAt: Date.now() }];
    } });
    assert.equal(f.binding(), 'identity:wt2:local:other');
    await f.hold({ fields: done });
    assert.equal(f.binding(), 'identity:wt2:local:other');
    await f.bind('original', w.id);
    assert.equal(await f.poll(), 'LWHWHLS55R');
    assert.equal(await f.poll(), '');
    f.verify(0, 5, 1);
  });

  test(mode + ': host identity and native worktree ID must resolve to the same physical role tree', async t => {
    const f = await fixture(t, mode, true);
    const row = f.row;
    for (const rows of [[], [row, row], [{ ...row, hostId: 'remote' }], [{ ...row, repoId: 'other' }],
      [{ ...row, identity: { key: 'wt2:local:wrong' } }], [{ ...row, path: path.dirname(row.path) }],
      [{ ...row, id: 'other::' + row.path }]]) {
      f.trees(rows);
      await f.hold();
      await f.hold({ fields: done });
    }
    f.trees([row]);
    f.workspace.hostId = 'remote';
    await f.hold();
    f.workspace.hostId = 'local';
    const at = Date.now() - 3600000;
    const old = { ...monitoring, updatedAt: at };
    const host = { sessionId: 'native', state: 'working', stateStartedAt: at - 1 };
    f.records.prepare('INSERT INTO journal_chat_state VALUES (?,?)').run('original', at + 1);
    await f.hold({ fields: old, host: () => [host] });
    f.records.prepare('UPDATE journal_chat_state SET last_activity_at=?').run(at);
    await f.hold({ fields: old, host: () => [{ ...host, stateStartedAt: at + 1 }] });
    await f.hold({ fields: old, host(n) {
      if (n === 1) f.trees([]);
      return [host];
    } });
    f.trees([row]);
    assert.equal(await f.poll({ fields: old, host: () => [host] }), 'LWHWHLS55R');
    f.verify(0, 5, 1);
    f.replay();
    assert.equal(await f.poll(), '');
    for (let i = 1; i <= 5; i++) await f.send('result-' + i);
    assert.equal(await f.poll({ fields: { ...monitoring, updatedAt: Date.now() - 9000 } }), 'LWHWHLS55R');
    for (let i = 1; i <= 5; i++) await f.send('result-' + i);
    assert.equal(await f.poll({ fields: done }), 'LWHWHLS55R');
    f.verify(0, 15, 3);
  });

  test(mode + ': fresh owner report drains five once, including after reopen and event replay', async t => {
    const f = await fixture(t, mode);
    await f.hold({ fields: { ...monitoring, mainAgentState: 'working' } });
    f.replay();
    f.verify(5);
    await f.reopen();
    assert.equal(await f.poll(), 'LHHLS55R');
    f.verify(0, 5, 1);
    assert.equal(await f.poll(), '');
    f.replay();
    f.replay();
    assert.equal(await f.poll(), '');
    f.verify(0, 5, 1);
    await f.send('result-1');
    assert.equal(await f.poll(), 'LHHLS11R');
    f.verify(0, 6, 2);
    if (mode === 'lead') {
      f.replay({ targetSessionId: 'other' });
      f.verify(5, 6, 2);
    }
  });

  test(mode + ': initial conflicts remain queued, then recover on the same chat', async t => {
    const f = await fixture(t, mode);
    for (const mainAgentState of ['working', 'waiting', 'blocked', undefined]) {
      await f.hold({ fields: { ...monitoring, mainAgentState } }, mainAgentState);
    }
    for (const fields of [{ workingMode: undefined }, { workingMode: 'active' }, { kind: 'terminal' },
      { kind: 'structured' }, { hostId: 'remote' }, { agent: 'other' }, { worktreeId: 'local::/other' },
      { updatedAt: 1 }, { updatedAt: undefined }, { updatedAt: Date.now() + 60000 }]) {
      await f.hold({ fields: { ...monitoring, ...fields } }, Object.keys(fields)[0]);
    }
    for (const state of ['waiting', 'blocked', 'done']) await f.hold({ state }, state);
    await f.hold({ fields: done, state: 'working' });
    const ok = f.detail(monitoring), other = { ...ok, worktreeId: 'local::/other' };
    for (const agents of [null, [], [other, ok], [ok, other], [ok, { ...ok, mainAgentState: 'working' }]]) {
      await f.hold({ agents });
    }
    const host = { sessionId: 'native', state: 'working', stateStartedAt: Date.now() - 5000 };
    for (const agents of [[], [host, host], [{ ...host, sessionId: 'other' }],
      [{ ...host, mainAgentState: 'waiting' }], [{ ...host, kind: 'terminal' }]]) {
      await f.hold({ host: () => agents });
    }
    await f.hold({ host: () => { throw Error('unavailable'); } });
    f.records.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run('original', 'second');
    await f.hold();
    f.records.prepare('DELETE FROM agent_session_tabs WHERE tab_id=?').run('second');
    f.change({ stagedTargetSelection: { agent: 'next' } });
    await f.hold();
    f.change();
    assert.equal(await f.poll(), 'LHHLS55R');
    f.verify(0, 5, 1);
  });

  test(mode + ': recheck after aggregate lookup, retain adjacent turns, delays and binding changes', async t => {
    const f = await fixture(t, mode);
    const host = { sessionId: 'native', state: 'done', stateStartedAt: Date.now() - 1000 };
    const originalTime = Date.now;
    try {
      await f.hold({ fields: done, host(n) {
        if (n === 2) Date.now = () => originalTime() + 3000;
        return [host];
      } });
    } finally {
      Date.now = originalTime;
    }
    const latest = Date.now() - 500;
    await f.hold({ fields: { ...done, updatedAt: latest }, host(n) {
      if (n === 2) f.inventory([f.detail({ ...done, updatedAt: latest - 1 })]);
      return [host];
    } });
    await f.hold({ fields: done, host(n) {
      if (n === 2) f.records.prepare('DELETE FROM agent_session_tabs WHERE session_id=?').run('original');
      return [host];
    } });
    f.records.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run('original', 'tab');
    for (const state of ['working', 'waiting', 'blocked']) {
      const calls = await f.hold({ fields: done, host() {
        f.inventory([f.detail({ state })]);
        return [host];
      } }, state);
      assert.equal(calls, 'LHHL');
    }
    for (const final of [null, [], [f.detail({ ...monitoring, updatedAt: 1 })],
      [f.detail({ ...monitoring, turnId: 'next' })], [f.detail({ ...monitoring, orcaSessionId: 'other' })]]) {
      assert.equal(await f.hold({ host(n) {
        if (n === 2) f.inventory(final);
        return [{ ...host, state: 'working' }];
      } }), 'LHHL');
    }
    for (const flip of [{ state: 'working' }, { state: 'waiting' }, { state: 'blocked' },
      { stateStartedAt: host.stateStartedAt + 1 }, { sessionId: 'other' }]) {
      await f.hold({ fields: done, host: n => n === 1 ? [host] : [{ ...host, ...flip }] });
    }
    for (const action of [() => f.change({ stagedTargetSelection: { agent: 'next' } }),
      () => f.change({ providerContextBoundary: { afterFence: 1 } }), () => f.bind('next')]) {
      await f.hold({ fields: done, async host(n) {
        if (n === 2) await action();
        return [host];
      } });
      f.change();
      await f.bind('original');
    }
    assert.equal(await f.poll({ fields: done }), 'LHHLS55R');
    assert.equal(await f.poll(), '');
    f.verify(0, 5, 1);
  });
}

test('mixed PM mailbox releases only reports addressed to the acting owner', async t => {
  const f = await fixture(t, 'merged');
  await f.hold({ host: () => [
    { sessionId: 'native', state: 'working', stateStartedAt: Date.now() },
    { sessionId: 'other', state: 'working' },
  ] });
  await f.send('ordinary-only', 'pm');
  assert.equal(await f.poll(), 'LHHLS55R');
  f.verify(1, 5, 1);
  assert.equal(await f.poll(), 'H');
  assert.equal(await f.poll({ fields: done }), 'HLS00PR');
  f.verify(0, 6, 2);
});

for (const mode of ['ordinary', 'worker']) {
  test(mode + ': ordinary PM and executor keep their original working guard', async t => {
    const f = await fixture(t, mode);
    assert.equal(await f.hold(), 'H');
    assert.equal(await f.hold({ state: 'done' }), 'HL');
    assert.equal(await f.poll({ fields: done }), 'HLS55R');
    f.verify(0, 5, 1);
  });
}

test('ordinary PM with two workspace identifiers still waits for idle', async t => {
  const f = await fixture(t, 'ordinary', true);
  for (const age of [9000, 3600000]) {
    assert.equal(await f.hold({ fields: { ...monitoring, updatedAt: Date.now() - age } }), 'H');
  }
  assert.equal(await f.poll({ fields: done }), 'HLS55R');
  f.verify(0, 5, 1);
});

test('rejection retries, unknown receipt is never retried or mistaken for delivery', async t => {
  const f = await fixture(t, 'lead');
  assert.equal(await f.poll({ receipt: 'reject' }), 'LHHLS55');
  f.verify(5);
  assert.equal(await f.poll({ receipt: 'unknown' }), 'LHHLS55');
  f.replay();
  assert.ok(f.queued().every(r => r.last_error === 'receipt_unknown' && r.attempts === 2));
  assert.equal(await f.poll(), '');
  f.verify(5);
  await f.send('result-1');
  assert.equal(await f.poll(), 'LHHLS11R');
  f.verify(5, 1, 1);
});
