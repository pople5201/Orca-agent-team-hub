import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { closeAllDbs, getProjectDbById, runImmediateTransaction } from '../src/core/db.js';
import { addGitMemberToProject, bindPrimaryChatSession, ensureOnDemandMember, ensureRetroMember, provisionGitTeamProject, updateMemberProfile } from '../src/core/provision.js';
import { arbitrateTask, claimTask, coalesceQueuedDeliveriesForRole, compactTeamStatusForMcp,
  createTask, enqueuePendingDelivery, getTeamStatus, listQueuedDeliveries, manageEpic, mergeTask,
  notifyRole, pruneObsoleteQueuedDeliveries, recordDecision, resolveHumanDecision, reviewTask, submitTask } from '../src/core/engine.js';
import { APPROVE, DECLINE, PANEL_GATED_SCOPES, PROPOSE, SCOPES, SPECIALISTS, classifyScope, requiresPanelApproval } from '../src/core/governance.js';
import { collectRetro } from '../src/core/retro.js';
import { groupDeliveries, protectedLeads, recentLeads, reportAddress, selectLead, webAddress, webQueue } from '../src/core/lead-routing.js';
import { webChatRound, selectBestMatchingWebTab } from '../src/core/ego-web-bridge.js';
import { handleJsonRpcMessage } from '../src/mcp/server.js';
import { buildRoleHandoffMessage, buildRoleStartupPrompt, maybeAutoWakeOnNewEvents } from '../src/plugin/worker.js';
import { compactBoardForPanelIpc, getProjectBoardById, humanReviewEpic } from '../src/core/engine.js';
import { buildWebChatPushMessage } from '../src/core/ego-web-bridge.js';
import './workspace-guidance.js';
import { applyProjectWorktreeLayout } from '../src/core/worktree-layout.js';

const web = 'https://gemini.google.com/u/0/app/dedicated';
async function fixture(t, template = 'market_ops', layout = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'model-test-'));
  const repo = path.join(base, 'app');
  const env = { TEAM_HUB_HOME: path.join(base, 'hub'), ORCA_USER_DATA_PATH: base, PATH: process.env.PATH };
  const backup = { ...process.env };
  const orca = new DatabaseSync(path.join(base, 'agent-session-domain.db'));
  t.after(() => {
    orca.close();
    closeAllDbs();
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key];
      else process.env[key] = backup[key];
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    'commit', '--allow-empty', '-qm', 'start']);
  const project = await provisionGitTeamProject({ repoPath: repo, templateId: template,
    roles: template === 'market_ops' ? ['lead','pm','pricing','fact_check'] : undefined, env });
  const wt = Object.fromEntries(project.members.map(m => [m.role, m.worktree_path]));
  const projectId = project.project_id;
  const { db } = await getProjectDbById(projectId, { env });
  const call = (role, opts = {}) => ({ worktreePath: wt[role], env, ...opts });
  const epic = (id, options = {}) => manageEpic(call('lead', { action: 'create', title: 'Scope ' + id,
    goal: 'price', archSpec: 'same terms', sourceSessionId: id, ...options })).then(r => r.epic.id);
  const create = (epicId, options = {}) => createTask(call('pm', { epicId, assigneeRole: 'pricing',
    title: 'Review comparable offers', description: 'check', ...options })).then(r => r.task);
  orca.exec(`
    CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY,record_json TEXT,adopted_native_id TEXT);
    CREATE TABLE agent_session_tabs(session_id TEXT,tab_id TEXT);
    CREATE TABLE journal_chat_state(session_id TEXT,last_activity_at INTEGER);
  `);
  for (const [id, wtPath] of [['A',wt.lead],['B',wt.lead],['P',wt.pm],['other',repo]]) {
    orca.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(id, JSON.stringify({
      provider: id === 'A' ? 'codex' : 'antigravity', location: { workspaceId: 'repo::' + wtPath },
    }), 'native-' + id);
    orca.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run(id, 'tab-' + id);
  }
  const cli = path.join(base, 'fake.cjs');
  const log = path.join(base, 'sent');
  const layoutFile = path.join(base, 'layout.json');
  fs.writeFileSync(layoutFile, JSON.stringify({
    visibleAfterLaunch: false, failures: 0, parents: {}, writes: [], lists: 0, ...layout,
  }));
  const readLayout = () => JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs'), a = process.argv.slice(2);
