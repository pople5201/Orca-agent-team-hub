import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { closeAllDbs, getProjectDbById, runImmediateTransaction } from '../src/core/db.js';
import { bindPrimaryChatSession, ensureOnDemandMember, ensureRetroMember, provisionGitTeamProject, updateMemberProfile } from '../src/core/provision.js';
import { arbitrateTask, claimTask, coalesceQueuedDeliveriesForRole, compactTeamStatusForMcp,
  createTask, enqueuePendingDelivery, getTeamStatus, listQueuedDeliveries, manageEpic, mergeTask,
  notifyRole, pruneObsoleteQueuedDeliveries, recordDecision, resolveHumanDecision, reviewTask, submitTask } from '../src/core/engine.js';
import { APPROVE, DECLINE, PROPOSE, SCOPES, SPECIALISTS } from '../src/core/governance.js';
import { collectRetro } from '../src/core/retro.js';
import { groupDeliveries, protectedLeads, recentLeads, reportAddress, selectLead, webAddress, webQueue } from '../src/core/lead-routing.js';
import { webChatRound, selectBestMatchingWebTab } from '../src/core/ego-web-bridge.js';
import { handleJsonRpcMessage } from '../src/mcp/server.js';
import { maybeAutoWakeOnNewEvents } from '../src/plugin/worker.js';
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
} else if (a[0] === 'worktree' && a[1] === 'list') {
  state.lists++;
  save();
  const worktrees = fs.readdirSync(dir)
    .filter(id => id === 'pm' || !state.visibleAfterLaunch ||
      (state.launched && state.lists > (state.hiddenLists || 0)))
    .map(row);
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
  process.stdout.write(JSON.stringify({ok:true,result:{agents:[]}}));
} else if (a[0] === 'orchestration' && a[1] === 'send') {
  fs.appendFileSync(${JSON.stringify(log)},JSON.stringify([a[a.indexOf('--to')+1],a[a.indexOf('--body')+1]])+'\\n');
  process.stdout.write(a.some(s=>s.includes('no-receipt')) ? '{}' : JSON.stringify({ok:true,result:{id:'stored'}}));
} else process.exit(2);
`, { mode: 0o700 });
  env.ORCA_CLI_COMMAND = cli;
  env.EGO_BROWSER_COMMAND = cli;
  Object.assign(process.env, env);
  const logs = [];
  const tick = () => maybeAutoWakeOnNewEvents({ host: { has: () => false },
    panels: { post() {} }, log(s) {
      logs.push(s);
      if (/error|failed/.test(s) && !s.startsWith('[worktree-layout]')) throw new Error(s);
    } }, { autoWakeOnHandoff: true });
  const sent = () => fs.existsSync(log) ? fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse) : [];
  await updateMemberProfile({ projectId, env, role: 'lead', webChatUrl: web });
  return { env, db, orca, projectId, wt, call, epic, create, sent, tick, readLayout, logs };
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
  const { env, db, orca, projectId, epic, call, sent, tick } = await fixture(t);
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
  const { db, orca, epic, tick, call, sent, env } = await fixture(t);
  const a = await epic('A');
  const w = await epic(null, { env:{ ...env,TEAM_HUB_WEB_LEAD:'1' } });
  const b = await epic('B');
  await tick();
  orca.exec("DELETE FROM agent_session_tabs WHERE session_id='B'; DELETE FROM agent_session_records WHERE session_id='B'");
  const report = (epicId, message) => notifyRole(call('pm',{targetRole:'lead',epicId,message}));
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

test('routine research proceeds, all protected scopes wait for a positive owner choice', async t => {
  const f=await fixture(t);
  const {db,call,create,epic}=f;
  const a=await epic('A');
  await assert.rejects(rpc(f,'pm','task_create',{title:'No scope',epic_id:a,assignee_role:'pricing',description:'test'}),{code:'INVALID_INPUT'});
  const ordinary=await create(a,{title:'调查定价和促销，只提交方案'});
  assert.equal(ordinary.is_ready,true);
  await assert.rejects(create(a,{decisionScope:'unchecked'}),{code:'INVALID_INPUT'});
  const gated=[];
  for(const decision_scope of Object.keys(SCOPES).filter(k=>k!=='routine')){
    const {task}=await rpc(f,'pm','task_create',{assignee_role:'pricing',epic_id:a,decision_scope,title:'owner decision',description:'review the action'});
    assert.equal(task.approval_state,'pending');
    assert.equal(task.is_ready,false);
    gated.push(task.id);
  }
  const row=await create(a,{title:'部署到生产环境'});
  assert.equal(row.decision_scope,'release');
  const {queues,team_policy}=await rpc(f,'pm','team_status',{});
  assert.ok(queues.autonomous_dispatchable.every(r=>!gated.includes(r.id)));
  assert.ok(team_policy.decision_scopes.funds);
  const id=gated[0];
  const vote=db.prepare('SELECT id FROM human_decisions WHERE source_key=?').get('task-gate:'+id);
  await assert.rejects(claimTask(call('pricing',{taskId:id})),{code:'APPROVAL_REQUIRED'});
  await assert.rejects(notifyRole(call('pm',{taskId:id,targetRole:'pricing',message:'go'})),{code:'APPROVAL_REQUIRED'});
  assert.throws(()=>ownerChoice(db,vote.id,'yes'),{code:'INVALID_INPUT'});
  assert.throws(()=>db.prepare("UPDATE tasks SET status='IN_PROGRESS' WHERE id=?").run(id),/approval/);
  ownerChoice(db,vote.id,APPROVE);
  assert.throws(()=>ownerChoice(db,vote.id,APPROVE),{code:'INVALID_STATE'});
  assert.ok((await claimTask(call('pricing',{taskId:id}))).claimed);
  const second=db.prepare('SELECT id FROM human_decisions WHERE source_key=?').get('task-gate:'+gated[1]);
  ownerChoice(db,second.id,DECLINE);
  await assert.rejects(claimTask(call('pricing',{taskId:gated[1]})),{code:'APPROVAL_REQUIRED'});
  await arbitrateTask(call('pm',{taskId:row.id,action:'cancel',reason:'changed plan'}));
  assert.equal(db.prepare("SELECT status FROM human_decisions WHERE source_key=?").get('task-gate:'+row.id).status,'DISMISSED');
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
