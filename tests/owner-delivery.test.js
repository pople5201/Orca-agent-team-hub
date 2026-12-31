import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { closeAllDbs, getProjectDbById, runImmediateTransaction } from '../src/core/db.js';
import { bindPrimaryChatSession, provisionGitTeamProject, updateMemberProfile } from '../src/core/provision.js';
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
  const discover = typeof unbound === 'object' && unbound;
  const options = { repoPath: repo, templateId: merged ? 'lite_tool' : 'core_team' };
  let project;
  if (discover?.existing && process.env.TEAM_HUB_TEST_BASE) {
    const old = path.join(root, 'previous');
    fs.mkdirSync(old);
    const archive = execFileSync('git',['archive','7984cbdb','src','package.json','orca-plugin.json','skills'],
      {cwd:new URL('../',import.meta.url),maxBuffer:16*1024*1024});
    execFileSync('tar',['-xf','-','-C',old],{input:archive});
    const prior = await import(path.join(old,'src/core/provision.js'));
    project = await prior.provisionGitTeamProject(options);
    (await import(path.join(old,'src/core/db.js'))).closeAllDbs();
  } else {
    project = await provisionGitTeamProject(options);
    if (discover?.existing) closeAllDbs();
  }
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
  if (discover) {
    records.prepare("DELETE FROM agent_session_tabs WHERE session_id=?").run(id);
    if (preset) await bind(null);
  } else if (!unbound) await bind(id, preset ? workspaceId : null);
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
  if (args.includes('--environment') && args[args.indexOf('--environment')+1] !== 'local') process.exit(2);
  mark('L');
  const inventory = JSON.parse(fs.readFileSync(__dirname + '/inventory'));
  if (inventory.agents === null) process.exit(1);
  output(inventory);
} else if (args[0] === 'orchestration' && args[1] === 'send') {
  const arg = flag => args[args.indexOf(flag) + 1];
  const body = arg('--body');
  const hits = body.match(/result-[1-8]/g) || [];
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
  const prompts=[], notices=[];
  const orca = {
    host: {
      has: key => (key==='notifications.show' && unbound) || ['workspace.list', 'agents.list'].includes(key) || (key==='project.list' && Boolean(onProjects)),
      async call(key, options) {
        if (key === 'notifications.show') { notices.push(options); if(options.title.includes('需绑定主会话')) prompts.push(options); return; }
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
  const initialCount = discover ? discover.count : 5;
  for (let i = 1; i <= initialCount; i++) await send('result-' + i);
  const open = async () => (await getProjectDbById(projectId)).db;
  let db = await open();
  const queued = () => listQueuedDeliveries(db, role);
  const rows = queued();
  assert.equal(rows.length, initialCount);
  assert.ok(rows.every(r => r.target_session_id === (addressed ? id : null)));
  const replay = (changes = {}) => runImmediateTransaction(db, tx => {
    for (const r of rows) enqueuePendingDelivery(tx, {
      targetRole: role, targetSessionId: r.target_session_id, triggerEventId: r.trigger_event_id,
      dedupKey: r.dedup_key, subject: r.subject, body: r.body, ...changes,
    });
  });
  const replayRows = (list, changes = {}) => runImmediateTransaction(db, tx => {
    for (const r of list) enqueuePendingDelivery(tx, {
      targetRole: r.target_role, targetSessionId: r.target_session_id, triggerEventId: r.trigger_event_id,
      dedupKey: r.dedup_key, subject: r.subject, body: r.body, ...changes,
    });
  });
  const poll = async ({ fields = monitoring, agents = [detail(fields)], state = fields.state,
    host, workspaces, projects, receipt = 'ok', concurrent = false, inventoryResult } = {}) => {
    onProjects = projects;
    count = listings = 0;
    onWorkspace = workspaces;
    inventory(agents);
    if (inventoryResult !== undefined) {
      fs.writeFileSync(path.join(root, 'inventory'), JSON.stringify(inventoryResult));
    }
    fs.writeFileSync(trace, '');
    fs.writeFileSync(path.join(root, 'receipt'), receipt);
    onHost = host || (() => [{ sessionId: backup ? 'second' : 'native', state, stateStartedAt: Date.now() }]);
    if (concurrent) await Promise.all([tick(),tick(),tick()]);
    else await tick();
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
  return { projectId, tick, orca, notices, get db(){ return db; }, hold, verify, queued, poll, replay, replayRows, send, change, bind, detail, inventory, records, trees, row, workspace,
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

async function pmFixture(t, {mode='ordinary', existing=false, count=0, preset=true, single=false}={}) {
  const f = await fixture(t,mode,single?'single':true,preset,false,{existing,count});
  const {projects} = modernOwner(f,!single,'project');
  f.read = (options={})=>f.poll({fields:done,projects,...options});
  f.openTab = (id='original',tab='tab')=>f.records.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run(id,tab);
  f.profile = ()=>f.db.prepare("SELECT * FROM member_profiles WHERE role='pm'").get();
  f.audits = ()=>f.db.prepare("SELECT * FROM events WHERE actor_role='system' AND actor_source='pm_auto_bind'").all();
  return f;
}

for(const mode of ['ordinary','merged']) for(const existing of [false,true]) for(const pending of [true,false]) {
  const label=['PM discovery',mode,existing?'existing':'new',pending?'queue':'empty'].join(' ');
  test(label, async t=>{
    const f=await pmFixture(t,{mode,existing,count:pending?6:0,single:existing});
    const idleStart=performance.now();
    const noTab=await f.read({agents:[],host:()=>[]});
    if (!pending) {
      for(let i=1;i<8;i++){
        assert.equal(await f.read({agents:[],host:()=>[]}), '');
        assert.equal(f.workspaceCalls(),0);
      }
      t.diagnostic(JSON.stringify({labelIdle:label,emptyTicks:8,host:0,cli:0,ms:Math.round(performance.now()-idleStart)}));
    }
    assert.equal(f.chatBinding(),null);
    f.verify(pending?6:0);
    if(pending) {
      assert.ok(f.queued().every(row=>!row.attempts && row.last_error?.startsWith('governance_session_unbound')));
      await f.send('result-7');
      await f.send('result-8');
    }
    const original=f.profile();
    assert.equal(original.orca_workspace_id,f.workspace.id);
    f.openTab();
    const start=performance.now(),calls=await f.read();
    observation(t,f,label,calls,start);
    t.diagnostic(JSON.stringify({noTab,bound:!!f.chatBinding(),audit:f.audits().length,
      unbound:f.queued().filter(r=>r.last_error?.startsWith('governance_session_unbound')).length}));
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    assert.equal(f.audits()[0].event_type,'PRIMARY_SESSION_BOUND');
    assert.equal(f.binding(),f.workspace.id);
    for(const field of ['preferred_agent','preferred_model','preferred_effort','preferred_surface','manual_only','notes']) {
      assert.equal(f.profile()[field],original[field]);
    }
    assert.doesNotMatch(calls,/X/);
    assert.deepEqual(calls.match(/S\d\dP?R/g)||[],pending?['S88R']:[]);
    f.verify(0,pending?8:0,pending?1:0);
    f.replay();
    await f.reopen();
    f.change({provider:'other',options:{model:'changed'}});
    assert.equal(await f.read(),'');
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    f.verify(0,pending?8:0,pending?1:0);
  });
}

test('PM discovery counts every open tab, ignores closed history and never guesses the latest',async t=>{
  const f=await pmFixture(t,{count:6});
  for(let i=0;i<48;i++) {
    const record=JSON.stringify({provider:'codex',location:{workspaceId:f.row.id},updatedAt:Date.now()+i});
    f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('past-'+i,record,'prior-'+i);
  }
  const start=performance.now();
  for(let n=0;n<8;n++) {
    assert.equal(await f.read({agents:[],host:()=>[]}), '');
    assert.equal(f.workspaceCalls(),0);
  }
  t.diagnostic(JSON.stringify({idleTicks:8,host:0,cli:0,ms:Math.round(performance.now()-start)}));
  assert.equal(f.chatBinding(),null);
  f.openTab();
  f.openTab('past-0','second');
  for(let n=0;n<3;n++) assert.equal(await f.read(),'');
  f.verify(6);
  assert.equal(f.chatBinding(),null);
  assert.equal(f.notices.filter(n=>n.body.includes('手动选择')).length,1);
  assert.equal(f.audits().length,0);
  f.records.prepare("DELETE FROM agent_session_tabs WHERE tab_id='second'").run();
  assert.match(await f.read({concurrent:true}),/S66R$/);
  f.verify(0,6,1);
  assert.equal(f.audits().length,1);
  assert.equal(f.chatBinding(),'original');
  assert.equal(f.records.prepare('SELECT COUNT(*) n FROM agent_session_records').get().n,49);
  f.openTab('past-0','second');
  assert.equal(await f.read(),'');
  assert.equal(f.chatBinding(),'original');
  assert.equal(f.audits().length,1);
});

test('PM discovery does not displace a manual choice, including a concurrent picker',async t=>{
  const f=await pmFixture(t);
  f.openTab();
  const picked=()=>bindPrimaryChatSession({projectId:f.projectId,role:'pm',sessionId:'chosen'});
  await f.read({async host(n){
    if(n===2) await picked();
    return [{sessionId:'native',state:'done'}];
  }});
  assert.equal(f.chatBinding(),'chosen');
  await f.reopen();
  assert.equal(await f.read(),'');
  assert.equal(f.audits().length,0);
  assert.equal(f.chatBinding(),'chosen');
});

test('PM discovery binds an empty workspace only with the full setup and preserves user choices',async t=>{
  const f=await pmFixture(t,{preset:false});
  const prefs={preferredAgent:'claude',preferredModel:'chosen',preferredEffort:'high',notes:'keep'};
  await updateMemberProfile({projectId:f.projectId,role:'pm',...prefs});
  const before=f.profile();
  assert.equal(f.binding(),null);
  f.openTab();
  const calls=await f.read({concurrent:true});
  assert.equal(calls,'WTPAHL'+'WTPAHL');
  assert.equal(f.chatBinding(),'original');
  assert.equal(f.binding(),f.workspace.id);
  assert.equal(f.audits().length,1);
  assert.equal(f.profile().session_bound_agent,'codex');
  for (const key of ['preferred_agent','preferred_model','preferred_effort','notes'])assert.equal(f.profile()[key],before[key]);
  await bindPrimaryChatSession({projectId:f.projectId,role:'pm',sessionId:'user-choice'});
  await f.read();
  assert.equal(f.chatBinding(),'user-choice');
  assert.equal(f.audits().length,1);
});

for(const mode of ['merged','ordinary']) {
  test('PM discovery holds busy, waiting, blocked and switching recipients: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    for(const state of ['working','waiting','blocked']) {
      const calls=await f.read({fields:{state}});
      assert.doesNotMatch(calls,/[SX]/);
      assert.equal(f.chatBinding(),'original');
      f.verify(6);
    }
    f.change({stagedTargetSelection:{agent:'next'}});
    assert.doesNotMatch(await f.read(),/[SX]/);
    f.change();
    assert.doesNotMatch(await f.read({host(n){
      if(n===2) f.inventory([f.detail({state:'waiting'})]);
      return [{sessionId:'native',state:'done'}];
    }}),/[SX]/);
    f.verify(6);
    assert.ok(f.queued().every(r=>!r.attempts));
    const monitored=await f.read({fields:monitoring});
    if(mode==='merged')assert.match(monitored,/S66R$/);
    else {
      assert.doesNotMatch(monitored,/[SX]/);
      f.verify(6);
      assert.match(await f.read(),/S66R$/);
    }
    assert.equal(f.audits().length,1);
    f.verify(0,6,1);
    assert.equal(await f.read(),'');
  });

  test('PM discovery isolates unknown receipts and other addresses: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    assert.match(await f.read({receipt:'unknown'}),/S66$/);
    f.replay();
    await f.reopen();
    assert.equal(await f.read(),'');
    assert.ok(f.queued().every(r=>r.attempts===1 && r.last_error==='receipt_unknown'));
    f.replay({targetSessionId:'foreign'});
    await f.send('result-7');
    const calls=await f.read();
    assert.deepEqual(calls.match(/S\d\dR|X/g),['S11R']);
    f.verify(12,1,1);
    assert.equal(f.queued().filter(r=>r.target_session_id==='foreign' && !r.attempts).length,6);
    assert.doesNotMatch(await f.read(),/[SX]/);
    assert.equal(f.audits().length,1);
  });
}

test('PM discovery rejects incomplete evidence on either observation and retries without a polling storm',async t=>{
  const f=await pmFixture(t,{count:6});
  f.openTab();
  const real=Date.now;
  let elapsed=0;
  const live={sessionId:'native',state:'done'};
  const second=fn=>({host(n){ if(n===2) fn(); return [live]; }});
  const masked=(data)=>({host:n=>n===1?[live]:data});
  const bad=[
    {workspaces:()=>({workspaces:[f.workspace],truncated:true})},
    {workspaces:n=>({workspaces:[f.workspace],totalCount:n})},
    {workspaces:()=>({workspaces:[{...f.workspace,id:'wrong'}]})},
    {workspaces:()=>({workspaces:[{...f.workspace,hostId:'remote'}]})},
    {workspaces:()=>({workspaces:[{...f.workspace,executionHostId:'remote'}]})},
    {workspaces:()=>({workspaces:[{...f.workspace,isArchived:true}]})},
    {workspaces:()=>({workspaces:[{...f.workspace,identity:{key:'different'}}]})},
    {workspaces:()=>({workspaces:[{...f.workspace,projectId:'elsewhere'}]})},
    {projects:()=>({projects:[f.projectRow],truncated:true})},
    {host:()=>{throw Error('missing host');}},
    masked({agents:[live],truncated:true}), masked({agents:[live],totalCount:2}),
    masked([{...live,sessionId:'not-this-chat'}]),masked([{...live,kind:'terminal'}]),
    masked([{...live,hostId:'remote'}]),masked([{...live,worktreeId:'repo::/other'}]),
    masked([{...live,sessionId:undefined}]),masked([live,live]),
    masked({agents:[live],hasMore:true}), masked([{...live,repoId:'foreign'}]),
    {agents:[f.detail(done),f.detail({...done,kind:'terminal'})]},
    {agents:[]},{agents:null},
    ...[{hostId:'remote'},{kind:'terminal'},{kind:'structured'},{orcaSessionId:''},
      {orcaSessionId:'native'},{agent:'another'},{worktreeId:'repo::/wrong'},{state:'waiting'}]
      .map(change=>({agents:[f.detail({...done,...change})]})),
    second(()=>f.inventory([f.detail(done)],true)),
    second(()=>f.inventory([f.detail(done),f.detail({...done,orcaSessionId:'another'})])),
    second(()=>f.inventory([f.detail({...done,paneKey:'next'})])),
    second(()=>f.change({stagedTargetSelection:{agent:'claude'}})),
    second(()=>f.link('missing')),
    second(()=>f.openTab('original','other-tab')),
    second(()=>{elapsed+=2600;}),
  ];
  try {
    Date.now=()=>real()+elapsed;
    for(const [i,options] of bad.entries()){
      elapsed+=16000;
      const {projects}=modernOwner(f,true,'project');
      f.change();
      f.records.prepare("DELETE FROM agent_session_tabs WHERE tab_id='other-tab'").run();
      const calls=await f.read({projects,...options});
      assert.doesNotMatch(calls,/[SX]/,String(i));
      assert.equal(f.chatBinding(),null,String(i));
      f.verify(6);
      assert.ok(f.queued().every(row=>!row.attempts));
      assert.equal(f.audits().length,0);
    }
    for(let i=0;i<4;i++){
      elapsed+=2500;
      assert.equal(await f.read(),'');
      assert.equal(f.workspaceCalls(),0);
    }
    elapsed+=16000;
    const start=performance.now(), calls=await f.read();
    observation(t,f,'PM recovered after '+bad.length+' refusals',calls,start);
    assert.match(calls,/S66R$/);
    assert.equal(f.chatBinding(),'original');
    f.verify(0,6,1);
    assert.equal(f.audits().length,1);
    assert.equal(await f.read(),'');
  } finally { Date.now=real; }
});

test('PM discovery ignores incompatible profiles and a staged or foreign local record',async t=>{
  const f=await pmFixture(t);
  const profile=changes=>updateMemberProfile({projectId:f.projectId,role:'pm',...changes});
  f.openTab();
  for(const [off,on] of [
    [{enabled:false},{enabled:true}], [{manualOnly:true},{manualOnly:false}],
    [{preferredSurface:'terminal'},{preferredSurface:'chat'}], [{chatChannel:'web_ego'},{chatChannel:'orca'}],
  ]){
    await profile(off);
    assert.equal(await f.read(),'');
    assert.equal(f.workspaceCalls(),0);
    assert.equal(f.chatBinding(),null);
    await profile(on);
  }
  for(const fields of [{stagedTargetSelection:{agent:'codex'}},{hostId:'remote'},
    {location:{workspaceId:'other::'+f.tree('general_dev')}},{kind:'terminal'}]){
    f.change(fields);
    assert.equal(await f.read(),'');
    assert.equal(f.chatBinding(),null);
  }
  f.change();
  const marker=path.join(f.tree('pm'),'.agent-role');
  const original=fs.readFileSync(marker);
  fs.writeFileSync(marker,'lead');
  assert.equal(await f.read(),'');
  assert.equal(f.chatBinding(),null);
  fs.writeFileSync(marker,original);
  assert.equal(f.audits().length,0);
});

for(const change of ['worktree','registration','role','manual','governance','workspace','chat','audit']) {
  test('PM discovery rechecks before commit: '+change,async t=>{
    const f=await pmFixture(t,{count:change==='manual'?0:6});
    f.openTab();
    const marker=path.join(f.tree('pm'),'.agent-role');
    let last=false;
    const profile=(role,options)=>updateMemberProfile({projectId:f.projectId,role,...options});
    if(change==='audit') f.db.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON events
      WHEN NEW.actor_source='pm_auto_bind' BEGIN SELECT RAISE(ABORT,'unavailable'); END;`);
    const calls=await f.read({async host(n){
      if(n===2){
        last=true;
        if(change==='worktree') fs.writeFileSync(marker,'other');
        if(change==='registration') f.link('unavailable');
        if(change==='role') await profile('pm',{enabled:false});
        if(change==='manual') await profile('pm',{manualOnly:true});
        if(change==='governance') await profile('lead',{enabled:false});
        if(change==='workspace') await profile('pm',{orcaWorkspaceId:'identity:wt2:local:replacement'});
        if(change==='chat') f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='original'").run();
      }
      return [{sessionId:'native',state:'done'}];
    }});
    assert.ok(last);
    assert.doesNotMatch(calls,/[SX]/);
    assert.equal(f.audits().length,0);
    assert.equal(f.chatBinding(),null);
    f.verify(change==='manual'?0:6);
    assert.ok(f.queued().every(r=>!r.attempts));
  });
}

for (const mode of ['ordinary','merged']) {
  test('PM discovery with unrelated folders and unknown open tabs: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    const add=(id,location)=>{
      const data=JSON.stringify({sessionId:id,provider:'codex',location});
      f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(id,data,'handle-'+id);
      f.openTab(id,'pane-'+id);
    };
    f.openTab();
    for(let i=0;i<74;i++) add('elsewhere-'+i,{workspaceKind:'git-worktree',workspaceId:'repo::'+f.tree('pm')+'-other-'+i});
    for(let i=0;i<3;i++) add('folder-'+i,{workspaceKind:'folder',workspaceId:'folder:unrelated-'+i});
    add('unknown',{workspaceId:'unresolved'});
    assert.doesNotMatch(await f.read(),/[SX]/);
    assert.equal(f.chatBinding(),null);
    f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='unknown'").run();
    add('ambiguous',{workspaceId:'different::'+f.tree('pm')});
    assert.doesNotMatch(await f.read(),/[SX]/);
    assert.equal(f.chatBinding(),null);
    f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='ambiguous'").run();
    const start=performance.now();
    const calls=await f.read({agents:[f.detail(done),f.detail({ ...done,orcaSessionId:'folder-1',worktreeId:'folder:unrelated-1' })]});
    observation(t,f,'PM mixed tabs '+mode,calls,start);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    assert.match(calls,/S66R$/);
    f.verify(0,6,1);
    assert.equal(await f.read(),'');
    assert.equal(f.records.prepare('SELECT COUNT(*) n FROM agent_session_tabs').get().n,78);
  });
}

test('PM discovery at worker startup does not need a queued event and keeps the explicit picker',async t=>{
  const f=await pmFixture(t);
  const handlers=new Map();
  const plugin={...f.orca,events:{on(){}},commands:{register(){}},
    panels:{post(){},handle(name,fn){handlers.set(name,fn);}}};
  const cold=await import('../src/plugin/worker.js?pm-cold');
  await f.read();
  f.openTab();
  try {
    await cold.default(plugin);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    const pick=handlers.get('team-hub.bindPrimarySession');
    const request={role:'pm',projectId:f.projectId};
    await assert.rejects(pick(request),/选择主会话/);
    const other=JSON.stringify({provider:'codex',location:{workspaceId:f.row.id}});
    f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('chosen',other,'handle');
    f.openTab('chosen','second');
    await pick({...request,sessionId:'chosen'});
    await f.tick();
    assert.equal(f.chatBinding(),'chosen');
    assert.equal(f.audits().length,1);
    f.verify(0);
  } finally { await cold.deactivate(); }
});

for (const mode of ['ordinary','merged']) for (const conflict of ['workspaceKind','sessionId']) {
  test('PM discovery refuses a conflicting native '+conflict+': '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    const location={workspaceId:f.row.id,workspaceKind:'git-worktree',executionHostId:'local'};
    const changeOriginal=fields=>f.records.prepare("UPDATE agent_session_records SET record_json=? WHERE session_id='original'")
      .run(JSON.stringify({provider:'codex',...fields}));
    const valid={location,sessionId:'original'};
    const invalid=conflict==='workspaceKind'
      ? {...valid,location:{...location,workspaceKind:'folder'}}
      : {...valid,sessionId:'different'};
    for(let i=0;i<3;i++){
      const id='folder-'+i;
      const data=JSON.stringify({sessionId:id,provider:'codex',location:{workspaceKind:'folder',workspaceId:'folder:'+i}});
      f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(id,data,'native-'+i);
      f.openTab(id,'tab-'+i);
    }
    await f.read({agents:[],host:()=>[]});
    await f.send('result-7');
    await f.send('result-8');
    f.openTab();
    changeOriginal(invalid);
    const first=await f.read();
    t.diagnostic(JSON.stringify({mode,conflict,bound:!!f.chatBinding(),sends:first.split('S').length-1,
      pending:f.queued().length,audits:f.audits().length}));
    assert.doesNotMatch(first,/[SX]/);
    assert.equal(f.chatBinding(),null);
    assert.equal(f.audits().length,0);
    f.verify(8);
    assert.ok(f.queued().every(r=>!r.attempts));
    changeOriginal(valid);
    const late=await f.read({host(n){
      if(n===2) changeOriginal(invalid);
      return [{sessionId:'native',state:'done'}];
    }});
    assert.doesNotMatch(late,/[SX]/);
    f.verify(8);
    assert.equal(f.chatBinding(),null);
    assert.equal(f.audits().length,0);
    await f.read();
    changeOriginal(valid);
    assert.match(await f.read(),/S88R$/);
    f.verify(0,8,1);
    f.replay();
    assert.equal(await f.read(),'');
    assert.equal(f.audits().length,1);
    await f.send('result-1');
    assert.doesNotMatch(await f.read({host(n){
      if(n===2) changeOriginal(invalid);
      return [{sessionId:'native',state:'done'}];
    }}),/[SX]/);
    f.verify(1,8,1);
    changeOriginal(valid);
    assert.match(await f.read(),/S11R$/);
    f.verify(0,9,2);
    assert.equal(f.audits().length,1);
  });
}

test('PM discovery holds incomplete pages and duplicate native handles before binding',async t=>{
  const f=await pmFixture(t,{count:6,preset:false});
  for(let i=0;i<3;i++){
    assert.equal(await f.read(),'');
    assert.equal(f.workspaceCalls(),i===0?1:0);
    assert.equal(f.binding(),null);
    f.verify(6);
  }
  const {projects}=modernOwner(f,true,'project');
  f.openTab();
  const real=Date.now;
  let elapsed=0;
  try {
    Date.now=()=>real()+elapsed;
    const cases=[
      {workspaces:n=>({workspaces:[f.workspace],hasMore:n===2})},
      {projects:()=>({...projects(),nextCursor:'page'})},
      {agents:[f.detail(done),f.detail({...done,orcaSessionId:'other',sessionId:'native',worktreeId:'folder:other'})]},
    ];
    for (const options of cases) {
      elapsed+=16000;
      assert.doesNotMatch(await f.read(options),/[SX]/);
      assert.equal(f.chatBinding(),null);
      assert.equal(f.audits().length,0);
      f.verify(6);
    }
    elapsed+=16000;
    assert.match(await f.read(),/S66R$/);
    f.verify(0,6,1);
    assert.equal(f.audits().length,1);
  } finally { Date.now=real; }
});

for (const mode of ['ordinary','merged']) {
  test('PM discovery holds late contradictory agent metadata before delivery: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.read({fields:{state:'working'}});
    assert.equal(f.chatBinding(),'original');
    f.verify(6);
    const idle={sessionId:'native',state:'done'};
    const late=fn=>({host:n=>n===2?fn():[idle]});
    for(const options of [
      late(()=>[{...idle,workspaceKind:'folder'}]),
      late(()=>[{...idle,kind:'web'}]),
      late(()=>({agents:[idle],hasMore:true})),
      late(()=>[{...idle,executionHostId:'remote'}]),
      late(()=>[{...idle,stagedTargetSelection:{agent:'next'}}]),
      late(()=>{ f.inventory([f.detail({...done,repoId:'other'})]); return [idle]; }),
      late(()=>{ f.inventory([f.detail({...done,workspaceKind:'folder'})]); return [idle]; }),
    ]){
      assert.doesNotMatch(await f.read(options),/[SX]/);
      f.verify(6);
      assert.ok(f.queued().every(r=>!r.attempts));
    }
    assert.match(await f.read(),/S66R$/);
    f.verify(0,6,1);
    assert.equal(f.audits().length,1);
    assert.equal(await f.read(),'');
  });
}

// B1: the CLI may report both the native worktree ID and the mapped host
// workspace ID. Discovery and delivery must share the same valid identifiers.
for (const mode of ['ordinary','merged']) {
  test('PM discovery keeps the mapped workspace ID through delivery: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    const mapped=f.detail({...done,workspaceId:f.workspace.id});
    const start=performance.now(),calls=await f.read({agents:[mapped]});
    observation(t,f,'mapped workspace ID '+mode,calls,start);
    assert.match(calls,/S88R$/);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    f.verify(0,8,1);
    assert.equal(await f.read({agents:[mapped]}),'');
    f.verify(0,8,1);
  });

  test('PM discovery rejects a wrong CLI workspace ID and recovers: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    const wrong=f.detail({...done,workspaceId:'identity:wt2:local:wrong'});
    const real=Date.now;
    let elapsed=0;
    try {
      Date.now=()=>real()+elapsed;
      for(let i=0;i<2;i++){
        const calls=await f.read({agents:[wrong]});
        assert.doesNotMatch(calls,/[SX]/);
        assert.equal(f.chatBinding(),null);
        assert.equal(f.audits().length,0);
        f.verify(8);
        assert.ok(f.queued().every(r=>!r.attempts));
      }
      elapsed+=16000;
      const start=performance.now(),calls=await f.read();
      observation(t,f,'wrong workspace recovery '+mode,calls,start);
      assert.match(calls,/S88R$/);
      assert.equal(f.chatBinding(),'original');
      assert.equal(f.audits().length,1);
      f.verify(0,8,1);
      assert.equal(await f.read(),'');
    } finally { Date.now=real; }
  });
}

// B2: pagination, totals and errors are also reported inside the nested
// scope object of host and CLI inventories.
for (const mode of ['ordinary','merged']) {
  test('PM discovery holds envelope and scope inventory pages: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    const real=Date.now;
    let elapsed=0;
    const idle={sessionId:'native',state:'done',stateStartedAt:real()};
    const scopes=[
      {hasMore:true,nextCursor:'page-2'},{nextCursor:'page-2'},{hasMore:true},
      {totalCount:2},{ok:false},{error:{code:'partial'}},
    ];
    try {
      Date.now=()=>real()+elapsed;
      const cases=[];
      for(const scope of scopes){
        cases.push({host:n=>n===2?{agents:[idle],scope}:[idle]});
        cases.push({workspaces:n=>n===2?{workspaces:[f.workspace],scope}:{workspaces:[f.workspace]}});
        cases.push({inventoryResult:{agents:[f.detail(done)],scope}});
      }
      let i=0;
      for(const options of cases){
        elapsed+=16000;
        const calls=await f.read(options);
        assert.doesNotMatch(calls,/[SX]/,String(i));
        assert.equal(f.chatBinding(),null,String(i));
        assert.equal(f.audits().length,0,String(i));
        f.verify(8);
        assert.ok(f.queued().every(r=>!r.attempts),String(i));
        i++;
      }
      elapsed+=16000;
      const start=performance.now(),calls=await f.read();
      observation(t,f,'scoped inventory recovery '+mode,calls,start);
      assert.match(calls,/S88R$/);
      assert.equal(f.chatBinding(),'original');
      assert.equal(f.audits().length,1);
      f.verify(0,8,1);
      assert.equal(await f.read(),'');
    } finally { Date.now=real; }
  });
}

// B3: every open tab's embedded sessionId/orcaSessionId and native handle
// participates in cross-tab conflict checks. Legal unrelated folders remain fine.
for (const mode of ['ordinary','merged']) {
  test('PM discovery refuses cross-tab identity conflicts: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    f.openTab('different','tab-different');
    const folder=(fields,native='different-native')=>{
      f.records.prepare("DELETE FROM agent_session_records WHERE session_id='different'").run();
      f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('different',
        JSON.stringify({provider:'codex',location:{workspaceKind:'folder',workspaceId:'folder:different'},...fields}),native);
    };
    const variants=[
      [{sessionId:'different',orcaSessionId:'original'},'different-native'],
      [{sessionId:'orca_session_id:original'},'different-native'],
      [{sessionId:'native'},'different-native'],
      [{sessionId:'bogus'},'different-native'],
      [{sessionId:'different'},'native'],
      [{sessionId:'different'},'original'],
    ];
    for(const [fields,native] of variants){
      folder(fields,native);
      const calls=await f.read();
      assert.doesNotMatch(calls,/[SX]/,JSON.stringify(fields));
      assert.equal(f.chatBinding(),null,JSON.stringify(fields));
      assert.equal(f.audits().length,0);
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts));
    }
    folder({sessionId:'different',orcaSessionId:'different'});
    const start=performance.now(),calls=await f.read();
    observation(t,f,'legal folder recovery '+mode,calls,start);
    assert.match(calls,/S88R$/);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    f.verify(0,8,1);
    assert.equal(await f.read(),'');
  });

  test('PM discovery rechecks cross-tab conflicts before commit: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('different',
      JSON.stringify({sessionId:'different',provider:'codex',
        location:{workspaceKind:'folder',workspaceId:'folder:different'}}),'different-native');
    f.openTab('different','tab-different');
    const real=Date.now;
    let elapsed=0;
    try {
      Date.now=()=>real()+elapsed;
      const calls=await f.read({host(n){
        if(n===2) f.records.prepare("UPDATE agent_session_records SET record_json=? WHERE session_id='different'")
          .run(JSON.stringify({sessionId:'different',orcaSessionId:'original',provider:'codex',
            location:{workspaceKind:'folder',workspaceId:'folder:different'}}));
        return [{sessionId:'native',state:'done',stateStartedAt:Date.now()}];
      }});
      assert.doesNotMatch(calls,/[SX]/);
      assert.equal(f.chatBinding(),null);
      assert.equal(f.audits().length,0);
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts));
      f.records.prepare("UPDATE agent_session_records SET record_json=? WHERE session_id='different'")
        .run(JSON.stringify({sessionId:'different',provider:'codex',
          location:{workspaceKind:'folder',workspaceId:'folder:different'}}));
      elapsed+=16000;
      const start=performance.now(),retry=await f.read();
      observation(t,f,'tab conflict recovery '+mode,retry,start);
      assert.match(retry,/S88R$/);
      assert.equal(f.chatBinding(),'original');
      f.verify(0,8,1);
    } finally { Date.now=real; }
  });

  test('PM discovery holds a bound chat when another open tab collides: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    assert.match(await f.read(),/S66R$/);
    f.verify(0,6,1);
    const put=(fields)=>f.records.prepare("UPDATE agent_session_records SET record_json=? WHERE session_id='other'")
      .run(JSON.stringify({provider:'codex',location:{workspaceKind:'folder',workspaceId:'folder:other'},...fields}));
    f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('other',
      JSON.stringify({sessionId:'other',orcaSessionId:'original',provider:'codex',
        location:{workspaceKind:'folder',workspaceId:'folder:other'}}),'other-native');
    f.openTab('other','tab-other');
    await f.send('result-7');
    assert.doesNotMatch(await f.read(),/[SX]/);
    f.verify(1,6,1);
    assert.ok(f.queued().every(r=>!r.attempts));
    put({sessionId:'other'});
    assert.match(await f.read(),/S11R$/);
    f.verify(0,7,2);
    assert.equal(f.audits().length,1);
  });
}

// B5: a conflicting projectHostSetupId on host or CLI evidence holds both
// discovery and dispatch. Omitting the optional field stays compatible.
for (const mode of ['ordinary','merged']) {
  test('PM discovery refuses conflicting host setup IDs across checks: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    const real=Date.now;
    let elapsed=0;
    const live=extra=>({sessionId:'native',state:'done',stateStartedAt:Date.now(),...extra});
    try {
      Date.now=()=>real()+elapsed;
      // Host agents.list, second discovery observation.
      let calls=await f.read({host:n=>n===2?[live({projectHostSetupId:'unrelated-setup'})]:[live()]});
      assert.doesNotMatch(calls,/[SX]/);
      assert.equal(f.chatBinding(),null);
      assert.equal(f.audits().length,0);
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts));
      assert.doesNotMatch(await f.read(),/[SX]/);
      f.verify(8);
      elapsed+=16000;
      // CLI agent list, second discovery observation.
      calls=await f.read({host(n){
        if(n===2) f.inventory([f.detail({...done,projectHostSetupId:'unrelated-setup'})]);
        return [live()];
      }});
      assert.doesNotMatch(calls,/[SX]/);
      assert.equal(f.chatBinding(),null);
      assert.equal(f.audits().length,0);
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts));
      elapsed+=16000;
      // Host agents.list, final dispatch observation.
      calls=await f.read({host:n=>n===4?[live({projectHostSetupId:'unrelated-setup'})]:[live()]});
      assert.doesNotMatch(calls,/[SX]/);
      assert.equal(f.chatBinding(),'original');
      assert.equal(f.audits().length,1);
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts));
      // CLI agent list, final dispatch observation.
      calls=await f.read({host(n){
        if(n===2) f.inventory([f.detail({...done,projectHostSetupId:'unrelated-setup'})]);
        return [live()];
      }});
      assert.doesNotMatch(calls,/[SX]/);
      assert.equal(f.chatBinding(),'original');
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts));
      // Recovery without the optional field delivers the eight once.
      const start=performance.now(),retry=await f.read();
      observation(t,f,'setup conflict recovery '+mode,retry,start);
      assert.match(retry,/S88R$/);
      f.verify(0,8,1);
      assert.equal(f.audits().length,1);
      assert.equal(await f.read(),'');
    } finally { Date.now=real; }
  });
}

// B4: exact successful receipts stay deduplicated across a manual pick or
// rebind, while new events, addresses and bodies remain independent.
for (const mode of ['ordinary','merged']) for (const picked of ['same','other']) {
  test('PM discovery keeps exact receipts after manual '+picked+' pick: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    await f.send('result-7');
    await f.send('result-8');
    const original=f.queued().map(r=>({...r}));
    assert.equal(original.length,8);
    const start=performance.now(),first=await f.read();
    observation(t,f,'receipt initial '+mode+' '+picked,first,start);
    assert.match(first,/S88R$/);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    f.verify(0,8,1);
    await f.reopen();
    const target=picked==='same'?'original':'picked';
    if(picked==='other'){
      const record=JSON.stringify({provider:'codex',createdAt:Date.now()-3600000,sessionId:'picked',
        location:{workspaceId:f.row.id,workspaceKind:'git-worktree',executionHostId:'local'}});
      f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('picked',record,'native-picked');
      f.openTab('picked','tab-picked');
    }
    await bindPrimaryChatSession({projectId:f.projectId,role:'pm',sessionId:target});
    assert.equal(f.chatBinding(),target);
    const normal=picked==='same'?{}:{
      agents:[f.detail({...done,orcaSessionId:'picked'})],
      host:()=>[{sessionId:'native-picked',state:'done',stateStartedAt:Date.now()}],
    };
    for(let i=0;i<3;i++) assert.equal(await f.read(normal),'');
    f.verify(0,8,1);
    f.replayRows(original);
    assert.equal(f.queued().length,0);
    for(let i=0;i<3;i++) assert.equal(await f.read(normal),'');
    f.verify(0,8,1);
    assert.equal(f.audits().length,1);
    if(picked==='same'){
      // A new event with identical text is still delivered once.
      await f.send('result-7');
      assert.match(await f.read(),/S11R$/);
      f.verify(0,9,2);
    }
    // Different addresses and bodies are independent, never swallowed.
    f.replayRows([original[0]],{targetSessionId:'foreign'});
    assert.equal(f.queued().length,1);
    f.replayRows([{...original[0],body:original[0].body+' 变更'}]);
    assert.equal(f.queued().length,2);
  });
}

// B6: an already bound PM keeps its exact target verified. A second legal
// idle chat in the same tree must not silence it, while busy, duplicate and
// conflicting evidence still hold delivery until it can be verified again.
const boundSecondWindow = (f, {id='second-pm', native='native-second', adopted=native}={}) => {
  f.records.prepare('DELETE FROM agent_session_tabs WHERE session_id=?').run(id);
  f.records.prepare('DELETE FROM agent_session_records WHERE session_id=?').run(id);
  f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(id,
    JSON.stringify({sessionId:id,provider:'codex',createdAt:Date.now()-3600000,
      location:{workspaceId:f.row.id,workspaceKind:'git-worktree',executionHostId:'local'}}),adopted);
  f.openTab(id,'tab-'+id);
  return {
    cli(state='done'){
      return f.detail({...done,state,orcaSessionId:id,sessionId:native,updatedAt:Date.now()});
    },
    host(state='done'){
      return {sessionId:native,state,stateStartedAt:Date.now()};
    },
  };
};
const boundOptions = (f,second,state='done') => ({
  agents:[f.detail(done), second.cli(state)],
  host:()=>[{sessionId:'native',state:'done',stateStartedAt:Date.now()}, second.host(state)],
});

for (const mode of ['ordinary','merged']) {
  test('PM discovery bound target keeps delivering with a second idle chat: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:0});
    f.openTab();
    const bound=await f.read();
    assert.doesNotMatch(bound,/[SX]/);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    f.verify(0);
    const second=boundSecondWindow(f);
    for(let i=1;i<=8;i++) await f.send('result-'+i);
    await f.reopen();
    const options=boundOptions(f,second);
    const first=await f.read(options);
    assert.match(first,/S88R$/);
    f.verify(0,8,1);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    assert.equal(f.binding(),f.workspace.id);
    assert.equal(f.notices.filter(n=>n.body.includes('手动选择')).length,0);
    for(let i=0;i<4;i++){
      const repeat=await f.read(options);
      assert.doesNotMatch(repeat,/[SX]/);
      f.verify(0,8,1);
      assert.equal(f.chatBinding(),'original');
      assert.equal(f.audits().length,1);
    }
  });

  test('PM discovery bound target keeps existing receipts with a second idle chat: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:6});
    f.openTab();
    const initial=f.queued().map(r=>({...r}));
    assert.match(await f.read(),/S66R$/);
    f.verify(0,6,1);
    const second=boundSecondWindow(f);
    await f.send('result-7');
    await f.send('result-8');
    const options=boundOptions(f,second);
    const calls=await f.read(options);
    assert.match(calls,/S22R$/);
    f.verify(0,8,2);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    f.replayRows(initial);
    assert.equal(f.queued().length,0);
    assert.equal(await f.read(options),'');
    f.verify(0,8,2);
  });

  test('PM discovery bound target accepts a late idle second chat before send: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:0});
    f.openTab();
    await f.read();
    assert.equal(f.chatBinding(),'original');
    await f.send('result-1');
    await f.send('result-2');
    let second;
    const original=f.detail(done);
    const calls=await f.read({agents:[original],host(n){
      if(n===2){
        second=boundSecondWindow(f);
        f.inventory([original,second.cli()]);
      }
      return [{sessionId:'native',state:'done',stateStartedAt:Date.now()},
        ...(second?[second.host()]:[])];
    }});
    assert.ok(second);
    assert.match(calls,/S22R$/);
    f.verify(0,2,1);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    assert.equal(await f.read(boundOptions(f,second)),'');
    f.verify(0,2,1);
  });

  test('PM discovery bound target waits for busy second chat then delivers once: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:0});
    f.openTab();
    await f.read();
    assert.equal(f.chatBinding(),'original');
    const second=boundSecondWindow(f);
    await f.send('result-1');
    await f.send('result-2');
    for(let i=0;i<3;i++){
      const calls=await f.read(boundOptions(f,second,'working'));
      assert.doesNotMatch(calls,/[SX]/);
      f.verify(2);
      assert.ok(f.queued().every(r=>!r.attempts));
      assert.equal(f.chatBinding(),'original');
      assert.equal(f.audits().length,1);
    }
    const calls=await f.read(boundOptions(f,second,'done'));
    assert.match(calls,/S22R$/);
    f.verify(0,2,1);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    assert.equal(await f.read(boundOptions(f,second,'done')),'');
    f.verify(0,2,1);
  });

  test('PM discovery bound target holds duplicate or colliding tabs and recovers once: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:0});
    f.openTab();
    await f.read();
    assert.equal(f.chatBinding(),'original');
    for(let i=1;i<=8;i++) await f.send('result-'+i);
    const hold=async label=>{
      const calls=await f.read();
      assert.doesNotMatch(calls,/[SX]/,label);
      f.verify(8);
      assert.ok(f.queued().every(r=>!r.attempts),label);
      assert.equal(f.chatBinding(),'original',label);
      assert.equal(f.audits().length,1,label);
    };
    f.openTab('original','tab-dup');
    await hold('duplicate target');
    f.records.prepare("DELETE FROM agent_session_tabs WHERE tab_id='tab-dup'").run();
    boundSecondWindow(f,{id:'second-pm',native:'native-second',adopted:'native'});
    await hold('handle collision');
    f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='second-pm'").run();
    f.records.prepare("DELETE FROM agent_session_records WHERE session_id='second-pm'").run();
    f.records.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('broken',
      JSON.stringify({sessionId:'broken',orcaSessionId:'original',provider:'codex',
        location:{workspaceKind:'folder',workspaceId:'folder:broken'}}),'broken-native');
    f.openTab('broken','tab-broken');
    await hold('contradictory tab');
    f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='broken'").run();
    f.records.prepare("DELETE FROM agent_session_records WHERE session_id='broken'").run();
    boundSecondWindow(f,{id:'third-pm',native:'native-third'});
    f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='third-pm'").run();
    f.openTab('third-pm','tab');
    await hold('duplicate tab id');
    f.records.prepare("DELETE FROM agent_session_tabs WHERE session_id='third-pm'").run();
    f.records.prepare("DELETE FROM agent_session_records WHERE session_id='third-pm'").run();
    const calls=await f.read();
    assert.match(calls,/S88R$/);
    f.verify(0,8,1);
    assert.equal(f.chatBinding(),'original');
    assert.equal(f.audits().length,1);
    assert.equal(await f.read(),'');
    f.verify(0,8,1);
  });

  test('PM discovery bound target lets a manual pick recover the original chat: '+mode,async t=>{
    const f=await pmFixture(t,{mode,count:0});
    f.openTab();
    await f.read();
    assert.equal(f.chatBinding(),'original');
    boundSecondWindow(f,{id:'second-pm',native:'native-second',adopted:'native'});
    for(let i=1;i<=8;i++) await f.send('result-'+i);
    assert.doesNotMatch(await f.read(),/[SX]/);
    f.verify(8);
    assert.ok(f.queued().every(r=>!r.attempts));
    await bindPrimaryChatSession({projectId:f.projectId,role:'pm',sessionId:'original'});
    assert.equal(f.chatBinding(),'original');
    assert.match(await f.read(),/S88R$/);
    f.verify(0,8,1);
    assert.equal(f.audits().length,1);
    assert.equal(await f.read(),'');
    f.verify(0,8,1);
  });
}