const path = require('node:path');
const dir = path.dirname(${JSON.stringify(wt.pm)});
const file = ${JSON.stringify(layoutFile)};
const state = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const row = id => ({
  id, identity: {key: 'wt2:local:' + id},
  path: path.join(dir, id), parentWorktreeId: state.parents[id] ?? null,
});
if (a[0] === 'skill') {
  process.stdout.write('[ego-browser:skill] end of guide');
} else if (a[0] === 'nodejs') {
  process.stdin.resume();
  process.stdin.on('end', () => process.stdout.write('__TEAM_HUB_EGO_JSON__'+JSON.stringify({sent:false,reason:'confirmed_chat_missing'})));
} else if (a[0] === 'project' && a[1] === 'setups') {
  process.stdout.write(JSON.stringify({ok:false,error:{code:'unknown_command'}}));
  process.exitCode=1;
} else if (a[0] === 'worktree' && a[1] === 'list') {
  state.lists++;
  save();
  const worktrees = fs.readdirSync(dir)
    .filter(id => id === 'pm' || !state.visibleAfterLaunch ||
      (state.launched && state.lists > (state.hiddenLists || 0)))
    .map(role => {
      const tree = row(role);
      if (state.chats && role === 'lead') {
        tree.id = 'repo::' + tree.path;
        tree.repoId = 'repo';
        tree.hostId = 'local';
      }
      return tree;
    });
  process.stdout.write(JSON.stringify({ok:true,result:{worktrees}}));
} else if (a[0] === 'worktree' && a[1] === 'set' && a.includes('--parent-worktree')) {
  const idFor = flag => a[a.indexOf(flag)+1].replace(/^identity:wt2:local:/, '');
  const role = idFor('--worktree');
  const parent = idFor('--parent-worktree');
  state.writes.push([role,parent]);
  if (state.failures > 0) {
    state.failures--;
    save();
    process.stdout.write(JSON.stringify({ok:false,error:{message:'parent unavailable'}}));
  } else {
    state.parents[role] = parent;
    save();
    process.stdout.write(JSON.stringify({ok:true,result:{worktree:row(role)}}));
  }
} else if (a[0] === 'worktree' && a.includes('--display-name')) {
  process.stdout.write(JSON.stringify({ok:true,result:{}}));
} else if (a[0] === 'agent' && a[1] === 'launch') {
  state.launched = true;
  save();
  fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(['launch',a[a.indexOf('--prompt')+1]])+'\\n');
  process.stdout.write(JSON.stringify({ok:true,result:{sessionId:'R'}}));
} else if (a[0] === 'agent' && a[1] === 'list') {
  process.stdout.write(JSON.stringify({ok:true,result:{agents:state.chats || []}}));
} else if (a[0] === 'orchestration' && a[1] === 'send') {
  fs.appendFileSync(${JSON.stringify(log)},JSON.stringify([a[a.indexOf('--to')+1],a[a.indexOf('--body')+1]])+'\\n');
  process.stdout.write(a.some(s=>s.includes('no-receipt')) ? '{}' : JSON.stringify({ok:true,result:{id:'stored'}}));
} else process.exit(2);
`, { mode: 0o700 });
  env.ORCA_CLI_COMMAND = cli;
  env.EGO_BROWSER_COMMAND = cli;
  Object.assign(process.env, env);
  const logs = [];
  // Simulate the actual remaining chat after an original tab disappears.
  // No matching host evidence means the fallback must remain queued.
  const host = {has:()=>false};
  async function availableLead(id) {
    const worktreeId='repo::'+wt.lead;
    const chat={kind:'chat',hostId:'local',orcaSessionId:id,worktreeId,state:'done',
      updatedAt:Date.now(),agent:id==='A'?'codex':'antigravity'};
    fs.writeFileSync(layoutFile,JSON.stringify({...readLayout(),chats:[chat]}));
    await updateMemberProfile({projectId,role:'lead',orcaWorkspaceId:worktreeId,env});
    host.has=name=>['workspace.list','agents.list'].includes(name);
    host.call=async name=>name==='workspace.list'
      ? {workspaces:[{id:worktreeId,hostId:'local',path:wt.lead,kind:'worktree',projectId:'repo'}]}
      : {agents:[{sessionId:'native-'+id,state:'done'}]};
  }
  const tick = () => maybeAutoWakeOnNewEvents({ host,
    panels: { post() {} }, log(s) {
      logs.push(s);
      if (/error|failed/.test(s) && !s.startsWith('[worktree-layout]')) throw new Error(s);
    } }, { autoWakeOnHandoff: true });
  const sent = () => fs.existsSync(log) ? fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse) : [];
  await updateMemberProfile({ projectId, env, role: 'lead', webChatUrl: web });
  return { env, db, orca, projectId, wt, call, epic, create, sent, tick, readLayout, logs, availableLead };
}

test('A, B and the Web Lead own separate routes without rebinding or leaking across projects', async t => {
  const { env, db, projectId, wt, epic, create, call } = await fixture(t);
  const a = await epic('A');
  const b = await epic(null, { env: { ...env, ORCA_AGENT_SESSION_ID: 'B' } });
  const c = await epic(null, { env: { ...env, TEAM_HUB_WEB_LEAD: '1' } });
  assert.deepEqual(recentLeads(db), [webAddress(web),'B','A']);
  assert.equal(db.prepare("SELECT orca_chat_session_id FROM member_profiles WHERE role='lead'").get().orca_chat_session_id, null);
  for (const source of ['other','P','native-A',null]) await assert.rejects(epic(source), { code: 'INVALID_REPORT_SOURCE' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM epics').get().n, 3);
  const handoff = await notifyRole(call('lead', { sourceSessionId: 'B', targetRole: 'pm', epicId: a, message: 'next' }));
  const event = handoff.notification.event_id;
  const task = await create(a, { originEventId: event });
  assert.equal(reportAddress(db, { taskId: task.id }), 'B');
  assert.equal(reportAddress(db, { epicId: a }), 'A');
  await assert.rejects(create(b, { originEventId: event }), { code: 'INVALID_REPORT_SOURCE' });
  await assert.rejects(notifyRole(call('pm', { targetRole: 'lead', message: 'not scoped' })), { code: 'INVALID_REPORT_SOURCE' });
  await assert.rejects(notifyRole(call('pm', { targetRole: 'lead', message: 'wrong scope', epicId: b, taskId: task.id })));
  for (const epicId of [a,b,c]) await notifyRole(call('pm', { targetRole: 'lead', message: 'result', epicId }));
  const rows = listQueuedDeliveries(db, 'lead');
  assert.deepEqual(rows.map(r => r.target_session_id), ['A','B',webAddress(web)]);
  assert.throws(() => coalesceQueuedDeliveriesForRole(rows), { code: 'MIXED_RECIPIENTS' });
  assert.equal(groupDeliveries(rows).length, 3);
  assert.deepEqual(webQueue(rows, { web_chat_url: web, chat_channel: 'orca' }), [rows[2]]);
  assert.equal(webQueue(rows, { web_chat_url: web + '2', chat_channel: 'web_ego' }).length, 0);
  assert.deepEqual([...protectedLeads(db)].sort(), ['A','B']);
  await bindPrimaryChatSession({ projectId, role: 'lead', sessionId: 'B', env });
  const decision = await recordDecision(call('lead', { sourceSessionId: 'A', action: 'ask_human', title: 'Approve?' }));
  assert.equal(decision.human_decision.session_id, 'A');
  assert.equal(reportAddress(db, { epicId: a }), 'A');
  const packet = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'notify_role', arguments: { worktree_path: wt.pm, target_role: 'lead', message: 'followup',
      reply_to_event_id: event } } }, env);
  assert.equal(packet.result.isError, false);
  assert.equal(listQueuedDeliveries(db, 'lead').at(-1).target_session_id, 'B');
});

test('worker delivers each addressed report once, even when another channel is configured or a tab closes', async t => {
  const { env, db, orca, projectId, epic, call, sent, tick, availableLead } = await fixture(t);
  const a = await epic('A'), b = await epic('B');
  await updateMemberProfile({ projectId, role: 'lead', chatChannel: 'web_ego', env });
  await tick();
  const report = (epicId, message) => notifyRole(call('pm', { targetRole:'lead', message, epicId }));
  await report(a, 'only-one');
  await report(b, 'only-two');
  await tick();
  await tick();
  const mail = sent();
  assert.equal(mail.length, 2);
  assert.deepEqual(mail.map(x => x[0]), ['orca_session_id:A','orca_session_id:B']);
  assert.match(mail[0][1], /only-one/);
  assert.doesNotMatch(mail[0][1], /only-two/);
  assert.doesNotMatch(mail[1][1], /only-one/);
  orca.exec("DELETE FROM agent_session_tabs WHERE session_id='A'");
  await report(a, 'fallback');
  await tick();
  assert.equal(sent().length,2);
  assert.equal(listQueuedDeliveries(db,'lead')[0].attempts,0);
  await availableLead('B');
  await tick();
  assert.equal(sent()[2][0], 'orca_session_id:B');
  orca.exec("DELETE FROM agent_session_tabs WHERE session_id='B'");
  await updateMemberProfile({ projectId, role: 'lead', chatChannel: 'orca', env });
  await report(a, 'retain');
  await tick();
  assert.equal(sent().length, 3);
  assert.equal(listQueuedDeliveries(db,'lead').length, 1);
});

test('busy, waiting and switching are holds. Foreign worktrees and retired web links cannot receive', () => {
  const member = { worktree_path:'/role', web_chat_url:web };
  const read = id => ({ session_id:id, workspace_path: id === 'X' ? '/other' : '/role', tab_open:true });
  const pick = (opts = {}) => selectLead({ member, requested:'A', recent:['X','B'], read, chats:[], ...opts });
  for (const state of ['working','waiting','blocked']) {
    const route = pick({ chats:[{ kind:'chat', orcaSessionId:'A', state }] });
    assert.equal(route.id,'A');
    assert.ok(route.hold);
  }
  assert.equal(pick({ read: id => ({ ...read(id), staged_target:{ agent:'test' } }) }).hold,'queued_for_switch');
  assert.equal(pick({ requested:'X' }).id,'B');
  assert.equal(pick({ read: () => undefined, chats:[{ kind:'chat',orcaSessionId:'B' }] }).hold, 'queued_for_inventory');
  assert.equal(pick({ read: id => id === 'A' ? null : read(id) }).id, 'B');
  assert.equal(pick({ requested:'X', recent:[webAddress(web),'B'] }).web,true);
  assert.equal(pick({ requested:webAddress(web) }).web,true);
  assert.equal(pick({ requested:webAddress(web + 'other') }).id,'B');
  assert.equal(selectBestMatchingWebTab([{url:web + '2'}],web), null);
  assert.equal(webAddress('https://gemini.google.com/app'),null);
  assert.equal(webAddress('https://example.org/app/abc'),null);
});

test('same dedup key across chats never replaces a report', async t => {
  const { db } = await fixture(t);
  runImmediateTransaction(db, tx => {
    for (const id of ['A','B','A']) enqueuePendingDelivery(tx, {
      targetRole:'lead', targetSessionId:id, dedupKey:'same', body:id,
    });
  });
  assert.deepEqual(listQueuedDeliveries(db,'lead').map(r=>r.body),['A','B']);
});

test('web round checks exact URL, user ownership, generation and drafts before sending', async () => {
  const state = { url:web, selector:'textarea', text:'' };
  const calls = [];
  const page = { snapshot:async()=>{}, focus:async()=>{}, evaluate:async (f, arg) => arg ? true : { ...state },
    keyboard:{ insertText:async s=>{ state.text=s; calls.push(s); }, press:async k=>calls.push(k) },
    waitForFunction:async()=>true };
  const tabs = [{ label:'p1', url:web }];
  const space = { id:7, name:'dedicated' };
  const run = () => webChatRound({ listTaskSpaces:async()=>[space], useTaskSpace:async()=>({
    tabs:async()=>tabs, page:()=>page,
  }) }, { spaceName:space.name, hosts:['gemini.google.com'], target:web, message:'result' });
  space.ownership='agentDelegatedToUser';
  assert.equal((await run()).sent,false);
  space.ownership='agent';
  state.busy=true;
  assert.equal((await run()).reason,'busy_generating');
  state.busy=false;
  state.text='user draft';
  assert.equal((await run()).reason,'draft_present');
  state.text='';
  state.url=web+'2';
  assert.equal((await run()).sent,false);
  assert.deepEqual(calls,[]);
  state.url=web;
  assert.equal((await run()).sent,true);
  assert.deepEqual(calls,['result','Enter']);
});

test('five accepted outcomes per project make one durable, independent retro, including non-code tasks', async t => {
  const { db, env, wt, call, epic, create, projectId } = await fixture(t);
  const a = await epic('A'), b = await epic('B');
  const cancelled = await create(a);
  await arbitrateTask(call('pm', { taskId:cancelled.id, action:'cancel', reason:'superseded' }));
  const ids = [];
  for (let n=1; n<=10; n++) {
    const task = await create(n % 2 ? a : b);
    const taskId = task.id;
    ids.push(taskId);
    assert.equal(task.delivery_kind, 'artifact');
    const claim = await claimTask(call('pricing', { taskId }));
    const submission = call('pricing', { taskId, leaseToken:claim.lease_token, summary:'Comparable' });
    await assert.rejects(submitTask(submission), { code:'INVALID_INPUT' });
    const { task:sent } = await submitTask({ ...submission, artifactRefs:['evidence/offers.csv'] });
    assert.equal(sent.commit_sha,null);
    assert.deepEqual(sent.evidence.artifact_refs,['evidence/offers.csv']);
    await reviewTask(call('pm', { taskId, mode:'pm_gate', verdict:'approve', reviewNotes:'checked' }));
    await assert.rejects(mergeTask(call('pm', { taskId })), { code:'INVALID_INPUT' });
    const finish = call('pm', { taskId, mergeNotes:'checked against source' });
    const result = await mergeTask(finish);
    assert.equal(Boolean(result.retro_batch_id),n % 5 === 0);
    await assert.rejects(mergeTask(finish), { code:'INVALID_STATE' });
    assert.equal(listQueuedDeliveries(db,'retro').length,Math.floor(n/5));
    if (n===4) assert.equal(await ensureRetroMember(projectId,{ env }),false);
    if (n===5) {
      assert.equal(await ensureRetroMember(projectId,{ env }),true);
      assert.equal(await ensureRetroMember(projectId,{ env }),true);
      wt.retro = db.prepare("SELECT worktree_path FROM member_profiles WHERE role='retro'").get().worktree_path;
      assert.notEqual(wt.retro,wt.pm);
      assert.equal(fs.readFileSync(path.join(wt.retro,'.agent-role'),'utf8').trim(),'retro');
    }
  }
  const status = compactTeamStatusForMcp(await getTeamStatus(call('retro')));
  assert.deepEqual(status.retro.pending.map(b=>b.task_ids),[ids.slice(0,5),ids.slice(5)]);
  assert.match(status.role_guide,/retro/);
  const id = status.retro.pending[0].id;
  const packet = await handleJsonRpcMessage({jsonrpc:'2.0', id:1, method:'tools/call',params:{
    name:'team_status', arguments:{worktree_path:wt.retro,retro_batch_id:id},
  }},env);
  assert.equal(packet.result.isError,false);
  const detail = JSON.parse(packet.result.content[0].text).retro_batch;
  assert.deepEqual(detail.tasks.map(row => row.id),ids.slice(0,5));
  assert.equal(new Set(detail.tasks.map(row => row.epic_id)).size,2);
  assert.ok(detail.tasks.every(row=>!('lease_token' in row) && row.review_notes.includes('checked')
    && row.evidence.artifact_refs[0] === 'evidence/offers.csv'));
  await assert.rejects(getTeamStatus(call('pricing',{retroBatchId:id})),{code:'PERMISSION_DENIED'});
  await assert.rejects(getTeamStatus(call('pm',{retroBatchId:'RETRO-other-123'})),{code:'NOT_FOUND'});
  await updateMemberProfile({ env, projectId, role: 'lead', enabled: false });
  const batch = await rpc({ wt, env }, 'pm', 'team_status', { retro_batch_id: id });
  assert.match(batch.role_guide, /负责人亲审/);
  assert.match(batch.role_guide, /总控负责拆单/);
  await updateMemberProfile({ env, projectId, role: 'lead', enabled: true });
  assert.doesNotMatch((await getTeamStatus(call('pm', { retroBatchId: id }))).role_guide, /负责人亲审/);
  await assert.rejects(create(a,{assigneeRole:'retro'}), { code:'INVALID_INPUT' });
  await assert.rejects(claimTask(call('retro')), {code:'PERMISSION_DENIED'});
  await assert.rejects(notifyRole(call('pricing',{targetRole:'pm',message:'spoof',retroBatchId:id})), {code:'PERMISSION_DENIED'});
  const report = call('retro',{targetRole:'pm',message:'verified 5',retroBatchId:id});
  await notifyRole(report);
  await assert.rejects(notifyRole(report), {code:'INVALID_STATE'});
  closeAllDbs();
  const fresh = (await getProjectDbById(projectId,{env})).db;
  assert.equal(listQueuedDeliveries(fresh,'pm').filter(r=>r.body.includes('verified 5')).length,1);
  assert.equal(listQueuedDeliveries(fresh,'retro').length,1);
  assert.equal((await getTeamStatus(call('pm'))).retro.latest.id,id);
  assert.equal(fresh.prepare('PRAGMA quick_check').get().quick_check,'ok');
});

test('a final report survives closure and the event watcher handles bursts over 40 events', async t => {
  const { db, call, epic, create, tick, sent } = await fixture(t);
  const a = await epic('A');
  const { id:taskId } = await create(a, { deliveryKind:'code' });
  const claim = await claimTask(call('pricing',{taskId}));
  const submission = call('pricing',{taskId,leaseToken:claim.lease_token,summary:'done'});
  await assert.rejects(submitTask({ ...submission,artifactRefs:['note'] }), {code:'INVALID_INPUT'});
  await submitTask({ ...submission,branchName:'dev',commitSha:'aabbccd' });
  await reviewTask(call('pm',{taskId,mode:'pm_gate',verdict:'approve',reviewNotes:'checked'}));
  await assert.rejects(mergeTask(call('pm',{taskId,mergeNotes:'skip'})), {code:'INVALID_INPUT'});
  await tick();
  runImmediateTransaction(db, tx => {
    const stmt = tx.prepare("INSERT INTO events(actor_role, actor_source, event_type, created_at) VALUES ('system','test','TEST',?)");
    for(let i=0;i<42;i++) stmt.run(new Date().toISOString());
  });
  await mergeTask(call('pm',{taskId,mergeCommitSha:'abcdef0'}));
  await tick();
  await tick();
  assert.equal(sent().length,1);
  assert.equal(sent()[0][0],'orca_session_id:A');
  await notifyRole(call('pm',{targetRole:'lead',taskId,message:'final report'}));
  await manageEpic(call('lead',{action:'finalize_review',epicId:a,verdict:'approve',note:'all good'}));
  const rows = runImmediateTransaction(db,tx=>pruneObsoleteQueuedDeliveries(tx,'lead')).kept_rows;
  assert.equal(rows.length,1);
  assert.match(rows[0].body,/final report/);
  await tick();
  assert.equal(sent().length,2);
});

test('upgrading a v4 outbox preserves undelivered mail and skips historical completion events', async t => {
  const { db, env, projectId } = await fixture(t);
  db.exec(`DROP INDEX idx_pending_target;
    ALTER TABLE pending_deliveries DROP COLUMN target_session_id;
    ALTER TABLE tasks DROP COLUMN delivery_kind;
    ALTER TABLE tasks DROP COLUMN origin_event_id;
    DROP TABLE retro_batches;
    DELETE FROM meta WHERE key='retro_cursor';
    UPDATE meta SET value='4' WHERE key='schema_version';`);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO pending_deliveries(target_role,subject,body,created_at,updated_at) VALUES('pm','old','keep',?,?)").run(now,now);
  db.prepare("INSERT INTO events(actor_role,actor_source,event_type,created_at) VALUES('pm','test','TASK_MERGED',?)").run(now);
  const max = db.prepare('SELECT MAX(id) n FROM events').get().n;
  for (let n=0; n<2; n++) {
    closeAllDbs();
    const fresh = (await getProjectDbById(projectId, { env })).db;
    assert.equal(listQueuedDeliveries(fresh,'pm')[0].body,'keep');
    assert.equal(listQueuedDeliveries(fresh,'pm')[0].target_session_id,null);
    assert.equal(fresh.prepare("SELECT value FROM meta WHERE key='retro_cursor'").get().value,String(max));
    assert.deepEqual(fresh.prepare('PRAGMA foreign_key_check').all(),[]);
  }
});

test('deleted tab and missing web space fall back in project order, uncertain sends are held', async t => {
  const { db, orca, epic, tick, call, sent, env, availableLead } = await fixture(t);
  const a = await epic('A');
  const w = await epic(null, { env:{ ...env,TEAM_HUB_WEB_LEAD:'1' } });
  const b = await epic('B');
  await tick();
  orca.exec("DELETE FROM agent_session_tabs WHERE session_id='B'; DELETE FROM agent_session_records WHERE session_id='B'");
  const report = (epicId, message) => notifyRole(call('pm',{targetRole:'lead',epicId,message}));
  await availableLead('A');
  await report(b,'from deleted B');
  await tick();
  assert.equal(sent().length,1);
  assert.equal(sent()[0][0],'orca_session_id:A');
  await report(w,'from missing web');
  await tick();
  assert.equal(sent()[1][0],'orca_session_id:A');
  await report(a,'no-receipt');
  await tick();
  await tick();
  assert.equal(sent().length,3);
  assert.equal(listQueuedDeliveries(db,'lead')[0].last_error,'receipt_unknown');
});

test('web MCP offers and permits Lead tools only, PM can answer a task handoff by ID', async t => {
  const { env, wt, call, epic, create, db } = await fixture(t);
  const webEnv={ ...env, TEAM_HUB_WEB_LEAD:'1' };
  const list = await handleJsonRpcMessage({jsonrpc:'2.0',id:1,method:'tools/list'},webEnv);
  assert.equal(list.result.tools.length,5);
  const denied = await handleJsonRpcMessage({jsonrpc:'2.0',id:2,method:'tools/call',params:{
    name:'task_create',arguments:{worktree_path:wt.pm},
  }},webEnv);
  assert.equal(denied.result.isError,true);
  const a = await epic('A');
  const task = await create(a);
  const handoff=await notifyRole(call('lead',{targetRole:'pm', sourceSessionId:'B', taskId:task.id, message:'clarify'}));
  await notifyRole(call('pm',{targetRole:'lead',replyToEventId:handoff.notification.event_id,message:'answered'}));
  assert.equal(listQueuedDeliveries(db,'lead')[0].target_session_id,'B');
  await assert.rejects(create(a,{originEventId:handoff.notification.event_id}),{code:'INVALID_REPORT_SOURCE'});
});

test('retro opens once at task five, then the same chat receives the next five', async t => {
  const { db, call, epic, create, tick, sent, orca, readLayout } =
    await fixture(t, 'market_ops', { visibleAfterLaunch: true });
  const a=await epic('A');
  for (let n=1;n<=10;n++) {
    const {id:taskId}=await create(a);
    const claim=await claimTask(call('pricing',{taskId}));
    await submitTask(call('pricing',{taskId,leaseToken:claim.lease_token,summary:'verified',artifactRefs:['report.md']}));
    await reviewTask(call('pm',{taskId,mode:'pm_gate',verdict:'approve',reviewNotes:'verified'}));
    await mergeTask(call('pm',{taskId,mergeNotes:'verified'}));
    if (n===5) {
      await tick();
      const member=db.prepare("SELECT * FROM member_profiles WHERE role='retro'").get();
      assert.equal(member.orca_chat_session_id,'R');
      assert.equal(member.orca_workspace_id, 'identity:wt2:local:retro');
      orca.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run('R',JSON.stringify({
        provider:member.preferred_agent,location:{workspaceId:'repo::'+member.worktree_path},
      }),'native-R');
      orca.exec("INSERT INTO agent_session_tabs VALUES ('R','tab-R')");
    }
  }
  await tick();
  await tick();
  const messages = sent().filter(([,body])=>body.includes('独立复盘批次'));
  assert.deepEqual(messages.map(([id])=>id),['launch','orca_session_id:R']);
  assert.deepEqual(readLayout().writes, [['retro','pm']]);
  assert.equal(listQueuedDeliveries(db,'retro').length,0);
});

test('Archify is suggested after 20 code completions, with a seven-day cooldown and no artifact inflation', async t => {
  const { db, epic, create, call } = await fixture(t);
  const a = await epic('A');
  const template = await create(a);
  await assert.rejects(notifyRole(call('pm',{targetRole:'retro',message:'force'})), {code:'PERMISSION_DENIED'});
  const batch = (kind, day) => runImmediateTransaction(db, tx => {
    const now = new Date(Date.UTC(2026,0,day)).toISOString();
    for (let i=0;i<5;i++) {
      const id='TASK-'+(1000+tx.prepare('SELECT COUNT(*) n FROM tasks').get().n);
      tx.prepare(`INSERT INTO tasks(id,epic_id,title,description,assignee_role,status,created_by,created_at,updated_at,delivery_kind)
        SELECT ?,epic_id,title,description,assignee_role,'MERGED',created_by,created_at,updated_at,?
        FROM tasks WHERE id=?`).run(id,kind,template.id);
      tx.prepare("INSERT INTO events(task_id,epic_id,actor_role,actor_source,event_type,created_at) VALUES (?,?,'pm','test','TASK_MERGED',?)")
        .run(id,a,now);
    }
    return collectRetro(tx,now).body.includes('Archify');
  });
  assert.equal(batch('artifact',1),false);
  assert.deepEqual(Array.from({length:4},()=>batch('code',1)),[false,false,false,true]);
  assert.deepEqual(Array.from({length:4},()=>batch('code',3)),[false,false,false,false]);
  assert.equal(batch('code',8),true);
});

test('a second publisher in the same Epic gets one scoped result as soon as their group finishes', async t => {
  const { db, call, epic, create } = await fixture(t);
  const a = await epic('A');
  await create(a);
  const transfer = await notifyRole(call('lead', { sourceSessionId:'B',targetRole:'pm',epicId:a,message:'Compare both markets' }));
  const request = {originEventId:transfer.notification.event_id};
  const units = [await create(a,request),await create(a,request)];
  for (const [i,task] of units.entries()) {
    const taskId=task.id;
    const claim=await claimTask(call('pricing',{taskId}));
    await submitTask(call('pricing',{taskId,leaseToken:claim.lease_token,summary:'market '+i,artifactRefs:['quote.csv']}));
    await reviewTask(call('pm',{taskId,mode:'pm_gate',verdict:'approve',reviewNotes:'source confirmed'}));
    await mergeTask(call('pm',{taskId,mergeNotes:'terms checked'}));
    assert.equal(listQueuedDeliveries(db,'lead').length,i);
  }
  const [result] = listQueuedDeliveries(db,'lead');
  assert.equal(result.target_session_id,'B');
  assert.match(result.body,/market 0/);
  assert.match(result.body,/market 1/);
  assert.doesNotMatch(result.body,/TASK-001/);
});

function ownerChoice(db, id, choice) {
  return runImmediateTransaction(db, tx => resolveHumanDecision(tx, {decisionId:id, chosenOption:choice}));
}
async function rpc(f, role, name, args) {
  const res=await handleJsonRpcMessage({jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name, arguments:{worktree_path:f.wt[role],...args},
  }},f.env);
  const result=JSON.parse(res.result.content[0].text);
  if(res.result.isError) throw Object.assign(new Error(result.error.message),{code:result.error.code});
  return result;
}

function gitAt(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { encoding: 'utf8' }).trim();
}

async function deliver(f, task, options) {
  const role = task.assignee_role;
  const taskId = task.id;
  if (task.on_demand) {
    assert.ok(await ensureOnDemandMember(f.projectId, role, { env: f.env }));
    f.wt[role] = f.db.prepare('SELECT worktree_path FROM member_profiles WHERE role=?').get(role).worktree_path;
  }
  const claim = await claimTask(f.call(role, { taskId }));
  return submitTask(f.call(role, { taskId, leaseToken: claim.lease_token, summary: 'delivered', ...options }));
}

async function accept(f, task, mergeCommitSha = null) {
  const taskId = task.id;
  await reviewTask(f.call('pm', { taskId, verdict: 'approve', reviewNotes: 'verified', screenshotVerified: true }));
  return mergeTask(f.call('pm', { taskId, mergeCommitSha, mergeNotes: 'reproduced' }));
}

test('delegation: personal diagnosis and explicit repair are distinct across startup, short handoff and web', async t => {
  const f = await fixture(t);
  const lead = { role: 'lead', notes: 'existing memory' };
  for (const text of [buildRoleStartupPrompt(lead, f.wt.lead),
    buildRoleHandoffMessage(lead, f.wt.lead, 'resume'), buildWebChatPushMessage(lead),
    (await rpc(f, 'lead', 'team_status', {})).role_guide]) {
    assert.match(text, /亲看原图.*复现.*证据、影响、轻重、改法和可复验标准/);
    assert.match(text, /缺材料.*自己下结论.*不转派.*不自动立项整改.*不改稿/);
    assert.match(text, /看看并改好.*先诊断.*正式派工.*复验/);
    assert.match(text, /grilling.*推荐/);
    assert.match(text, /全权处理.*只授权推进.*本次不用团队.*限当次.*门禁/);
    assert.match(text, /旧规格.*最新业主决定.*暂停冲突写入.*保留成果.*总控.*正式派工/);
  }
  const pm = (await getTeamStatus(f.call('pm'))).role_guide;
  assert.match(pm, /反复不达标.*跨审或换人/);
  assert.doesNotMatch(pm, /负责人亲审/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);
  assert.deepEqual(listQueuedDeliveries(f.db, 'pm'), []);
  assert.deepEqual((await getTeamStatus(f.call('lead'))).governance_warnings, []);
  const review = await rpc(f, 'lead', 'epic_manage', { action:'create', title:'看看为什么这么烂',
    goal:'负责人亲自审代码并终审', arch_spec:'禁止由负责人独自编码交付', source_session_id:'A' });
  assert.deepEqual(review.governance_warnings, []);
  const solo = await rpc(f, 'lead', 'epic_manage', { action:'create', title:'开发',
    goal:'由负责人独自编码交付', arch_spec:'全权处理，直接做，大胆改', source_session_id:'A' });
  assert.equal(solo.governance_warnings[0].code, 'SOLO_PLAN');
  assert.match(solo.governance_warnings[0].message, /正式派执行单/);
});

test('delegation: legacy plans distinguish a self-assignment from prohibitions and personal inspection', async t => {
  const f = await fixture(t, 'core_team');
  for (const [spec, expected] of [
    ['lead 在独立分支 design/purchase-ui 亲自制作并验证可运行的前台设计候选，独占该分支 web 的 Vue 和样式，禁止重复写入。', true],
    ['lead 在独立分支 `design/purchase-ui` 亲自制作并验证可运行的前台设计候选。', true],
    ['举例：lead 在独立分支 `design/purchase-ui` 亲自制作。', false],
    ['lead 在独立分支亲自制作并验证可运行的前台设计候选。', true],
    ['禁止负责人亲自制作', false],
    ['负责人亲看原稿', false],
    ['禁止负责人亲自修复登录问题。', false],
    ['lead 在独立分支亲自评审修复方案。', false],
    ['lead 在独立分支亲自修复登录问题。', true],
  ]) {
    const epicId = await f.epic('A', { archSpec: spec });
    runImmediateTransaction(f.db, db => db.prepare('DELETE FROM meta WHERE key=?').run('governance_start:' + epicId));
    const board = await getProjectBoardById(f.projectId, { env:f.env, epicId, sweep:false });
    assert.equal(board.governance_warnings.some(w => w.code === 'SOLO_PLAN'), expected, spec);
    const result = await rpc(f, 'lead', 'team_status', { epic_id: epicId });
    assert.equal(result.governance_warnings.some(w => w.code === 'SOLO_PLAN'), expected, spec);
    assert.equal(result.mcp_runtime.governance_checks, true);
    assert.equal(result.tasks.length, 0);
  }
});

test('delegation: first observation of old dirty trees survives repeat reads, DB reopen and new writes on the named branch', async t => {
  const f = await fixture(t, 'core_team');
  const root = f.wt.lead;
  const epicId = await f.epic('A', { archSpec:'lead 在独立分支 design/purchase-ui 亲自制作并验证可运行的前台设计候选。' });
  await f.epic('B');
  gitAt(root, 'switch', '-qc', 'design/purchase-ui');
  const key = 'governance_start:' + epicId;
  runImmediateTransaction(f.db, db => db.prepare('DELETE FROM meta WHERE key=?').run(key));
  const events = db => db.prepare('SELECT COUNT(*) n FROM events').get().n;
  const count = events(f.db);
  const readStart = db => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(root, 'view-' + i + '.vue'), 'original ' + i);
  await getProjectBoardById(f.projectId, { env:f.env, sweep:false });
  assert.equal(readStart(f.db), undefined);
  const status = () => rpc(f, 'lead', 'team_status', { epic_id: epicId });
  const initial = await status();
  assert.deepEqual(initial.governance_warnings.map(w => w.code), ['SOLO_PLAN']);
  const baseline = readStart(f.db);
  assert.equal(JSON.parse(baseline).lead.source, 'first_observation');
  assert.equal(Object.keys(JSON.parse(baseline).lead.dirty).length, 8);
  assert.doesNotMatch(baseline, /view-|original/);
  fs.appendFileSync(path.join(root, 'view-3.vue'), ' resumed');
  fs.writeFileSync(path.join(root, 'new.css'), 'new');
  closeAllDbs();
  const current = await status();
  const [plan, change] = current.governance_warnings;
  assert.equal(plan.code, 'SOLO_PLAN');
  assert.equal(change.code, 'UNASSIGNED_CHANGE');
  assert.match(change.message, /首次可信观察.*共 2 项.*暂停冲突写入.*保留成果/);
  assert.match(change.message, /view-3.vue/);
  assert.match(change.message, /new.css/);
  assert.deepEqual((await status()).governance_warnings, current.governance_warnings);
  const reopened = (await getProjectDbById(f.projectId, { env:f.env })).db;
  assert.equal(readStart(reopened), baseline);
  assert.equal(events(reopened), count);
  assert.equal(fs.readFileSync(path.join(root, 'view-0.vue'), 'utf8'), 'original 0');
});

test('delegation: baseline excludes old dirty work, flags extra work with zero or review-only tasks, and renders once', async t => {
  const f = await fixture(t, 'core_team');
  const root = f.wt.lead;
  fs.writeFileSync(path.join(root, 'old.js'), 'pre-existing');
  const epicId = await f.epic('A', { goal: '实现支付页' });
  const status = async () => (await rpc(f, 'lead', 'team_status', { epic_id: epicId })).governance_warnings;
  assert.deepEqual(await status(), []);
  gitAt(root, 'add', 'old.js');
  gitAt(root, 'commit', '-qm', 'previous work');
  assert.deepEqual(await status(), []);
  fs.writeFileSync(path.join(root, 'new<item>.js'), 'current');
  const [issue] = await status();
  assert.equal(issue.code, 'UNASSIGNED_CHANGE');
  assert.match(issue.message, /new<item>.js.*待核.*独立验收/);
  assert.doesNotMatch(issue.message, /old.js/);
  const { runInNewContext } = await import('node:vm');
  const panel = fs.readFileSync(new URL('../src/plugin/panel.html', import.meta.url), 'utf8');
  const element = { dataset: {}, html: [], set innerHTML(text) { this.html.push(text); } };
  const render = runInNewContext(panel.match(/function esc\(v\)[\s\S]*?\n      }/)[0] + '\n' +
    panel.match(/function renderGovernanceWarnings\(items\)[\s\S]*?\n      }/)[0] + '\nrenderGovernanceWarnings',
    { document: { getElementById: () => element } });
  const board = await getProjectBoardById(f.projectId, { env: f.env, sweep: false });
  const items = compactBoardForPanelIpc(board).governance_warnings;
  assert.deepEqual(items, [issue]);
  render(items);
  render(items);
  assert.equal(element.html.length, 1);
  assert.match(element.html[0], /分工提醒.*EPIC-001.*new&lt;item&gt;/);
  render([]);
  assert.equal(element.html.at(-1), '');
  const task = await f.create(epicId, { title:'只读审查', assigneeRole:'qa_review', fileScope:['**'] });
  await deliver(f, task, { artifactRefs:['report.md'] });
  await accept(f, task);
  const [missing, unchanged] = await status();
  assert.equal(missing.code, 'MISSING_TASK');
  assert.deepEqual(unchanged, issue);
  const msg = await notifyRole(f.call('pm', { targetRole:'lead', epicId, message:'已完成开发并交付代码' }));
  assert.ok(msg.governance_warnings.some(item => item.code === 'NO_EXECUTION'));
  const result = await humanReviewEpic({ env:f.env, projectId:f.projectId, epicId, verdict:'approve', finalCommitSha:'a1234567' });
  assert.deepEqual(result.governance_warnings.map(item => item.code), ['NO_EXECUTION','UNASSIGNED_CHANGE']);
});

async function warningCodes(f, epicId) {
  const status = await rpc(f, 'pm', 'team_status', { epic_id: epicId });
  return status.governance_warnings.map(w => w.code);
}

function approveFixtureTask(f, id) {
  const vote = f.db.prepare('SELECT id FROM human_decisions WHERE source_key=?').get('task-gate:' + id);
  ownerChoice(f.db, vote.id, APPROVE);
}

const queryDescription = '只读核查现有查询并优化 SQL 性能';
for (const [title, description = 'check'] of [
  ['为订单页开发只读视图'], ['实现只读看板'], ['验证并修复首页布局'], ['开发订单视图'], ['实现管理看板'],
  ['查询视图优化', queryDescription], ['优化查询视图', queryDescription], ['实现只读看板', queryDescription],
]) {
  test('delegation rework: protected code through a real merge — ' + title + ' / ' + description, async t => {
    const f = await fixture(t, 'core_team');
    const reviewer = await addGitMemberToProject({ projectId:f.projectId, role:'qa_review', env:f.env });
    f.wt.qa_review = reviewer.member.worktree_path;
    const epicId = await f.epic('A', { goal:'开发页面' });
    const task = await f.create(epicId, {
      assigneeRole:'general_dev', title, description, decisionScope:'global_rules', deliveryKind:'code', fileScope:['src/**'],
    });
    const dev = f.wt.general_dev;
    fs.mkdirSync(path.join(dev, 'src'));
    fs.writeFileSync(path.join(dev, 'src/home.js'), 'export const readOnly = true;\n');
    gitAt(dev, 'add', 'src/home.js');
    gitAt(dev, 'commit', '-qm', title);
    const sha = gitAt(dev, 'rev-parse', 'HEAD');
    await deliver(f, task, { commitSha:sha, branchName:'team/general_dev' });
    const submitted = await warningCodes(f, epicId);
    await rpc(f, 'qa_review', 'task_review', {
      task_id:task.id, mode:'cross_review', verdict:'LGTM', review_notes:'verified ' + sha,
    });
    const reviewed = await warningCodes(f, epicId);
    await rpc(f, 'pm', 'task_review', { task_id:task.id, mode:'pm_gate', verdict:'approve', review_notes:'verified' });
    gitAt(f.wt.pm, 'merge', '-q', '--no-ff', '--no-edit', sha);
    assert.equal(gitAt(f.wt.pm, 'rev-parse', 'HEAD^{tree}'), gitAt(dev, 'rev-parse', 'HEAD^{tree}'));
    const mergeSha = gitAt(f.wt.pm, 'rev-parse', 'HEAD');
    await rpc(f, 'pm', 'task_merge', { task_id:task.id, merge_commit_sha:mergeSha });
    const merged = await warningCodes(f, epicId);
    const final = await rpc(f, 'lead', 'epic_manage', {
      action:'finalize_review', epic_id:epicId, verdict:'approve', final_commit_sha:mergeSha,
    });
    assert.deepEqual({ submitted, reviewed, merged, final:final.governance_warnings.map(w => w.code) },
      { submitted:['CROSS_REVIEW'], reviewed:[], merged:[], final:[] });
  });
}

for (const [title, goal, archSpec, expected = []] of [
  ['首页设计稿评审', '复验页面实现', '仅评审，负责人亲看原稿'],
  ['设计稿质量评审', '好好看看，这设计为什么这么烂', '仅审不改稿'],
  ['原稿质量评审', '好好看看，这设计为什么这么烂', '仅审不改稿'],
  ['复核设计稿', '评审现有实现', '禁止开发页面。举例：实现新版首页。禁止负责人亲自制作。'],
  ['只读排查故障原因', '输出排查报告与最小修复方案', '仅只读排查，提交最小修复方案与回归用例，不改源码。'],
  ['回归复验｜确认分组修复生效', '确认修复在新工作树晚出现时能自动分组', '仅跑只读定向回归测试，交一份复验短报告。'],
  ['设计评审', '评估新版页面质量', '前端上周已完成首页开发，本次仅看原稿并给出评审结论，不做任何改动。'],
  ['独立审查自动分组修复', '独立审查已加载的修复代码', '只读审查指定提交，输出短评和可选修复方案。'],
  ['页面整改', '先评审，再修复页面', '审查岗只读排查，执行岗负责修复。', ['MISSING_TASK']],
  ['页面复核', '评审已有页面', '另由执行岗编码并提交代码。', ['MISSING_TASK']],
  ['页面维护', '修复已上线页面的布局', '旧版已完成开发，保留原稿。', ['MISSING_TASK']],
]) {
  test('delegation rework: review-only delivery at readiness and finalization — ' + title, async t => {
    const f = await fixture(t, 'core_team');
    const epicId = await f.epic('A', { title, goal, archSpec });
    const audit = await f.create(epicId, { title:'只读复核报告', assigneeRole:'qa_review', deliveryKind:'artifact' });
    await deliver(f, audit, { artifactRefs:['report.md'] });
    await accept(f, audit);
    const status = await rpc(f, 'lead', 'team_status', { epic_id:epicId });
    assert.equal(status.epics[0].status, 'READY_FOR_LEAD');
    const final = await rpc(f, 'lead', 'epic_manage', {
      action:'finalize_review', epic_id:epicId, verdict:'approve', note:'已完成评审',
    });
    assert.deepEqual([status, final].map(result => result.governance_warnings.map(w => w.code)), [expected, expected]);
  });
}

test('delegation rework: a committed review report from a developer still cannot fulfill the implementation', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A', { goal:'开发页面' });
  const report = await f.create(epicId, {
    assigneeRole:'general_dev', title:'查询视图优化', description:'只读核查现有查询并提交复核报告',
    deliveryKind:'code', fileScope:['review.md'],
  });
  const dev = f.wt.general_dev;
  fs.writeFileSync(path.join(dev, 'review.md'), 'review only');
  gitAt(dev, 'add', 'review.md');
  gitAt(dev, 'commit', '-qm', 'review only');
  const sha = gitAt(dev, 'rev-parse', 'HEAD');
  await deliver(f, report, { branchName:'team/general_dev', commitSha:sha });
  await reviewTask(f.call('pm', { taskId:report.id, verdict:'approve', reviewNotes:'reviewed document' }));
  gitAt(f.wt.pm, 'merge', '-q', '--no-ff', '--no-edit', sha);
  await mergeTask(f.call('pm', { taskId:report.id, mergeCommitSha:gitAt(f.wt.pm, 'rev-parse', 'HEAD') }));
  assert.deepEqual(await warningCodes(f, epicId), ['MISSING_TASK']);
});

test('delegation rework: a review clause neither grants nor cancels a separate delivery claim', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A', { goal:'实现新版首页' });
  await f.create(epicId, { title:'只读复核', assigneeRole:'qa_review', deliveryKind:'artifact' });
  for (const [message, expected] of [
    ['已完成评审', []],
    ['已核查页面实现', []],
    ['已完成设计稿评审，尚未完成开发', []],
    ['例如：已完成开发并交付代码', []],
    ['已完成开发并交付代码', ['NO_EXECUTION']],
    ['已完成评审，已完成开发并交付代码', ['NO_EXECUTION']],
    ['已核查并已完成开发交付代码', ['NO_EXECUTION']],
    ['已完成开发并交付代码，已完成评审', ['NO_EXECUTION']],
  ]) {
    const result = await rpc(f, 'pm', 'notify_role', { epic_id:epicId, target_role:'lead', message });
    assert.deepEqual(result.governance_warnings.map(w => w.code), expected, message);
    assert.deepEqual(await warningCodes(f, epicId), expected, message);
  }
});

test('delegation rework: a qa_audit report cannot fulfill implementation required only by the specification', async t => {
  const f = await fixture(t, 'software_dev');
  const epicId = await f.epic('A', { title:'首页', goal:'首页布局', archSpec:'执行岗负责编码并交付代码。' });
  const task = await f.create(epicId, {
    assigneeRole:'qa_audit', title:'审核配置变更', deliveryKind:'artifact', fileScope:['**'],
  });
  await deliver(f, task, { artifactRefs:['review.md'] });
  await accept(f, task);
  assert.deepEqual(await warningCodes(f, epicId), ['MISSING_TASK']);
  fs.writeFileSync(path.join(f.wt.pm, 'extra.yaml'), 'added: true');
  assert.deepEqual(await warningCodes(f, epicId), ['MISSING_TASK', 'UNASSIGNED_CHANGE']);
});

test('delegation rework: protected non-code execution requires independent review', async t => {
  const f = await fixture(t);
  const epicId = await f.epic('A');
  const report = await f.create(epicId, {
    title:'线上售价调研报告', decisionScope:'pricing', deliveryKind:'artifact', fileScope:['research.md'],
  });
  approveFixtureTask(f, report.id);
  await deliver(f, report, { artifactRefs:['research.md'] });
  assert.deepEqual(await warningCodes(f, epicId), []);
  await accept(f, report);
  const task = await f.create(epicId, {
    title:'价格表生效', description:'按已通过的范围调整线上售价并交付回执',
    decisionScope:'pricing', deliveryKind:'artifact', fileScope:['confirmation.json'],
  });
  approveFixtureTask(f, task.id);
  await deliver(f, task, { artifactRefs:['confirmation.json'] });
  assert.deepEqual(await warningCodes(f, epicId), ['CROSS_REVIEW']);
  await rpc(f, 'fact_check', 'task_review', {
    task_id:task.id, mode:'cross_review', verdict:'LGTM', review_notes:'checked current receipt',
  });
  await accept(f, task);
  assert.deepEqual(await warningCodes(f, epicId), []);
});

test('delegation rework: quoted branch identifies the right Epic in a concurrent project', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A', { archSpec:'lead 在独立分支 `design/purchase-ui` 亲自制作并验证可运行的前台设计候选。' });
  await f.epic('B', { archSpec:'在专用分支 design/other 复验页面' });
  gitAt(f.wt.lead, 'switch', '-qc', 'design/purchase-ui');
  fs.writeFileSync(path.join(f.wt.lead, 'candidate.vue'), 'new');
  const status = await rpc(f, 'lead', 'team_status', {});
  assert.deepEqual(status.governance_warnings.map(w => [w.epic_id, w.code]),
    [[epicId, 'SOLO_PLAN'], [epicId, 'UNASSIGNED_CHANGE']]);
});

test('delegation: a scoped owner quote applies to one Epic and leaves protected gates intact', async t => {
  const f = await fixture(t);
  const epicId = await f.epic('A', { goal:'由负责人独自制作', archSpec:'业主原话：这一次请你本人制作\n例外范围：draft.fig' });
  fs.writeFileSync(path.join(f.wt.lead, 'draft.fig'), 'one');
  const warnings = async () => (await getTeamStatus(f.call('lead', { epicId }))).governance_warnings;
  assert.deepEqual(await warnings(), []);
  const task = await f.create(epicId, { title:'发布视觉设计稿到生产', decisionScope:'release', fileScope:['**'] });
  assert.equal(task.approval_state, 'pending');
  await assert.rejects(claimTask(f.call('pricing', { taskId:task.id })), { code:'APPROVAL_REQUIRED' });
  fs.writeFileSync(path.join(f.wt.lead, 'batch.yaml'), 'outside');
  assert.match((await warnings())[0].message, /batch.yaml/);
  assert.doesNotMatch((await warnings())[0].message, /draft.fig/);
  const next = await f.epic('A', { goal:'由总控独自制作', archSpec:'全权处理' });
  assert.equal((await getTeamStatus(f.call('lead', { epicId:next }))).governance_warnings[0].code, 'SOLO_PLAN');
});

test('delegation: concurrent Epics use branch evidence, never a project-wide guess or a review capture', async t => {
  const f = await fixture(t, 'core_team');
  const first = await f.epic('A', { goal: '检查页面实现', archSpec: '只读复现' });
  const capture = path.join(f.wt.lead, 'screenshots');
  fs.mkdirSync(capture);
  fs.writeFileSync(path.join(capture, 'page.png'), 'evidence');
  const report = await f.create(first, { title: '检查实现', assigneeRole: 'qa_review' });
  await deliver(f, report, { artifactRefs: ['review.md'] });
  await accept(f, report);
  const issues = async () => (await getTeamStatus(f.call('lead'))).governance_warnings;
  assert.deepEqual(await issues(), []);
  const second = await f.epic('B', { goal: '实现新功能' });
  gitAt(f.wt.pm, 'switch', '-qc', 'team/' + second.toLowerCase());
  fs.writeFileSync(path.join(f.wt.pm, 'side.js'), 'change');
  gitAt(f.wt.pm, 'add', 'side.js');
  gitAt(f.wt.pm, 'commit', '-qm', 'unassigned');
  assert.deepEqual((await issues()).map(item => [item.epic_id, item.code]), [[second, 'UNASSIGNED_CHANGE']]);
  const final = await manageEpic(f.call('lead', { action:'finalize_review', epicId:first, verdict:'approve', note:'已完成评审' }));
  assert.deepEqual(final.governance_warnings, []);
});

test('delegation: approved PM integration is quiet, extra changes need execution even with unrelated or cancelled work', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A');
  const status = async () => (await getTeamStatus(f.call('pm', { epicId }))).governance_warnings;
  const code = await f.create(epicId, { title: '实现首页', assigneeRole:'general_dev', deliveryKind:'code', fileScope:['src/**'] });
  const dev = f.wt.general_dev;
  fs.mkdirSync(path.join(dev, 'src'));
  fs.writeFileSync(path.join(dev, 'src/home.js'), 'original');
  gitAt(dev, 'add', 'src/home.js');
  gitAt(dev, 'commit', '-qm', 'home');
  const sha = gitAt(dev, 'rev-parse', 'HEAD');
  await deliver(f, code, { commitSha:sha, branchName:'team/general_dev' });
  gitAt(f.wt.pm, 'cherry-pick', sha);
  const premature = await notifyRole(f.call('pm', { epicId, targetRole:'lead', message:'已验收首页' }));
  assert.ok(premature.governance_warnings.some(item => item.code === 'PM_REVIEW'));
  await accept(f, code, gitAt(f.wt.pm, 'rev-parse', 'HEAD'));
  assert.deepEqual(await status(), []);
  const cancelled = await f.create(epicId, { assigneeRole:'general_dev', title:'实现其他版本', fileScope:['**'] });
  await arbitrateTask(f.call('pm', { action:'cancel', taskId:cancelled.id, reason:'cancel' }));
  fs.appendFileSync(path.join(f.wt.pm, 'src/home.js'), '+extra');
  fs.writeFileSync(path.join(f.wt.pm, 'config.yaml'), 'new');
  const [extra] = await status();
  assert.match(extra.message, /home.js/);
  assert.match(extra.message, /config.yaml/);
  const final = await manageEpic(f.call('lead', { action:'finalize_review', epicId, verdict:'approve' }));
  assert.equal(final.governance_warnings[0].code, 'UNASSIGNED_CHANGE');
});

test('delegation: high-impact release needs current independent cross-review after every resubmission', async t => {
  const f = await fixture(t);
  const epicId = await f.epic('A');
  const task = await f.create(epicId, { decisionScope:'release', title:'实现发布规则', deliveryKind:'code' });
  const taskId = task.id;
  ownerChoice(f.db, f.db.prepare('SELECT id FROM human_decisions WHERE source_key=?').get('task-gate:'+taskId).id, APPROVE);
  const send = sha => deliver(f, task, { branchName:'team/pricing', commitSha:sha });
  const warnings = async () => (await rpc(f, 'pm', 'team_status', {})).governance_warnings.map(row => row.code);
  const cross = role => reviewTask(f.call(role, { taskId, mode:'cross_review', verdict:'LGTM', reviewNotes:'checked' }));
  await send('ab112233');
  assert.deepEqual(await warnings(), ['CROSS_REVIEW']);
  await assert.rejects(cross('pricing'), { code:'SELF_REVIEW_FORBIDDEN' });
  await cross('fact_check');
  assert.deepEqual(await warnings(), []);
  await reviewTask(f.call('pm', { taskId, verdict:'reject', reviewNotes:'update' }));
  await send('bb112233');
  assert.deepEqual(await warnings(), ['CROSS_REVIEW']);
  await cross('fact_check');
  await accept(f, task, 'cc112233');
  assert.deepEqual(await warnings(), []);
});

test('delegation: real design task can cover an artifact, a review in the same scope cannot', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A');
  const status = async () => (await getTeamStatus(f.call('pm', { epicId }))).governance_warnings;
  const task = await f.create(epicId, { assigneeRole:'visual_design', title:'制作首页设计稿', fileScope:['home.fig'] });
  fs.writeFileSync(path.join(f.wt.pm, 'home.fig'), 'delivered');
  assert.equal((await status())[0].code, 'UNASSIGNED_CHANGE');
  await deliver(f, task, { artifactRefs:['home.fig'], screenshots:['preview.png'] });
  await accept(f, task);
  assert.deepEqual(await status(), []);
});

test('delegation: all on-demand specialists reuse their profile and keep worker-only guides', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A');
  for (const role of SPECIALISTS) {
    await f.create(epicId, { title:'调研', assigneeRole: role });
    assert.ok(await ensureOnDemandMember(f.projectId, role, { env:f.env }));
    const member = f.db.prepare('SELECT * FROM member_profiles WHERE role=?').get(role);
    assert.equal(member.on_demand, 1);
    assert.ok(!fs.existsSync(path.join(member.worktree_path, 'AGENTS.md')));
    const text = buildRoleHandoffMessage(member, member.worktree_path, 'first', { isNewSession: true });
    assert.doesNotMatch(text, /负责人亲审|总控负责拆单/);
    assert.match(text, /task_claim/);
    await f.create(epicId, { title:'复核', assigneeRole:role });
    assert.ok(await ensureOnDemandMember(f.projectId, role, { env:f.env }));
    assert.equal(f.db.prepare('SELECT worktree_path FROM member_profiles WHERE role=?').get(role).worktree_path, member.worktree_path);
  }
});

test('routine and chat-aligned scopes create ready tasks without panel cards', async t => {
  const f=await fixture(t);
  const {db,call,create,epic}=f;
  const a=await epic('A');
  assert.deepEqual(PANEL_GATED_SCOPES, ['funds','release','pricing','irreversible','model']);
  assert.equal(Object.keys(SCOPES).length, 11);
  for (const scope of Object.keys(SCOPES)) assert.equal(requiresPanelApproval(scope), PANEL_GATED_SCOPES.includes(scope));
  await assert.rejects(rpc(f,'pm','task_create',{title:'No scope',epic_id:a,assignee_role:'pricing',description:'test'}),{code:'INVALID_INPUT'});
  await assert.rejects(create(a,{decisionScope:'unchecked'}),{code:'INVALID_INPUT'});
  const exempt=['routine','product','visual','architecture','global_rules','permissions'];
  const ids=[];
  for(const decisionScope of exempt){
    const title=decisionScope==='routine'?'本地支付回调模拟测试':'对话已对齐的 '+decisionScope+' 改动';
    const {task}=await rpc(f,'pm','task_create',{assignee_role:'pricing',epic_id:a,decision_scope:decisionScope,
      title,description:'local reversible change'});
    assert.equal(task.decision_scope,decisionScope);
    assert.equal(task.approval_state,'not_required');
    assert.equal(task.is_ready,true);
    ids.push(task.id);
  }
  for(const title of ['本地支付回调模拟测试','本地查款页面开发','定价模块本地实现','前端模拟退款页面','本地价格脚本模拟测试']){
    const row=await create(a,{title,description:'local simulation only'});
    assert.equal(row.decision_scope,'routine');
    assert.equal(row.approval_state,'not_required');
    assert.equal(row.is_ready,true);
    ids.push(row.id);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM human_decisions').get().n,0);
  const {queues,team_policy}=await rpc(f,'pm','team_status',{});
  assert.deepEqual(team_policy.panel_gated_scopes,['funds','release','pricing','irreversible','model']);
  assert.deepEqual(Object.keys(team_policy.decision_scopes),Object.keys(SCOPES));
  assert.ok(queues.autonomous_dispatchable.some(r=>ids.includes(r.id)));
  for(const id of ids){
    assert.equal(db.prepare('SELECT COUNT(*) n FROM human_decisions WHERE source_key=?').get('task-gate:'+id).n,0);
    assert.ok((await claimTask(call('pricing',{taskId:id}))).claimed);
  }
  const pm=await rpc(f,'pm','team_status',{});
  assert.match(pm.role_guide,/routine/);
  assert.match(pm.role_guide,/panel_gated_scopes/);
  const lead=await rpc(f,'lead','team_status',{});
  assert.match(lead.role_guide,/无需面板点按/);
  assert.match(lead.role_guide,/强审批门禁照常/);
});

test('only five panel-gated scopes wait for one positive owner choice and stay SQLite-guarded', async t => {
  const f=await fixture(t);
  const {db,call,create,epic}=f;
  const a=await epic('A');
  const gated=[];
  for(const decision_scope of PANEL_GATED_SCOPES){
    const {task}=await rpc(f,'pm','task_create',{assignee_role:'pricing',epic_id:a,decision_scope,
      title:'owner decision '+decision_scope,description:'review the action',file_scope:['pay.js']});
    assert.equal(task.decision_scope,decision_scope);
    assert.equal(task.approval_state,'pending');
    assert.equal(task.is_ready,false);
    const cards=db.prepare('SELECT id,status,question FROM human_decisions WHERE source_key=?').all('task-gate:'+task.id);
    assert.equal(cards.length,1);
    assert.equal(cards[0].status,'PENDING');
    assert.match(cards[0].question,/^是否同意/);
    gated.push({id:task.id,card:cards[0].id});
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM human_decisions WHERE source_key LIKE 'task-gate:%'").get().n,5);
  const {queues}=await rpc(f,'pm','team_status',{});
  assert.ok(queues.autonomous_dispatchable.every(r=>!gated.some(g=>g.id===r.id)));
  const first=gated[0];
  await assert.rejects(claimTask(call('pricing',{taskId:first.id})),{code:'APPROVAL_REQUIRED'});
  await assert.rejects(notifyRole(call('pm',{taskId:first.id,targetRole:'pricing',message:'go'})),{code:'APPROVAL_REQUIRED'});
  assert.throws(()=>ownerChoice(db,first.card,'yes'),{code:'INVALID_INPUT'});
  assert.throws(()=>db.prepare("UPDATE tasks SET status='IN_PROGRESS' WHERE id=?").run(first.id),/approval/);
  for(const mutation of [
    "UPDATE tasks SET title='changed' WHERE id=?",
    "UPDATE tasks SET assignee_role='fact_check' WHERE id=?",
    "UPDATE tasks SET file_scope='[\"other.js\"]' WHERE id=?",
  ]) assert.throws(()=>db.prepare(mutation).run(first.id),/approval/);
  ownerChoice(db,first.card,APPROVE);
  assert.throws(()=>ownerChoice(db,first.card,APPROVE),{code:'INVALID_STATE'});
  assert.throws(()=>db.prepare("UPDATE tasks SET title='changed later' WHERE id=?").run(first.id),/approval/);
  assert.ok((await claimTask(call('pricing',{taskId:first.id}))).claimed);
  const second=gated[1];
  ownerChoice(db,second.card,DECLINE);
  await assert.rejects(claimTask(call('pricing',{taskId:second.id})),{code:'APPROVAL_REQUIRED'});
  const third=gated[2];
  await arbitrateTask(call('pm',{taskId:third.id,action:'cancel',reason:'changed plan'}));
  assert.equal(db.prepare('SELECT status FROM human_decisions WHERE id=?').get(third.card).status,'DISMISSED');
});

test('schema 7 migration rebuilds the guard trigger and preserves historical v6 approvals', async t => {
  const f=await fixture(t);
  const {db,env,projectId,create,epic,call}=f;
  const a=await epic('A');
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value,'7');
  const freshTrigger=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='guard_scoped_work'").get().sql;
  assert.match(freshTrigger,/OLD\.decision_scope IN \('funds', 'release', 'pricing', 'irreversible', 'model'\)/);
  const pending=await create(a,{decisionScope:'permissions',title:'历史待批权限讨论',description:'old pending',workKey:'wk-perm'});
  const declined=await create(a,{decisionScope:'visual',title:'历史已拒绝视觉方向',description:'old declined',workKey:'wk-visual'});
  const approved=await create(a,{decisionScope:'architecture',title:'历史已批架构调整',description:'old approved',workKey:'wk-arch'});
  const pendingFields=await create(a,{decisionScope:'permissions',title:'历史待批同字段权限',description:'old pending fields',fileScope:['src/permissions.js']});
  const declinedFields=await create(a,{decisionScope:'visual',title:'历史已拒绝同字段视觉',description:'old declined fields',fileScope:['src/visual.js']});
  const pendingDesc=await create(a,{decisionScope:'global_rules',title:'历史待批全局规则',description:'old pending description',workKey:'wk-desc'});
  const declinedDesc=await create(a,{decisionScope:'product',title:'历史已拒绝产品方向',description:'old declined description',workKey:'wk-desc2'});
  const legacyTasks=[pending,declined,approved,pendingFields,declinedFields,pendingDesc,declinedDesc];
  assert.ok(legacyTasks.every(task=>task.approval_state==='not_required'));
  const legacyTrigger=`CREATE TRIGGER guard_scoped_work BEFORE UPDATE ON tasks
    WHEN OLD.decision_scope <> 'routine' AND (
      NEW.decision_scope <> OLD.decision_scope OR NEW.assignee_role <> OLD.assignee_role OR
      NEW.title <> OLD.title OR NEW.description <> OLD.description OR NEW.file_scope <> OLD.file_scope OR
      NEW.acceptance_criteria <> OLD.acceptance_criteria OR
      (NEW.status NOT IN ('PENDING','CANCELLED') AND NEW.approval_state <> 'approved'))
    BEGIN SELECT RAISE(ABORT, 'Protected work requires owner approval for this exact scope'); END`;
  const now=new Date().toISOString();
  const legacyRows=[
    [pending,'pending','HDEC-901','历史待批权限？','old pending','PENDING',null,null],
    [declined,'declined','HDEC-902','历史视觉方向？','old declined','ANSWERED',DECLINE,now],
    [approved,'approved','HDEC-903','历史架构调整？','old approved','ANSWERED',APPROVE,now],
    [pendingFields,'pending','HDEC-904','历史待批同字段权限？','old pending fields','PENDING',null,null],
    [declinedFields,'declined','HDEC-905','历史已拒绝同字段视觉？','old declined fields','ANSWERED',DECLINE,now],
    [pendingDesc,'pending','HDEC-906','历史待批全局规则？','old pending description','PENDING',null,null],
    [declinedDesc,'declined','HDEC-907','历史已拒绝产品方向？','old declined description','ANSWERED',DECLINE,now],
  ];
  runImmediateTransaction(db,tx=>{
    tx.exec('DROP TRIGGER IF EXISTS guard_scoped_work');
    for(const [task,state,decisionId,question,context,status,choice,resolvedAt] of legacyRows){
      tx.prepare('UPDATE tasks SET approval_state=?, version=version+1, updated_at=? WHERE id=?').run(state,now,task.id);
      tx.prepare(`INSERT INTO human_decisions(id,epic_id,role,source,source_key,question,options_json,context,status,chosen_option,created_at,resolved_at)
        VALUES (?,?,'pm','mcp_explicit',?,?,?,?,?,?,?,?)`)
        .run(decisionId,a,'task-gate:'+task.id,question,JSON.stringify([APPROVE,DECLINE]),context,status,choice,now,resolvedAt);
    }
    tx.prepare("UPDATE meta SET value='6', updated_at=? WHERE key='schema_version'").run(now);
    tx.exec(legacyTrigger);
  });
  const snapshot=d=>JSON.stringify({
    tasks:d.prepare('SELECT id,decision_scope,approval_state,status,version,updated_at FROM tasks ORDER BY id').all(),
    decisions:d.prepare('SELECT id,epic_id,source_key,question,status,chosen_option,resolved_at FROM human_decisions ORDER BY id').all(),
    events:d.prepare('SELECT COUNT(*) n FROM events').get().n,
    deliveries:d.prepare('SELECT COUNT(*) n FROM pending_deliveries').get().n,
  });
  const before=snapshot(db);
  assert.throws(()=>db.prepare("UPDATE tasks SET status='IN_PROGRESS' WHERE id=?").run(pending.id),/approval/);
  closeAllDbs();
  const {db:reopened}=await getProjectDbById(projectId,{env});
  assert.equal(reopened.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value,'7');
  const trigger=reopened.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='guard_scoped_work'").get().sql;
  assert.match(trigger,/OLD\.decision_scope IN \('funds', 'release', 'pricing', 'irreversible', 'model'\)/);
  assert.doesNotMatch(trigger,/OLD\.decision_scope <> 'routine'/);
  assert.equal(snapshot(reopened),before);
  closeAllDbs();
  const {db:again}=await getProjectDbById(projectId,{env});
  assert.equal(snapshot(again),before);
  runImmediateTransaction(again,tx=>{
    tx.prepare("UPDATE meta SET value='6' WHERE key='schema_version'").run();
  });
  closeAllDbs();
  const {db:upgraded}=await getProjectDbById(projectId,{env});
  assert.equal(upgraded.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value,'7');
  assert.equal(snapshot(upgraded),before);
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(pending.id).approval_state,'pending');
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(declined.id).approval_state,'declined');
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(approved.id).approval_state,'approved');
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(pendingFields.id).approval_state,'pending');
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(declinedFields.id).approval_state,'declined');
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(pendingDesc.id).approval_state,'pending');
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(declinedDesc.id).approval_state,'declined');
  assert.equal(upgraded.prepare('SELECT COUNT(*) n FROM human_decisions').get().n,7);
  await assert.rejects(claimTask(call('pricing',{taskId:pending.id})),{code:'APPROVAL_REQUIRED'});
  await assert.rejects(claimTask(call('pricing',{taskId:declined.id})),{code:'APPROVAL_REQUIRED'});
  await assert.rejects(notifyRole(call('pm',{taskId:pending.id,targetRole:'pricing',message:'go'})),{code:'APPROVAL_REQUIRED'});
  assert.ok((await claimTask(call('pricing',{taskId:approved.id}))).claimed);
  const freshNon=await create(a,{decisionScope:'permissions',title:'升级后权限对齐计划',description:'new local plan'});
  assert.equal(freshNon.approval_state,'not_required');
  assert.equal(freshNon.is_ready,true);
  assert.ok((await claimTask(call('pricing',{taskId:freshNon.id}))).claimed);

  // D1: held historical v6 non-gated tasks must never be reused or bypassed by a new v7 task.
  const legacyIds=legacyTasks.map(task=>task.id);
  const legacyState=()=>JSON.stringify(upgraded.prepare(
    `SELECT id,decision_scope,approval_state,status,version,updated_at FROM tasks WHERE id IN (${legacyIds.map(()=>'?').join(',')}) ORDER BY id`
  ).all(...legacyIds));
  const decisionState=()=>JSON.stringify(upgraded.prepare(
    'SELECT id,status,chosen_option,resolved_at FROM human_decisions ORDER BY id'
  ).all());
  const beforeD1Tasks=legacyState();
  const beforeD1Decisions=decisionState();
  assert.equal(upgraded.prepare("SELECT COUNT(*) n FROM human_decisions WHERE status='PENDING'").get().n,3);
  const expectFreshNonGated=async(task,old,label)=>{
    assert.notEqual(task.id,old.id,label);
    assert.equal(task.decision_scope,old.decision_scope,label);
    assert.equal(task.approval_state,'not_required',label);
    assert.equal(task.is_ready,true,label);
    assert.equal(upgraded.prepare('SELECT COUNT(*) n FROM human_decisions WHERE source_key=?').get('task-gate:'+task.id).n,0,label);
    assert.ok((await claimTask(call('pricing',{taskId:task.id}))).claimed,label);
  };
  const rebuiltPendingFields=await create(a,{decisionScope:'permissions',title:'历史待批同字段权限',description:'old pending fields',fileScope:['src/permissions.js']});
  await expectFreshNonGated(rebuiltPendingFields,pendingFields,'keyless pending fields');
  const rebuiltDeclinedFields=await create(a,{decisionScope:'visual',title:'历史已拒绝同字段视觉',description:'old declined fields',fileScope:['src/visual.js']});
  await expectFreshNonGated(rebuiltDeclinedFields,declinedFields,'keyless declined fields');
  const rebuiltPendingKey=await create(a,{decisionScope:'permissions',title:'历史待批权限讨论',description:'old pending',workKey:'wk-perm'});
  await expectFreshNonGated(rebuiltPendingKey,pending,'same work_key pending');
  const rebuiltDeclinedKey=await create(a,{decisionScope:'visual',title:'历史已拒绝视觉方向',description:'old declined',workKey:'wk-visual'});
  await expectFreshNonGated(rebuiltDeclinedKey,declined,'same work_key declined');
  const rebuiltPendingDesc=await create(a,{decisionScope:'global_rules',title:'历史待批全局规则',description:'updated pending description',workKey:'wk-desc'});
  await expectFreshNonGated(rebuiltPendingDesc,pendingDesc,'updated description pending');
  const rebuiltDeclinedDesc=await create(a,{decisionScope:'product',title:'历史已拒绝产品方向',description:'updated declined description',workKey:'wk-desc2'});
  await expectFreshNonGated(rebuiltDeclinedDesc,declinedDesc,'updated description declined');
  const approvedAgain=(await createTask(call('pm',{epicId:a,assigneeRole:'pricing',title:'历史已批架构调整',
    description:'old approved',decisionScope:'architecture',workKey:'wk-arch'}))).task;
  assert.equal(approvedAgain.id,approved.id);
  assert.equal(approvedAgain.reused,true);
  assert.equal(approvedAgain.approval_state,'approved');
  await assert.rejects(createTask(call('pm',{epicId:a,assigneeRole:'pricing',title:'历史已批架构调整',
    description:'changed approved description',decisionScope:'architecture',workKey:'wk-arch'})),{code:'INVALID_INPUT'});
  assert.equal(legacyState(),beforeD1Tasks);
  assert.equal(decisionState(),beforeD1Decisions);
  assert.equal(upgraded.prepare('SELECT COUNT(*) n FROM human_decisions').get().n,7);
  const settledPending=ownerChoice(upgraded,'HDEC-901',APPROVE);
  assert.equal(settledPending.status,'ANSWERED');
  assert.equal(settledPending.chosen_option,APPROVE);
  assert.equal(upgraded.prepare('SELECT approval_state FROM tasks WHERE id=?').get(pending.id).approval_state,'approved');
  assert.ok((await claimTask(call('pricing',{taskId:pending.id}))).claimed);

  const freshGated=await create(a,{decisionScope:'funds',title:'升级后真实打款',description:'new funds'});
  assert.equal(freshGated.approval_state,'pending');
  assert.equal(upgraded.prepare('SELECT COUNT(*) n FROM human_decisions WHERE source_key=?').get('task-gate:'+freshGated.id).n,1);
  assert.throws(()=>upgraded.prepare("UPDATE tasks SET status='IN_PROGRESS' WHERE id=?").run(freshGated.id),/approval/);
  await assert.rejects(claimTask(call('pricing',{taskId:freshGated.id})),{code:'APPROVAL_REQUIRED'});
});

test('MCP task_create schema and error state the narrowed panel policy', async t => {
  const f=await fixture(t);
  const list=await handleJsonRpcMessage({jsonrpc:'2.0',id:1,method:'tools/list'},f.env);
  const tool=list.result.tools.find(item=>item.name==='task_create');
  assert.match(tool.inputSchema.properties.decision_scope.description,/no panel click/);
  assert.match(tool.inputSchema.properties.decision_scope.description,/funds, release, pricing, irreversible, model/);
  const res=await handleJsonRpcMessage({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'task_create',arguments:{
    worktree_path:f.wt.pm,epic_id:'EPIC-X',title:'x',description:'y',assignee_role:'pricing',
  }}},f.env);
  assert.equal(res.result.isError,true);
  const payload=JSON.parse(res.result.content[0].text);
  assert.match(payload.error.message,/仅 funds、release、pricing、irreversible、model 须等业主在面板批准/);
});

test('non-gated local work launches the on-demand specialist immediately without any panel card', async t => {
  const f=await fixture(t,'core_team');
  const {db,create,epic,tick,sent}=f;
  const a=await epic('A');
  await tick();
  const task=await create(a,{assigneeRole:'pricing',decisionScope:'routine',title:'本地定价与查款脚本模拟实现',
    description:'local only',deliveryKind:'code',fileScope:['src/pricing.js']});
  assert.equal(task.decision_scope,'routine');
  assert.equal(task.approval_state,'not_required');
  assert.equal(task.is_ready,true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM human_decisions').get().n,0);
  await tick();
  const profile=db.prepare("SELECT * FROM member_profiles WHERE role='pricing'").get();
  assert.ok(profile);
  assert.equal(profile.orca_chat_session_id,'R');
  assert.equal(sent().filter(([target])=>target==='launch').length,1);
});

test('red-line titles escalate only non-gated scopes while local simulation titles stay routine', async t => {
  const f=await fixture(t);
  const {db,create,epic}=f;
  const a=await epic('A');
  assert.equal(classifyScope('routine','部署到生产环境'),'release');
  assert.equal(classifyScope('routine','正式上线'),'release');
  assert.equal(classifyScope('permissions','开通生产权限'),'release');
  assert.equal(classifyScope('permissions','授予管理员权限'),'release');
  assert.equal(classifyScope('routine','执行退款转账'),'funds');
  assert.equal(classifyScope('routine','线上调价'),'pricing');
  assert.equal(classifyScope('routine','永久删除旧订单'),'irreversible');
  assert.equal(classifyScope('product','部署到生产'),'release');
  assert.equal(classifyScope('routine','本地模拟支付回调与查款页面开发'),'routine');
  assert.equal(classifyScope('permissions','讨论团队权限调整'),'permissions');
  assert.equal(classifyScope('global_rules','更新本地协作规则文档'),'global_rules');
  for(const [title,expected] of [
    ['部署到生产环境','release'],['开通生产权限','release'],['授予管理员权限','release'],
    ['执行退款转账','funds'],['线上调价','pricing'],['永久删除旧订单','irreversible'],
  ]){
    const row=await create(a,{title,description:'explicit action'});
    assert.equal(row.decision_scope,expected,title);
    assert.equal(row.approval_state,'pending',title);
    assert.equal(row.is_ready,false,title);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM human_decisions WHERE source_key=?').get('task-gate:'+row.id).n,1);
  }
  const local=await create(a,{title:'本地模拟退款与部署到生产流程测试',description:'local simulation only'});
  assert.equal(local.decision_scope,'routine');
  assert.equal(local.approval_state,'not_required');
  assert.equal(local.is_ready,true);
  const escalated=await create(a,{title:'开通生产权限',decisionScope:'permissions',description:'explicit action'});
  assert.equal(escalated.decision_scope,'release');
  assert.equal(escalated.approval_state,'pending');
});

test('the lean team only adds the requested specialist after approval, then reuses the workspace', async t=>{
  const f=await fixture(t,'core_team');
  const {db,wt,create,epic,projectId,env,tick,sent}=f;
  assert.deepEqual(Object.keys(wt),['lead','pm','general_dev']);
  const a=await epic('A');
  await tick();
  const first=await create(a,{assigneeRole:'pricing',decisionScope:'pricing',title:'Change live price'});
  assert.equal(first.delivery_kind,'artifact');
  assert.equal(first.on_demand,1);
  await tick();
  const profile=()=>db.prepare("SELECT * FROM member_profiles WHERE role='pricing'").get();
  assert.equal(profile(),null);
  assert.equal(await ensureOnDemandMember(projectId,'pricing',{env}),false);
  const id=db.prepare('SELECT id FROM human_decisions WHERE source_key=?').get('task-gate:'+first.id).id;
  ownerChoice(db,id,APPROVE);
  await tick();
  const added=profile();
  assert.equal(added.orca_chat_session_id,'R');
  assert.equal(fs.readFileSync(path.join(added.worktree_path,'.agent-role'),'utf8').trim(),'pricing');
  assert.equal(added.preferred_surface,'chat');
  assert.equal(await ensureOnDemandMember(projectId,'pricing',{env}),true);
  const next=await create(a,{assigneeRole:'pricing'});
  assert.equal(next.on_demand,1);
  assert.equal(next.delivery_kind,'artifact');
  await tick();
  assert.equal(profile().worktree_path,added.worktree_path);
  assert.equal(sent().filter(([target])=>target==='launch').length,1);
  assert.deepEqual(f.readLayout().writes, [['pricing','pm']]);
  for(const role of ['lead','pm','agy_seo','unknown','market_research','ui_design']){
    assert.equal(await ensureOnDemandMember(projectId,role,{env}),false);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM member_profiles').get().n,4);
  assert.equal(SPECIALISTS.includes('ops_release'),false);
});

test('late Orca discovery and a transient parent failure recover without launching twice', async t => {
  const f = await fixture(t, 'core_team', { visibleAfterLaunch: true, hiddenLists: 2, failures: 1 });
  const epicId = await f.epic('A');
  await f.tick();
  const task = { assigneeRole: 'qa_review', title: 'Verify worktree grouping' };
  await f.create(epicId, task);
  await f.tick();
  const created = f.readLayout();
  assert.equal(created.parents.qa_review, 'pm');
  const binding = f.db.prepare("SELECT orca_workspace_id FROM member_profiles WHERE role='qa_review'").get();
  assert.equal(binding.orca_workspace_id, 'identity:wt2:local:qa_review');
  assert.deepEqual(created.writes, [['qa_review', 'pm'], ['qa_review', 'pm']]);
  assert.ok(f.logs.some(line => line.includes('qa_review') && line.includes('skipped')));
  assert.ok(f.logs.some(line => line.includes('qa_review') && line.includes('parent unavailable')));
  await f.create(epicId, task);
  await f.tick();
  assert.deepEqual(f.readLayout().writes, created.writes);
  assert.equal(f.sent().filter(([target]) => target === 'launch').length, 1);
  assert.equal(f.sent().filter(([target]) => target === 'orca_session_id:R').length, 1);
  assert.equal(listQueuedDeliveries(f.db, 'qa_review').length, 0);
});

test('a persistent layout error is reported and bounded independently of delivery', async t => {
  const f = await fixture(t, 'core_team', { failures: 100 });
  const epicId = await f.epic('A');
  await f.tick();
  await f.create(epicId, { assigneeRole: 'architecture_review', title: 'Review dispatch' });
  await f.tick();
  const attempts = f.readLayout().writes.length;
  assert.ok(attempts > 1 && attempts <= 4);
  assert.ok(f.logs.some(line => line.includes('architecture_review') && line.includes('exhausted')));
  const member = f.db.prepare("SELECT orca_workspace_id FROM member_profiles WHERE role='architecture_review'").get();
  assert.equal(member.orca_workspace_id, null);
  await f.tick();
  assert.equal(f.readLayout().writes.length, attempts);
  assert.equal(f.sent().filter(([target]) => target === 'launch').length, 1);
  assert.equal(listQueuedDeliveries(f.db, 'architecture_review').length, 0);
});

test('a worker restart after provisioning recovers the binding and respects stale identities', async t => {
  const f = await fixture(t, 'core_team');
  const epicId = await f.epic('A');
  await f.tick();
  await f.create(epicId, { assigneeRole: 'qa_review', title: 'Review layout' });
  assert.equal(await ensureOnDemandMember(f.projectId, 'qa_review', { env: f.env }), true);
  await f.tick();
  const binding = f.db.prepare("SELECT orca_workspace_id FROM member_profiles WHERE role='qa_review'");
  assert.equal(binding.get().orca_workspace_id, 'identity:wt2:local:qa_review');
  assert.deepEqual(f.readLayout().writes, [['qa_review', 'pm']]);
  assert.equal(f.sent().filter(([target]) => target === 'launch').length, 1);
  await updateMemberProfile({ projectId: f.projectId, role: 'qa_review', env: f.env, orcaWorkspaceId: 'identity:stale' });
  const result = await applyProjectWorktreeLayout(f.projectId, { roles: ['qa_review'], env: f.env });
  assert.deepEqual(result.skipped.map(item => item.role), ['qa_review']);
  assert.equal(binding.get().orca_workspace_id, 'identity:stale');
  assert.deepEqual(f.readLayout().writes, [['qa_review', 'pm']]);
});

test('flat layout stays flat even when the new member appears only after launch', async t => {
  const f = await fixture(t, 'core_team', { visibleAfterLaunch: true });
  f.db.prepare("INSERT OR REPLACE INTO meta (key,value,updated_at) VALUES ('worktree_layout','flat',?)")
    .run(new Date().toISOString());
  const epicId = await f.epic('A');
  await f.tick();
  await f.create(epicId, { assigneeRole: 'ui_design', title: 'Check panel empty states' });
  await f.tick();
  assert.deepEqual(f.readLayout().writes, []);
  assert.ok(f.readLayout().lists >= 2);
  assert.equal(f.sent().filter(([target]) => target === 'launch').length, 1);
  assert.equal(listQueuedDeliveries(f.db, 'ui_design').length, 0);
});

test('removed roles, unready dependencies and paused dispatch cannot create worktrees',async t=>{
  const {create,epic,env,projectId,db}=await fixture(t);
  const a=await epic('A');
  await assert.rejects(create(a,{assigneeRole:'market_research'}),{code:'INVALID_STATE'});
  const dependency=await create(a);
  await create(a,{assigneeRole:'writer',dependsOn:[dependency.id]});
  await create(a,{assigneeRole:'architecture_review',allowAutonomous:false});
  for (const r of ['writer','architecture_review']) assert.equal(await ensureOnDemandMember(projectId,r,{env}),false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM member_profiles').get().n,4);
});

async function withBatches(t, count) {
  const f=await fixture(t);
  const a=await f.epic('A'), template=await f.create(a);
  const ids=runImmediateTransaction(f.db,tx=>{
    const result=[], now=new Date().toISOString();
    for(let i=1;i<=5*count;i++){
      const id='TASK-'+(100+i);
      tx.prepare("INSERT INTO tasks(id,epic_id,title,description,assignee_role,status,created_by,created_at,updated_at) SELECT ?,epic_id,title,description,assignee_role,'MERGED',created_by,created_at,updated_at FROM tasks WHERE id=?").run(id,template.id);
      tx.prepare("INSERT INTO events(task_id,epic_id,actor_role,actor_source,event_type,created_at) VALUES (?,?,'pm','test','TASK_MERGED',?)").run(id,a,now);
      if(i%5===0) result.push(collectRetro(tx,now).id);
    }
    return result;
  });
  await ensureRetroMember(f.projectId,{env:f.env});
  f.wt.retro=f.db.prepare("SELECT worktree_path FROM member_profiles WHERE role='retro'").get().worktree_path;
  f.report=(i,findings)=>rpc(f,'retro','notify_role',{target_role:'pm',message:'evidence in batch '+i,retro_batch_id:ids[i],findings});
  return f;
}

test('three adjacent evidenced reviews produce a reversible PM checklist and owner-only plan, never automatic changes',async t=>{
  const f=await withBatches(t,4);
  const tags=['renewal','architecture'];
  await assert.rejects(f.report(0,['arbitrary instruction']),{code:'INVALID_INPUT'});
  await f.report(2,tags);await f.report(0,tags);
  assert.deepEqual((await rpc(f,'pm','team_status',{})).team_policy.improvements,[]);
  const {notification}=await f.report(1,tags);
  assert.equal(notification.proposals.length,2);
  await f.report(3,tags);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM improvements').get().n,2);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM human_decisions WHERE status='PENDING'").get().n,1);
  const review=(role,key,verdict)=>rpc(f,role,'decision_record',{action:'review_improvement',
    improvement_id:notification.proposals.find(item=>item.category===key).id,verdict,reason:'compare next batch'});
  await assert.rejects(review('lead','renewal','adopt'),{code:'PERMISSION_DENIED'});
  await assert.rejects(review('pm','architecture','adopt'),{code:'INVALID_STATE'});
  await assert.rejects(review('retro','renewal','adopt'),{code:'PERMISSION_DENIED'});
  const done=await review('pm','renewal','adopt');
  assert.equal(done.checklist.length,1);
  assert.match(done.checklist[0],/续费/);
  const claimed=await claimTask(f.call('pricing'));
  assert.deepEqual(claimed.project_checklist,done.checklist);
  assert.deepEqual((await review('pm','renewal','revoke')).checklist,[]);
  const opt=f.db.prepare("SELECT id FROM human_decisions WHERE source_key LIKE 'proposal-gate:%'").get();
  ownerChoice(f.db,opt.id,PROPOSE);
  assert.equal(f.db.prepare("SELECT status FROM improvements WHERE category='architecture'").get().status,'PLAN_ONLY');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM decisions').get().n,0);
});

test('a clean batch breaks recurrence, PM may decline and project history survives reopen',async t=>{
  const f=await withBatches(t,5);
  for(const [i,issues] of [['sources'],[],['sources'],['sources']].entries())await f.report(i,issues);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM improvements').get().n,0);
  const {notification}=await f.report(4,['sources']);
  closeAllDbs();
  const pm=await rpc(f,'pm','decision_record',{action:'review_improvement',
    improvement_id:notification.proposals[0].id,verdict:'dismiss',reason:'discussed'});
  assert.deepEqual(pm.checklist,[]);
  assert.equal(pm.proposal.status,'DECLINED');
});
