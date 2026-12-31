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
import { listOrcaProjectWorktrees } from '../src/core/catalog.js';
import { applyOrcaWorktreeLayout } from '../src/core/worktree-layout.js';
import { maybeAutoWakeOnNewEvents } from '../src/plugin/worker.js';

const monitoring = { state: 'working', workingMode: 'monitoring', mainAgentState: 'done' };
const done = { state: 'done' };

// Every assertion below uses the real event watcher, drain, CLI subprocess and
// outbox. The mock records actual list and send calls, never marks a row itself.
async function fixture(t, mode, dual = false, preset = true, backup = false, unbound = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reports-')));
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
  const id = 'original', recipient = backup ? 'backup' : id;
  execFileSync('git', ['init', '-qb', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  const project = await provisionGitTeamProject({ repoPath: repo, templateId: merged ? 'lite_tool' : 'core_team' });
  const tree = name => project.members.find(m => m.role === name).worktree_path;
  const projectId = project.project_id;
  const worktree = tree(role), worktreeId = (dual ? 'repo::' : 'local::') + worktree;
  const key = 'wt2:local:fixture', workspaceId = dual === true ? 'identity:' + key : worktreeId;
  const workspace = { id: workspaceId, path: worktree, hostId: 'local', projectId: 'repo' };
  const row = { id: worktreeId, path: worktree, parentWorktreeId: null, identity: { key }, hostId: 'local', repoId: 'repo' };
  const write = (name, data) => fs.writeFileSync(path.join(root, name), JSON.stringify(data));
  const trees = (rows, extra = {}) => write('trees', {worktrees:rows, ...extra});
  const alias = path.join(root, 'entry');
  const projectRow = {id:'repo', path:alias, kind:'git', hostId:'local'};
  const main = {id:'repo::'+alias, path:alias, hostId:'local', repoId:'repo', isMainWorktree:true};
  // The CLI project record is durable metadata. Only a host setup has
  // a local registration path. The worker's project.list is a third view.
  const durable = {id:'project',kind:'git',sourceRepoIds:['repo']};
  const setup = {id:'setup',repoId:'repo',projectId:durable.id,kind:'git',hostId:'local',path:alias,setupState:'ready'};
  const register = (entries = [projectRow], extra = {}) => write('setups', {
    setups:entries.map(p=>({...setup,repoId:p.id,hostId:p.hostId,path:p.path,kind:p.kind})),...extra,
  });
  function link(target = 'repo') {
    fs.rmSync(alias,{force:true});
    fs.symlinkSync(target,alias,'dir');
  }
  function aliasOnly() {
    link();
    register();
    write('projects',{projects:[durable]});
    Object.assign(main,{projectId:durable.id,projectHostSetupId:setup.id,identity:{key:'wt2:local:main',executionHostId:'local'}});
    Object.assign(row,{projectId:durable.id,projectHostSetupId:setup.id});
    row.identity.executionHostId='local';
    trees([main,row],{totalCount:2,truncated:false,hostScope:{hostIds:['local'],omittedHostIds:[]}});
    write('missing', {code:'repo_not_found', message:'missing repository'});
  }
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
  if (!unbound) await bind(id, preset ? workspaceId : null);
  const status = await getTeamStatus({ worktreePath: tree('pm') });
  assert.equal(status.governance_mode, merged ? 'merged_pm' : 'three_tier');
  const addressed = lead && (!unbound || unbound === 'addressed');
  const epicId = addressed ? (await manageEpic({ worktreePath: worktree, action: 'create', sourceSessionId: id,
    title: 'fixture', goal: 'report', archSpec: 'test' })).epic.id : null;

  if (backup) {
    records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(recipient,record(),'second');
    records.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run(recipient,'tab-B');
    await manageEpic({worktreePath: worktree,action:'create',sourceSessionId:recipient,
      title:'other',goal:'other work',archSpec:'read'});
    records.prepare('DELETE FROM agent_session_tabs WHERE session_id=?').run(id);
  }
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2);
const file = __dirname + '/trace';
const mark = s => fs.appendFileSync(file, s);
const output = result => process.stdout.write(JSON.stringify({ ok: true, result }));
const read = name => JSON.parse(fs.readFileSync(__dirname + '/' + name));
if (args[0] === 'project' && args[1] === 'list') {
  if (args[args.indexOf('--environment') + 1] !== 'local') process.exit(2);
  mark('P');
  output(read('projects'));
} else if (args[0] === 'project' && args[1] === 'setups') {
  if (args[args.indexOf('--host') + 1] !== 'local' || args[args.indexOf('--environment') + 1] !== 'local') process.exit(2);
  mark('T');
  if (fs.existsSync(__dirname + '/failed')) process.exit(1);
  if (!fs.existsSync(__dirname + '/setups')) {
    process.stdout.write(JSON.stringify({ok:false,error:{code:'unknown_command'}}));
    process.exitCode=1;
  } else output(read('setups'));
} else if (args[0] === 'worktree' && args[1] === 'list') {
  const selector = args[args.indexOf('--repo') + 1];
  const physical = selector === 'path:' + __dirname + '/repo';
  mark(physical ? 'W' : 'A');
  if ((!physical && selector !== 'path:' + __dirname + '/entry') ||
      args[args.indexOf('--environment') + 1] !== 'local') process.exit(2);
  if (physical && fs.existsSync(__dirname + '/missing')) {
    process.stdout.write(JSON.stringify({ok:false,error:read('missing')}));
    process.exitCode=1;
  } else output(read('trees'));
} else if (args[0] === 'worktree' && args[1] === 'set') {
  const arg = flag => args[args.indexOf(flag)+1];
  if (arg('--environment') !== 'local' || arg('--worktree') !== 'identity:wt2:local:general_dev' ||
      arg('--parent-worktree') !== 'identity:wt2:local:pm') process.exit(2);
  const saved=read('trees');
  const get = key => saved.worktrees.find(w=>'identity:'+w.identity?.key===arg(key));
  const worktree=get('--worktree');
  worktree.parentWorktreeId=get('--parent-worktree').id;
  fs.writeFileSync(__dirname+'/trees',JSON.stringify(saved));
  output({worktree});
} else if (args[0] === 'agent' && args[1] === 'list') {
  mark('L');
  const inventory = JSON.parse(fs.readFileSync(__dirname + '/inventory'));
  if (inventory.agents === null) process.exit(1);
  output(inventory);
} else if (args[0] === 'orchestration' && args[1] === 'send') {
  const arg = flag => args[args.indexOf(flag) + 1];
  const body = arg('--body');
  const hits = body.match(/result-[1-5]/g) || [];
  if (arg('--to') !== 'orca_session_id:${recipient}' || arg('--from') !== 'team_hub') mark('X');
  mark('S' + hits.length + new Set(hits).size + (body.includes('ordinary-only') ? 'P' : ''));
  const receipt = fs.readFileSync(__dirname + '/receipt', 'utf8');
  if (receipt === 'unknown') process.stdout.write('{}');
  else if (receipt === 'reject') process.stdout.write(JSON.stringify({ok:false,error:{code:'rejected'}}));
  else { mark('R'); output({ id: 'accepted' }); }
} else { mark('X'); process.exit(2); }
`, { mode: 0o700 });
  const detail = fields => ({ kind: 'chat', hostId: 'local', agent: 'codex', orcaSessionId: recipient,
    worktreeId, updatedAt: Date.now(), ...fields });
  const inventory = (agents, truncated = false) =>
    fs.writeFileSync(path.join(root, 'inventory'), JSON.stringify({ agents, truncated }));
  let onHost, count, onWorkspace, listings, onProjects;
  const prompts=[];
  const orca = {
    host: {
      has: key => (key==='notifications.show' && unbound) || ['workspace.list', 'agents.list'].includes(key) || (key==='project.list' && Boolean(onProjects)),
      async call(key, options) {
        if (key === 'notifications.show') { if(options.title.includes('需绑定主会话')) prompts.push(options); return; }
        if (key === 'project.list') return onProjects();
        if (key === 'workspace.list') {
          listings++;
          return onWorkspace?.(listings) ?? { workspaces: [workspace] };
        }
        assert.equal(options.workspaceId, workspaceId);
        fs.appendFileSync(trace, 'H');
        const result = await onHost(++count);
        return Array.isArray(result) ? { agents:result } : result;
      },
    },
    panels: { post() {} },
    log(message) { if (/error|failed/i.test(message)) throw Error('worker error'); },
  };
  const tick = () => maybeAutoWakeOnNewEvents(orca, { autoWakeOnHandoff: true });
  await tick();
  const send = async (message, targetRole = merged ? 'lead' : role, options = {}) => {
    const result = await notifyRole({ worktreePath: tree(sender), targetRole, epicId, message, ...options });
    assert.equal(result.notification.target_role, role);
    if (merged && targetRole === 'lead') assert.equal(result.notification.rerouted_from, 'lead');
  };
  for (let i = 1; i <= 5; i++) await send('result-' + i);
  const open = async () => (await getProjectDbById(projectId)).db;
  let db = await open();
  const queued = () => listQueuedDeliveries(db, role);
  const rows = queued();
  assert.equal(rows.length, 5);
  assert.ok(rows.every(r => r.target_session_id === (addressed ? id : null)));
  const replay = (changes = {}) => runImmediateTransaction(db, tx => {
    for (const r of rows) enqueuePendingDelivery(tx, {
      targetRole: role, targetSessionId: r.target_session_id, triggerEventId: r.trigger_event_id,
      dedupKey: r.dedup_key, subject: r.subject, body: r.body, ...changes,
    });
  });
  const poll = async ({ fields = monitoring, agents = [detail(fields)], state = fields.state,
    host, workspaces, projects, receipt = 'ok' } = {}) => {
    onProjects = projects;
    count = listings = 0;
    onWorkspace = workspaces;
    inventory(agents);
    fs.writeFileSync(trace, '');
    fs.writeFileSync(path.join(root, 'receipt'), receipt);
    onHost = host || (() => [{ sessionId: backup ? 'second' : 'native', state, stateStartedAt: Date.now() }]);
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
      assert.ok(data.target_role === role && data.session_id === recipient && Boolean(data.fallback) === backup);
      if (backup) assert.equal(data.requested_session_id,id);
      count += data.bundled_count;
    }
    assert.equal(count, delivered);
  }
  const hold = async (options, label) => {
    const result = await poll(options);
    assert.match(result, /^[LHWPTA]+$/, label);
    verify(5);
    assert.ok(queued().every(r => r.attempts === 0 && !r.last_error), label);
    return result;
  };
  return { hold, verify, queued, poll, replay, send, change, bind, detail, inventory, records, trees, row, workspace,
    repo, alias, main, projectRow, write, register, link, aliasOnly, workspaceCalls:()=>listings,
    durable,setup,prompts,tree,chatBinding:()=>db.prepare('SELECT orca_chat_session_id FROM member_profiles WHERE role=?').get(role).orca_chat_session_id,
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
      assert.deepEqual([dispatch, repeat], ['LWTHWTHLS55R', '']);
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
      assert.equal(await f.poll(options), 'LWTHWTHLS55R');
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
    assert.equal(await f.poll(), 'LWTHWTHLS55R');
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
    assert.equal(await f.poll({ fields: old, host: () => [host] }), 'LWTHWTHLS55R');
    f.verify(0, 5, 1);
    f.replay();
    assert.equal(await f.poll(), '');
    for (let i = 1; i <= 5; i++) await f.send('result-' + i);
    assert.equal(await f.poll({ fields: { ...monitoring, updatedAt: Date.now() - 9000 } }), 'LWTHWTHLS55R');
    for (let i = 1; i <= 5; i++) await f.send('result-' + i);
    assert.equal(await f.poll({ fields: done }), 'LWTHWTHLS55R');
    f.verify(0, 15, 3);
  });

  test(mode + ': fresh owner report drains five once, including after reopen and event replay', async t => {
    const f = await fixture(t, mode);
    await f.hold({ fields: { ...monitoring, mainAgentState: 'working' } });
    f.replay();
    f.verify(5);
    await f.reopen();
    assert.equal(await f.poll(), 'LWTHWTHLS55R');
    f.verify(0, 5, 1);
    assert.equal(await f.poll(), '');
    f.replay();
    f.replay();
    assert.equal(await f.poll(), '');
    f.verify(0, 5, 1);
    await f.send('result-1');
    assert.equal(await f.poll(), 'LWTHWTHLS11R');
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
    assert.equal(await f.poll(), 'LWTHWTHLS55R');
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
      assert.equal(calls, 'LWTHWTHL');
    }
    for (const final of [null, [], [f.detail({ ...monitoring, updatedAt: 1 })],
      [f.detail({ ...monitoring, turnId: 'next' })], [f.detail({ ...monitoring, orcaSessionId: 'other' })]]) {
      assert.equal(await f.hold({ host(n) {
        if (n === 2) f.inventory(final);
        return [{ ...host, state: 'working' }];
      } }), 'LWTHWTHL');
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
    assert.equal(await f.poll({ fields: done }), 'LWTHWTHLS55R');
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
  assert.equal(await f.poll(), 'LWTHWTHLS55R');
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
  assert.equal(await f.poll({ receipt: 'reject' }), 'LWTHWTHLS55');
  f.verify(5);
  assert.equal(await f.poll({ receipt: 'unknown' }), 'LWTHWTHLS55');
  f.replay();
  assert.ok(f.queued().every(r => r.last_error === 'receipt_unknown' && r.attempts === 2));
  assert.equal(await f.poll(), '');
  f.verify(5);
  await f.send('result-1');
  assert.equal(await f.poll(), 'LWTHWTHLS11R');
  f.verify(5, 1, 1);
});

function observation(t, f, label, calls, start) {
  const count = key => calls.split(key).length - 1;
  t.diagnostic(JSON.stringify({label, ms:Math.round(performance.now()-start),
    workspace:f.workspaceCalls(), physical:count('W'), setups:count('T'), projects:count('P'), registered:count('A'),
    host:count('H'), cli:count('L'), send:count('S'), receipts:count('R'), pending:f.queued().length,
    attempts:f.queued().reduce((sum,r)=>sum+r.attempts,0)}));
}

for (const mode of ['lead','merged']) for (const preset of [false,true]) for (const fields of [done,monitoring]) {
  const label = ['alias',mode,preset?'bound':'empty',fields===done?'done':'monitoring'].join(' ');
  test(label,async t=>{
    const f=await fixture(t,mode,true,preset);
    const before=f.binding();
    f.aliasOnly();
    // Also retain installations in which the two namespaces happen to coincide.
    f.write('projects',{projects:[{...f.durable,id:'repo'}]});
    f.write('setups',{setups:[{...f.setup,projectId:'repo'}]});
    f.trees([f.main,f.row].map(w=>({...w,projectId:'repo'})));
    const start=performance.now(), first=await f.poll({fields});
    observation(t,f,label,first,start);
    const second=await f.poll({fields});
    assert.deepEqual([first,second],['LWTPAHWTPAHLS55R','']);
    f.verify(0,5,1);
    assert.equal(f.binding(),before);
  });
}

const idle = {sessionId:'second',state:'done',stateStartedAt:Date.now()-10000};
const busy = {...idle,state:'working'};
for (const problem of ['empty busy','empty absent','bound truncated','host error','bound busy','monitoring','idle']) {
  test('backup matrix '+problem,async t=>{
    const f=await fixture(t,'lead',true,!problem.startsWith('empty'),true);
    const before=f.binding();
    const start=performance.now();
    const calls=await f.poll({fields:problem==='monitoring'?monitoring:done,
      agents:problem==='empty absent'?[]:undefined,
      workspaces:()=>({workspaces:[f.workspace],truncated:problem==='bound truncated'}),
      host() {
        if(problem==='host error') throw Error('unavailable');
        return [problem==='idle'?idle:busy];
      }});
    observation(t,f,problem,calls,start);
    if(problem==='idle') assert.equal(calls,'LWTH'+'WTHL'+'S55R');
    else {
      assert.ok(!/[XS]/.test(calls));
      f.verify(5);
      assert.ok(f.queued().every(r=>!r.attempts && !r.last_error));
      assert.equal(await f.poll({fields:done}),'LWTH'+'WTHL'+'S55R');
    }
    f.verify(0,5,1);
    assert.equal(await f.poll({fields:done}),'');
    assert.equal(f.binding(),before);
  });
}

test('shared alias inventory is usable by grouped layout and only addresses the registered role',async t=>{
  const f=await fixture(t,'merged',true);
  f.aliasOnly();
  const inventory=await listOrcaProjectWorktrees({repoPath:f.repo});
  assert.deepEqual(inventory.map(w=>w.id),[f.main.id,f.row.id]);
  const read=()=>applyOrcaWorktreeLayout({repoPath:f.repo,layout:'grouped',
    members:[{role:'pm',worktree_path:f.workspace.path,orca_workspace_id:f.workspace.id}]});
  const result=await read();
  assert.deepEqual([result.changed,result.unchanged,result.skipped.length,result.failed.length],[0,1,0,0]);
  f.register([f.projectRow,{...f.projectRow,id:'other'}]);
  await assert.rejects(read());
});

test('untrusted registration, incomplete coverage or foreign Git tree cannot supply an alias',async t=>{
  const f=await fixture(t,'lead',true,false);
  f.aliasOnly();
  const read=()=>listOrcaProjectWorktrees({repoPath:f.repo});
  const other=path.join(path.dirname(f.repo),'other');
  execFileSync('git',['init','-qb','main',other]);
  const p=f.projectRow;
  const denied=[
    ()=>f.link('nonexistent'), ()=>f.link('other'), ()=>f.register([]),
    ()=>f.register([p,{...p,id:'second'}]), ()=>f.register([p,{...p,path:other}]),
    ()=>f.register([{...p,kind:'folder'}]), ()=>f.register([{...p,hostId:'ssh:other'}]),
    ()=>f.register([{...p,id:'other'}]), ()=>f.register([p],{truncated:true}),
    ()=>f.register([p],{offlineHosts:['local']}),
    ()=>f.trees([f.main,f.row],{truncated:true}),
    ()=>f.trees([f.row]), ()=>f.trees([f.main,f.row,f.row]),
    ()=>f.trees([{...f.main,path:other},f.row]),
    ()=>f.trees([f.main,{...f.row,path:other}]),
    ()=>f.trees([f.main,{...f.row,repoId:'other'}]),
    ()=>f.trees([f.main,{...f.row,id:'other::'+f.row.path}]),
    ()=>f.trees([f.main,{...f.row,identity:{...f.row.identity,executionHostId:'remote'}}]),
    ()=>f.trees([f.main,{...f.row,hostId:'remote'}]),
    ()=>f.trees([{...f.main,isArchived:true},f.row]),
  ];
  for (const mutate of denied) {
    f.aliasOnly();
    mutate();
    await assert.rejects(read(),mutate.toString());
  }
  f.aliasOnly();
  f.write('missing',{code:'runtime_unavailable',message:'repo_not_found'});
  const trace=await f.hold();
  assert.equal(trace,'LW');
  f.aliasOnly();
  f.register([p,{...p,hostId:'remote',id:'remote'}],{offlineHosts:['remote']});
  assert.equal((await read()).length,2);
  assert.equal(await f.poll(),'LWTPAHWTPAHLS55R');
  f.verify(0,5,1);
  assert.equal(f.binding(),null);
});

for (const mode of ['lead','merged']) test(mode+' repeats alias checks at dispatch and holds changes until recovery',async t=>{
  const f=await fixture(t,mode,true,false);
  const other=path.join(path.dirname(f.repo),'other');
  execFileSync('git',['init','-qb','main',other]);
  const p=f.projectRow;
  const flips=[
    ()=>f.link('missing'), ()=>f.link('other'), ()=>f.register([p],{truncated:true}),
    ()=>f.register([p,{...p,id:'other'}]), ()=>f.register([{...p,hostId:'remote'}]),
    ()=>f.register([{...p,id:'other'}]), ()=>f.trees([f.main,f.row],{truncated:true}),
    ()=>f.trees([f.main,{...f.row,hostId:'remote'}]),
    ()=>f.trees([f.main,{...f.row,repoId:'other'}]),
    ()=>f.trees([f.main,{...f.row,path:other}]),
  ];
  const status={sessionId:'native',state:'done'};
  for(const mutate of flips){
    f.aliasOnly();
    await f.hold({fields:done,host(n){ if(n===1) mutate(); return [status]; }},mutate.toString());
    assert.equal(f.binding(),null);
  }
  f.aliasOnly();
  await f.hold({fields:done,host(n){if(n===2) f.link('other'); return [status];}});
  f.aliasOnly();
  await f.hold({fields:done,workspaces:n=>({workspaces:[{...f.workspace,projectId:n===1?'repo':'other'}]})});
  await f.reopen();
  assert.equal(await f.poll({fields:done}),'LWTPAHWTPAHLS55R');
  f.verify(0,5,1);
  assert.equal(await f.poll(),'');
  assert.equal(f.binding(),null);
});

for(const preset of [false,true]) test('backup revalidates the actual recipient before send, bound='+preset,async t=>{
  const f=await fixture(t,'lead',true,preset,true);
  const before=f.binding();
  const base={fields:done,host:()=>[idle]};
  for(const state of ['working','waiting','blocked']) {
    await f.hold({...base,host:n=>[n===1?idle:{...idle,state}]});
    await f.hold({...base,host(n){
      if(n===2) f.inventory([f.detail({state})]);
      return [idle];
    }});
  }
  for(const change of [
    ()=>[], ()=>[idle,idle], ()=>[{...idle,sessionId:'wrong'}], ()=>{throw Error('read failed');},
    ()=>({agents:[idle],truncated:true}),
    ()=>{f.inventory([],false);return [idle];},
    ()=>{f.inventory([f.detail(done)],true);return [idle];},
    ()=>{f.change({stagedTargetSelection:{agent:'other'}});return [idle];},
    ()=>{f.inventory([f.detail({...done,paneKey:'next'})]);return [idle];},
  ]) {
    await f.hold({...base,host:n=>n===1?[idle]:change()});
    f.change();
  }
  await f.hold({...base,workspaces:n=>({workspaces:[f.workspace],truncated:n===2})});
  await f.hold({...base,workspaces:n=>({workspaces:n===1?[f.workspace]:[]})});
  await f.hold({...base,host(n){
    if(n===2) f.records.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run('original','tab');
    return [idle];
  }});
  f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='original'").run();
  f.aliasOnly();
  assert.equal(await f.poll(base),'LWTPAHWTPAHLS55R');
  f.verify(0,5,1);
  f.replay();
  await f.reopen();
  assert.equal(await f.poll(base),'');
  assert.equal(f.binding(),before);
});

for (const mode of ['lead','merged','backup']) test('slow live read never relaxes delivery, then recovers: '+mode,async t=>{
  const fallback=mode==='backup';
  const f=await fixture(t,fallback?'lead':mode,true,false,fallback);
  f.aliasOnly();
  const fields=fallback?done:monitoring;
  const start=performance.now();
  const calls=await f.hold({fields,async host(n) {
    if(n===2) await new Promise(resolve=>setTimeout(resolve,2600));
    return [{sessionId:fallback?'second':'native',state:fields.state,stateStartedAt:Date.now()}];
  }});
  observation(t,f,'slow '+mode,calls,start);
  assert.ok(performance.now()-start>=2500);
  assert.equal(calls,'LWTPAHWTPAHL');
  const retry=performance.now(), sent=await f.poll({fields});
  observation(t,f,'retry '+mode,sent,retry);
  assert.equal(sent,'LWTPAHWTPAHLS55R');
  f.verify(0,5,1);
  assert.equal(await f.poll({fields}),'');
  assert.equal(f.binding(),null);
});

test('worker project inventory is independent on each pass and cannot fail over to a stale CLI list',async t=>{
  const f=await fixture(t,'lead',true,false,true);
  f.aliasOnly();
  const complete={projects:[f.projectRow],truncated:false};
  const read=()=>complete;
  const fields=done;
  for (const fail of [
    ()=>{ throw Error('unavailable'); }, ()=>({...complete,truncated:true}),
    ()=>({projects:[f.projectRow,{...f.projectRow,id:'duplicate'}]}),
    ()=>({projects:[{...f.projectRow,id:'other'}]}), ()=>({projects:[]}),
  ]) {
    let n=0;
    assert.equal(await f.hold({fields,projects:()=>++n===1?complete:fail()}),'LWTPAH'+'WTP');
    assert.equal(n,2);
  }
  const roleFile=path.join(f.workspace.path,'.agent-role');
  const prior=fs.readFileSync(roleFile);
  try {
    await f.hold({fields,projects:read,host(n){
      if(n===2) fs.writeFileSync(roleFile,'pm');
      return [idle];
    }});
  } finally { fs.writeFileSync(roleFile,prior); }
  let count=0;
  const start=performance.now();
  const calls=await f.poll({fields,projects:()=>{count++;return complete;}});
  observation(t,f,'worker project.list reads '+count,calls,start);
  assert.equal(calls,'LWTPAH'+'WTPAHL'+'S55R');
  assert.equal(count,2);
  f.verify(0,5,1);
  assert.equal(f.binding(),null);
  assert.equal(await f.poll({fields}),'');
});

for (const mode of ['lead','merged']) for(const hostId of ['cli','repo','project']) {
  for (const preset of [false,true]) for(const fields of [done,monitoring]) {
    const name=['setup join',mode,hostId,preset?'bound':'empty',fields===done?'done':'monitoring'].join(' ');
    test(name,async t=>{
      const f=await fixture(t,mode,true,preset);
      f.aliasOnly();
      // The installed setup uses its repository ID as setup ID. Other
      // installations need not share those values.
      if (preset) {
        f.write('setups',{setups:[{...f.setup,id:'repo'}]});
        f.trees([f.main,f.row].map(w=>({...w,projectHostSetupId:'repo'})));
      }
      const original=f.binding();
      let reads=0;
      const projects=hostId==='cli'?undefined:()=>{
        reads++;
        return {projects:[{...f.projectRow,id:hostId}],truncated:false};
      };
      f.workspace.projectId=hostId==='cli'?'repo':hostId;
      const start=performance.now(),calls=await f.poll({fields,projects});
      observation(t,f,name,calls,start);
      const again=await f.poll({fields,projects});
      assert.equal(again,'');
      assert.equal(calls,'LWTPAH'+'WTPAHL'+'S55R');
      assert.equal(reads,hostId==='cli'?0:2);
      f.verify(0,5,1);
      assert.equal(f.binding(),original);
    });
  }
}

for(const mode of ['lead','merged']) test('unbound owner guidance '+mode,async t=>{
  const f=await fixture(t,mode,true,false,false,true);
  const first=await f.poll({fields:done});
  const second=await f.poll({fields:done});
  const guided=f.queued().filter(r=>r.last_error?.startsWith('governance_session_unbound:')).length;
  t.diagnostic('unbound '+mode+' '+JSON.stringify({prompts:f.prompts.length,guided,queued:f.queued().length,
    sends:(first+second).split('S').length-1}));
  assert.doesNotMatch(first+second,/[SX]/);
  assert.equal(f.chatBinding(),null);
  assert.equal(f.binding(),null);
  f.verify(5);
  assert.equal(f.prompts.length,1);
  assert.equal(guided,5);
  assert.ok(f.queued().every(r=>r.attempts===0));
  await f.bind('original',null);
  assert.doesNotMatch(await f.poll({fields:{state:'waiting'}}),/[SX]/);
  assert.equal(f.prompts.length,1);
  f.verify(5);
  assert.equal(await f.poll({fields:done}),'LWTH'+'WTHL'+'S55R');
  f.verify(0,5,1);
  assert.equal(await f.poll({fields:done}),'');
  assert.equal(f.binding(),null);
});

test('CLI registration requires full local coverage and one complete project to setup to repository join',async t=>{
  const f=await fixture(t,'lead',true,false);
  const read=()=>listOrcaProjectWorktrees({repoPath:f.repo});
  const {durable,setup}=f;
  const setups=(rows,extra={})=>f.write('setups',{setups:rows,...extra});
  const projects=(rows,extra={})=>f.write('projects',{projects:rows,...extra});
  const inventory=(change,extra)=>f.trees([f.main,{...f.row,...change}],extra);
  const bad=[
    ()=>setups([]), ()=>setups([setup,setup]), ()=>setups([{...setup,id:'wrong'}]),
    ()=>setups([{...setup,projectId:'other'}]), ()=>setups([{...setup,repoId:'other'}]),
    ()=>setups([{...setup,setupState:'pending'}]), ()=>setups([{...setup,id:null}]),
    ()=>setups([setup],{truncated:true}), ()=>setups([setup],{totalCount:2}),
    ()=>projects([]), ()=>projects([durable],{truncated:true}), ()=>projects([durable,durable]),
    ()=>projects([{...durable,id:'other'}]), ()=>projects([{...durable,kind:'folder'}]),
    ()=>projects([{...durable,sourceRepoIds:['another']}]), ()=>projects([{...durable,sourceRepoIds:null}]),
    ()=>projects([durable,{...durable,id:'other'}]),
    ()=>projects([{...durable,sourceRepoIds:['repo','repo']}]),
    ()=>setups([{...setup,repoId:'  '}]),
    ()=>inventory({projectId:setup.repoId}), ()=>inventory({projectId:null}),
    ()=>inventory({projectHostSetupId:'other'}), ()=>inventory({projectHostSetupId:null}),
    ()=>inventory({repoId:durable.id}), ()=>inventory({id:durable.id+'::'+f.row.path}),
    ()=>inventory({},{totalCount:3,truncated:false}),
    ()=>inventory({},{hostScope:{hostIds:['local'],omittedHostIds:['local']}}),
    ()=>inventory({},{hostScope:{hostIds:['other'],omittedHostIds:[]}}),
    ()=>inventory({},{hostScope:{hostIds:['local']}}),
  ];
  for (const mutate of bad) {
    f.aliasOnly();
    mutate();
    await assert.rejects(read(),mutate.toString());
  }
  f.aliasOnly();
  inventory({},{totalCount:2,truncated:false,hostScope:{hostIds:['local'],omittedHostIds:['ssh:other']}});
  assert.equal((await read()).length,2);
  assert.equal((await listOrcaProjectWorktrees({repoPath:f.alias})).length,2);
  assert.equal(f.binding(),null);
});

for(const mode of ['lead','merged']) test('local setup identity changes on the last read: '+mode,async t=>{
  const f=await fixture(t,mode,true,false);
  const {setup,durable}=f;
  const mutations=[
    ()=>f.write('projects',{projects:[durable],truncated:true}),
    ()=>f.write('projects',{projects:[{...durable,sourceRepoIds:['other']}]}),
    ()=>f.write('setups',{setups:[{...setup,hostId:'remote'}]}),
    ()=>f.write('setups',{setups:[{...setup,id:'other'}]}),
    ()=>f.write('setups',{setups:[{...setup,projectId:'different'}]}),
    ()=>f.trees([f.main,{...f.row,projectHostSetupId:null}]),
    ()=>f.trees([f.main,{...f.row,projectId:'wrong'}]),
    ()=>f.trees([f.main,f.row],{totalCount:4}),
    ()=>f.write('setups',{setups:[setup],totalCount:2}),
    ()=>f.trees([f.main,f.row],{hostScope:{hostIds:[],omittedHostIds:['local']}}),
    // Even a consistent replacement setup must not inherit a pending send.
    ()=>{ f.write('setups',{setups:[{...setup,id:'next'}]});
      f.trees([f.main,f.row].map(w=>({...w,projectHostSetupId:'next'}))); },
  ];
  const idle={sessionId:'native',state:'done'};
  for(const mutate of mutations) {
    f.aliasOnly();
    await f.hold({fields:done,host(n){if(n===1)mutate();return [idle];}},mutate.toString());
    assert.equal(f.binding(),null);
  }
  f.aliasOnly();
  await f.hold({fields:done,projects:()=>({projects:[{...f.projectRow,id:'project'}]})});
  await f.hold({fields:done,workspaces:n=>({workspaces:[{...f.workspace,projectId:n===1?'repo':'project'}]})});
  await f.hold({fields:done,workspaces:n=>({workspaces:[f.workspace],totalCount:n})});
  await f.hold({fields:done,host:n=>({agents:[idle],totalCount:n})});
  f.workspace.projectId='other';
  await f.hold({fields:done});
  f.workspace.projectId='repo';
  await f.reopen();
  const sent=await f.poll({fields:done});
  assert.equal(sent,'LWTPAH'+'WTPAHL'+'S55R');
  f.verify(0,5,1);
  assert.equal(await f.poll({fields:done}),'');
  assert.equal(f.binding(),null);
});

test('modern direct selector and registered alias both verify the worktree setup before grouping',async t=>{
  const f=await fixture(t,'lead',true);
  f.aliasOnly();
  const groupRow=role=>({
    ...f.row,id:'repo::'+f.tree(role),path:f.tree(role),
    identity:{key:'wt2:local:'+role,executionHostId:'local'},
  });
  const pm=groupRow('pm'), dev=groupRow('general_dev');
  const members=[['lead',f.row],['pm',pm],['general_dev',dev]].map(([role,w])=>({
    role,worktree_path:w.path,orca_workspace_id:'identity:'+w.identity.key,
  }));
  const grouped=async()=>applyOrcaWorktreeLayout({repoPath:f.repo,layout:'grouped',members});
  f.trees([f.main,f.row,pm,dev]);
  const result=await grouped();
  assert.deepEqual([result.unchanged,result.changed,result.failed.length,result.skipped.length],[2,1,0,0]);
  const next=await grouped();
  assert.deepEqual([next.changed,next.unchanged],[0,3]);
  fs.unlinkSync(path.join(path.dirname(f.repo),'missing'));
  const direct=await grouped();
  assert.deepEqual([direct.changed,direct.unchanged],[0,3]);
  f.trees([f.main,f.row,pm,{...dev,projectHostSetupId:'wrong'}]);
  await assert.rejects(grouped());
  f.trees([f.main,f.row,pm,dev]);
  assert.equal(await f.poll({fields:done}),'LWTPH'+'WTPHL'+'S55R');
  f.verify(0,5,1);
});

test('a concurrent bind cannot trigger a stale prompt',async t=>{
  const f=await fixture(t,'merged',true,false,false,true);
  let changed=false;
  const calls=await f.poll({fields:done,workspaces:async()=>{
    if (!changed) { changed=true; await f.bind('original',null); }
    return {workspaces:[f.workspace]};
  }});
  assert.ok(changed);
  assert.doesNotMatch(calls,/[SX]/);
  assert.equal(f.prompts.length,0);
  assert.ok(f.queued().every(r=>!r.last_error && !r.attempts));
  assert.equal(await f.poll({fields:done}),'LWTH'+'WTHL'+'S55R');
  f.verify(0,5,1);
});

test('an explicit original address takes priority over an empty profile',async t=>{
  const f=await fixture(t,'lead',true,false,false,'addressed');
  f.aliasOnly();
  assert.equal(f.chatBinding(),null);
  await f.hold({fields:done,workspaces:()=>({workspaces:[],truncated:true})});
  await f.hold({fields:{state:'waiting'}});
  assert.equal(f.prompts.length,0);
  assert.equal(await f.poll(),'LWTPAH'+'WTPAHL'+'S55R');
  f.verify(0,5,1);
  assert.equal(f.prompts.length,0);
  assert.equal(f.binding(),null);
  assert.equal(f.chatBinding(),null);
});

function modernOwner(f, alias, selector) {
  f.aliasOnly();
  const entry = alias ? f.alias : f.repo;
  if (!alias) fs.rmSync(path.join(path.dirname(f.repo), 'missing'));
  const setup = { ...f.setup, id: 'repo', path: entry };
  const main = { ...f.main, id: 'repo::'+entry, path: entry, projectHostSetupId: setup.id };
  const member = { ...f.row, projectHostSetupId: setup.id };
  f.workspace.kind = 'worktree';
  f.workspace.projectId = selector;
  f.write('setups', { setups: [setup] });
  f.trees([main, member]);
  const projects = () => ({ projects: [{ ...f.projectRow, id: selector, path: entry }] });
  return { projects, setup, main, member };
}

// Host IDs and native IDs vary independently. A saved single ID must not
// bypass either read, even when its prefix matches the host selector.
for (const mode of ['lead','merged']) for (const format of ['bound','empty','identity']) {
  for (const alias of [true,false]) for (const selector of ['repo','project']) {
    const label = ['owner registration',mode,format,alias?'link':'direct',selector].join(' ');
    test(label, async t => {
      const f = await fixture(t, mode, format==='identity' ? true : 'single', format!=='empty');
      const before = f.binding();
      const fields = selector==='project' ? done : monitoring;
      const options = modernOwner(f, alias, selector);
      const start = performance.now();
      const calls = await f.poll({ fields, projects: options.projects });
      observation(t,f,label,calls,start);
      const pathRead = alias ? 'WTPA' : 'WTP';
      assert.equal(calls, 'L'+pathRead+'H'+pathRead+'HLS55R');
      f.verify(0,5,1);
      assert.equal(f.workspaceCalls(),2);
      f.replay();
      await f.reopen();
      assert.equal(await f.poll({ fields, projects: options.projects }), '');
      f.verify(0,5,1);
      assert.equal(f.binding(),before);
    });
  }
  for (const fault of ['retarget','truncated']) {
    const label = ['owner registration',mode,format,fault].join(' ');
    test(label, async t => {
      const f = await fixture(t, mode, format==='identity' ? true : 'single', format!=='empty');
      const before = f.binding();
      const { projects, setup } = modernOwner(f,true,'repo');
      execFileSync('git',['init','-qb','main',path.join(path.dirname(f.repo),'other')]);
      const start = performance.now();
      const calls = await f.poll({ projects, host(n) {
        if (n===1) {
          if (fault==='retarget') f.link('other');
          else f.write('setups',{setups:[setup],truncated:true});
        }
        return [{sessionId:'native',state:'working',stateStartedAt:Date.now()}];
      }});
      observation(t,f,label,calls,start);
      assert.doesNotMatch(calls,/[SXR]/);
      f.verify(5);
      assert.ok(f.queued().every(r=>!r.attempts && !r.last_error));
      assert.equal(calls.split('T').length-1,2);
      await f.hold({projects});
      modernOwner(f,true,'repo');
      const retry = performance.now();
      const sent = await f.poll({projects});
      observation(t,f,label+' recovery',sent,retry);
      assert.equal(sent,'LWTPAH'+'WTPAHL'+'S55R');
      f.verify(0,5,1);
      f.replay();
      assert.equal(await f.poll({projects}),'');
      assert.equal(f.binding(),before);
      f.verify(0,5,1);
    });
  }
}

for (const mode of ['lead','merged']) {
  test('prebound native ID rejects partial registration, duplicate rows and late changes: '+mode, async t=>{
    const f=await fixture(t,mode,'single');
    const before=f.binding();
    for (const alias of [false,true]) {
      for (const issue of ['remote','wrong repo','missing setup','duplicate','partial','last turn','late link']) {
        if (!alias && issue==='late link') continue;
        const {setup,main,member,projects}=modernOwner(f,alias,'repo');
        const calls=await f.hold({fields:done,projects,host(n){
          if(n===1) {
            if(issue==='duplicate') f.write('setups',{setups:[setup,setup]});
            if(issue==='missing setup') f.write('setups',{setups:[]});
            if(issue==='remote') f.trees([main,{...member,hostId:'elsewhere'}]);
            if(issue==='wrong repo') f.trees([main,{...member,repoId:'other'}]);
            if(issue==='partial') f.trees([{id:member.id,path:member.path,hostId:'local',repoId:'repo'}]);
          }
          if(n===2 && issue==='late link') f.link('missing');
          return [{sessionId:'native',state:n===2 && issue==='last turn'?'working':'done'}];
        }},issue);
        assert.equal(calls.split('T').length-1,2,issue);
        assert.equal(f.binding(),before);
      }
    }
    const {projects}=modernOwner(f,true,'project');
    const start=performance.now();
    const held=await f.hold({projects,async host(n){
      if(n===2) await new Promise(resolve=>setTimeout(resolve,2600));
      return [{sessionId:'native',state:'working',stateStartedAt:Date.now()}];
    }});
    observation(t,f,'single slow '+mode,held,start);
    assert.ok(performance.now()-start>=2500);
    const retry=performance.now(),sent=await f.poll({projects});
    observation(t,f,'single retry '+mode,sent,retry);
    assert.equal(sent,'LWTPAH'+'WTPAHL'+'S55R');
    f.replay();
    assert.equal(await f.poll({projects}),'');
    f.verify(0,5,1);
    assert.equal(f.binding(),before);
  });

  test('legacy inventory requires positive evidence at each read: '+mode,async t=>{
    const f=await fixture(t,mode,'single');
    const setupFile=path.join(path.dirname(f.repo),'setups');
    // Missing fields from a modern CLI, malformed replies and transport
    // errors must not be interpreted as evidence of a legacy host.
    for(const value of [{setups:[{...f.setup,path:f.repo}]},{setups:[],truncated:true},null]) {
      f.write('setups',value);
      f.write('projects',{projects:[f.durable]});
      await f.hold({fields:done});
    }
    fs.rmSync(setupFile);
    f.write('failed',true);
    await f.hold({fields:done});
    fs.rmSync(path.join(path.dirname(f.repo),'failed'));
    await f.hold({fields:done,projects:()=>({projects:[f.projectRow]})});
    await f.hold({fields:done,host(n){
      if(n===1) f.write('setups',{setups:[],truncated:true});
      return [{sessionId:'native',state:'done'}];
    }});
    fs.rmSync(setupFile);
    assert.equal(await f.poll({fields:done}),'LWTH'+'WTHL'+'S55R');
    f.verify(0,5,1);
    assert.equal(await f.poll({fields:done}),'');
  });
}

for (const mode of ['lead','merged']) {
  test('owner receipt isolation and round deduplication share one drain: '+mode,async t=>{
    const f=await fixture(t,mode,'single');
    const {projects}=modernOwner(f,true,'project');
    const polls={projects};
    const twice='LWTPAH'+'WTPAHL';
    assert.equal(await f.poll({...polls,receipt:'unknown'}),twice+'S55');
    f.replay();
    await f.reopen();
    assert.equal(await f.poll(polls),'');
    const blocked={purpose:'blocker',reasonKey:'missing-input'};
    await f.send('need input','lead',blocked);
    await f.send('same issue','lead',blocked);
    await f.send('result-1','lead',{purpose:'result'});
    await f.send('routine update','lead',{purpose:'progress'});
    if(mode==='merged') await f.send('ordinary-only','pm');
    const ordinary=Number(mode==='merged');
    f.verify(7+ordinary);
    assert.equal(await f.poll(polls),twice+'S11R');
    f.verify(5+ordinary,2,1);
    await f.send('same issue','lead',blocked);
    f.replay();
    assert.equal(await f.poll(polls),ordinary?'H':'');
    f.verify(5+ordinary,2,1);
    await f.send('input available','lead',{...blocked,purpose:'resolved'});
    await f.send('new incident','lead',blocked);
    assert.equal(await f.poll(polls),twice+'S00R');
    f.verify(5+ordinary,3,2);
    if(ordinary) assert.equal(await f.poll({fields:done}),'HLS00PR');
    assert.ok(f.queued().every(r=>r.last_error==='receipt_unknown' && r.attempts===1));
    f.verify(5,3+ordinary,2+ordinary);
    assert.equal(await f.poll(polls),'');
  });
}
