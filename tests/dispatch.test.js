import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { closeAllDbs, getProjectDbById, runImmediateTransaction } from '../src/core/db.js';
import { provisionGitTeamProject, updateMemberProfile } from '../src/core/provision.js';
import { createHumanDecision, resolveHumanDecision, listHumanDecisionsFromDb, listQueuedDeliveries } from '../src/core/engine.js';
import { handleJsonRpcMessage } from '../src/mcp/server.js';
import * as worker from '../src/plugin/worker.js';

async function fixture(t, merged = false, legacy = null) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-')));
  const repo = path.join(root, 'site'), cli = path.join(root, 'orca.cjs'), log = path.join(root, 'out');
  const prior = { ...process.env };
  const env = { TEAM_HUB_HOME: root + '/hub', ORCA_USER_DATA_PATH: root, ORCA_CLI_COMMAND: cli,
    EGO_BROWSER_COMMAND: cli, PATH: process.env.PATH };
  Object.assign(process.env, env);
  const orca = new DatabaseSync(path.join(root, 'agent-session-domain.db'));
  t.after(() => {
    legacy?.db.closeAllDbs();
    closeAllDbs();
    orca.close();
    for (const k of Object.keys(env)) {
      if (prior[k] === undefined) delete process.env[k];
      else process.env[k] = prior[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  execFileSync('git', ['init','-qb','main',repo]);
  execFileSync('git', ['-C',repo,'-c','user.name=Test','-c','user.email=test@example.invalid',
    'commit','--allow-empty','-qm','site']);
  const owner = merged ? 'pm' : 'lead', dev = merged ? 'builder' : 'general_dev';
  const provision = legacy?.provision || {provisionGitTeamProject,updateMemberProfile};
  const project = await provision.provisionGitTeamProject({ repoPath:repo, templateId:merged?'lite_tool':'core_team', env });
  const projectId = project.project_id;
  const wt = Object.fromEntries(project.members.map(m=>[m.role,m.worktree_path]));
  const targets = { pm:'PM', [dev]:'DEV', ...(!merged && { lead:'A' }), ...(merged && {qa_review:'QA'}) };
  orca.exec('CREATE TABLE agent_session_records(session_id,record_json,adopted_native_id); CREATE TABLE agent_session_tabs(session_id,tab_id); CREATE TABLE journal_chat_state(session_id,last_activity_at)');
  for (const [target,role] of [['A',owner],['B',owner],['PM','pm'],['DEV',dev],...(merged?[['QA','qa_review']]:[])]) {
    orca.prepare('INSERT INTO agent_session_records VALUES (?,?,?)').run(target,JSON.stringify({
      provider:'codex', location:{workspaceId:'local::'+wt[role]},
    }),'native-'+target);
    orca.prepare('INSERT INTO agent_session_tabs VALUES (?,?)').run(target, 'tab-'+target);
  }
  for (const [role,id] of Object.entries(targets)) {
    await provision.updateMemberProfile({projectId, role, orcaChatSessionId:id, env});
  }
  let db = (await (legacy?.db.getProjectDbById || getProjectDbById)(projectId, { env })).db;
  async function upgrade(){
    legacy.db.closeAllDbs();
    legacy=null;
    db=(await getProjectDbById(projectId,{env})).db;
  }
  fs.writeFileSync(cli,`#!/usr/bin/env node
const fs = require('fs'), args = process.argv.slice(2);
const file = __dirname + '/out';
const arg = k => args[args.indexOf(k)+1];
const log = row => fs.appendFileSync(file,JSON.stringify(row)+'\\n');
if(args[0]==='agent' && args[1]==='installed') {
  process.stdout.write(JSON.stringify({ok:true,result:{agents:['codex']}}));
} else if(args[0]==='worktree' || args[0]==='project'){
  const data=JSON.parse(fs.readFileSync(__dirname+'/registration'));
  process.stdout.write(JSON.stringify({ok:true,result:data[args[0]+' '+args[1]]}));
} else if(args[0]==='agent' && args[1]==='list') {
  const agents=JSON.parse(fs.readFileSync(__dirname+'/live'));
  process.stdout.write(JSON.stringify({ok:true,result:{agents}}));
} else if(args[0]==='orchestration' && args[1]==='send'){
  const mode=fs.readFileSync(__dirname+'/mode','utf8');
  log({to:arg('--to').split(':').at(-1),subject:arg('--subject'),body:arg('--body'),receipt:mode==='ok'});
  process.stdout.write(mode==='unknown'?'{}':JSON.stringify(mode==='ok'?{ok:true,result:{id:'stored'}}:{ok:false,error:{code:'rejected'}}));
} else {log({to:'unexpected'});process.exitCode=2;}
`,{mode:0o700});
  fs.writeFileSync(log,'');
  // A real registration is required when the panel exposes workspaces.
  // Change the round on the final host read, after a complete initial check.
  async function registeredOwner(onLastRead) {
    const projectId='project', repoId='local', hostId='local';
    const setup={id:repoId,repoId,projectId,hostId,path:repo,kind:'git',setupState:'ready'};
    const row=dir=>({id:repoId+'::'+dir,path:dir,repoId,projectId,hostId,
      projectHostSetupId:setup.id,isMainWorktree:dir===repo});
    const tree=row(wt[owner]);
    fs.writeFileSync(root+'/registration',JSON.stringify({
      'project setups':{setups:[setup]}, 'project list':{projects:[{id:projectId,kind:'git',sourceRepoIds:[repoId]}]},
      'worktree list':{worktrees:[row(repo),tree]},
    }));
    const addr=targets[owner];
    await updateMemberProfile({projectId:project.project_id,role:owner,orcaWorkspaceId:tree.id,env});
    live(addr,'working',{workingMode:'monitoring',mainAgentState:'done'});
    let calls=0;
    host.host.has=k=>['workspace.list','project.list','agents.list'].includes(k);
    host.host.call=async k=>{
      if(k==='workspace.list') return {workspaces:[{id:tree.id,path:tree.path,projectId,hostId,kind:'worktree'}]};
      if(k==='project.list') return {projects:[{id:projectId,kind:'git',path:repo,hostId}]};
      assert.equal(k,'agents.list');
      if(++calls===2) await onLastRead();
      return {agents:[{sessionId:'native-'+addr,state:'working',stateStartedAt:Date.now()}]};
    };
    return ()=>calls;
  }
  const mode = s=>fs.writeFileSync(root+'/mode',s);
  const live = (id,state,extra={})=>fs.writeFileSync(root+'/live',JSON.stringify(id?[{kind:'chat',hostId:'local',
    orcaSessionId:id,agent:'codex',state,worktreeId:'local::'+wt[owner],updatedAt:Date.now(),...extra}]:[]));
  mode('ok'); live();
  const host = {host:{has:()=>false},panels:{post(){}},log(s){ if(/failed|error/i.test(s)) throw Error(s); }};
  const tick = () => (legacy?.worker || worker).maybeAutoWakeOnNewEvents(host,{autoWakeOnHandoff:true});
  const sent = to=>fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(row=>!to||row.to===to);
  const queued = role=>listQueuedDeliveries(db,role);
  let calls = 0;
  async function rpc(role,name,args={}) {
    const r=await (legacy?.mcp.handleJsonRpcMessage || handleJsonRpcMessage)({jsonrpc:'2.0',id:++calls,method:'tools/call',params:{
      name,arguments:{worktree_path:wt[role],...args},
    }},env);
    const data=JSON.parse(r.result.content[0].text);
    if(data.error)throw Object.assign(Error(data.error.message),{code:data.error.code});
    return data;
  }
  await tick();
  const {epic} = await rpc(owner,'epic_manage',{action:'create',title:'Update notice',goal:'Fix a typo',
    arch_spec:'One reversible correction',...(!merged && { source_session_id:'A' })});
  const epicId=epic.id;
  await tick();
  fs.writeFileSync(log,'');
  const create=async(extra={})=>(await rpc('pm','task_create',{epic_id:epicId,assignee_role:dev,
    title:'Correct notice',description:'One typo',decision_scope:'routine',delivery_kind:'artifact',
    file_scope:['notice.txt'],acceptance_criteria:'fixed text',...extra})).task;
  const notify=async(message,extra={},from=merged?dev:'pm')=>(await rpc(from,'notify_role',{
    target_role:'lead',epic_id:epicId,message,...extra})).notification;
  const submit=async(task_id,summary='notice ready')=>{
    const {lease_token}=await rpc(dev,'task_claim',{task_id});
    await rpc(dev,'task_submit',{task_id,lease_token,summary,artifact_refs:['notice.txt']});
  };
  const review=(task_id,verdict='approve')=>rpc('pm','task_review',{task_id,mode:'pm_gate',verdict,review_notes:'read source'});
  const merge=task_id=>rpc('pm','task_merge',{task_id,merge_notes:'checked typo'});
  return {get db(){return db;},registeredOwner,upgrade,dev,owner,targets,wt,merged,tick,host,projectId,sent,queued,mode,live,create,notify,rpc,
    submit,review,merge,epicId,callCount:()=>calls};
}

for(const merged of [false,true]) test((merged?'merged':'lead')+' ordinary end to end',async t=>{
  const f=await fixture(t,merged);
  const {tick,sent,dev,notify}=f, addr=f.targets[f.owner];
  const start=performance.now();
  const {id:task_id}=await f.create();
  await tick();
  await notify('请认领原单并执行',{target_role:dev,task_id},'pm');
  await tick();
  const assigned=performance.now();
  await notify('例行进度：已派工，正在处理，无需回复',{task_id});
  await tick();
  const progress=sent(addr).length;
  await f.submit(task_id);
  await tick();
  const atReview=sent('PM').length;
  await f.review(task_id);
  const reviewed=performance.now();
  await f.merge(task_id);
  await tick();
  await notify('全部合入，请最终验收',{task_id});
  await tick();
  const end=performance.now();
  await tick();
  const delivered=sent();
  const final=sent(addr).length-(merged?atReview:progress);
  const observed={dispatch:sent('DEV').length,progress,review:atReview-(merged?progress:0),final,
    sends:delivered.length,receipts:delivered.filter(r=>r.receipt).length,calls:f.callCount(),
    segments:[assigned-start,reviewed-assigned,end-reviewed].map(Math.round)};
  t.diagnostic(JSON.stringify(observed));
  assert.deepEqual([observed.dispatch,progress,observed.review,final,observed.sends,observed.receipts],[1,0,1,1,3,3]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM tasks').get().n,1);
  assert.equal(f.db.prepare("SELECT count(*) n FROM events WHERE event_type='ROLE_NOTIFY_REQUESTED'").get().n,3);
  assert.equal(f.queued().length,0);
});

// One run for each governance mode. Calls use the public MCP contract, with
// explicit purposes as well as old clients' untyped notification messages.
for (const merged of [false,true]) {
  const name=merged?'merged':'lead';
  test(name+' durable dispatch survives polling and recovery, rework starts one new round',async t=>{
    const f=await fixture(t,merged);
    const {rpc,db,create,dev,tick,sent,notify}=f;
    const {id:task_id}=await create({work_key:'copy'});
    const repeat=await create({work_key:'copy'});
    assert.ok(repeat.reused);
    assert.equal(repeat.id,task_id);
    await assert.rejects(create({work_key:'copy',description:'new scope'}),{code:'INVALID_INPUT'});
    await notify('请认领原单并执行',{target_role:dev,task_id,purpose:'dispatch'},'pm');
    await tick();
    const resume=()=>worker.reconcilePendingBacklog(f.host,{projectId:f.projectId,force:true});
    await resume();
    assert.equal(sent('DEV').length,1);
    const comment=()=>rpc('pm','task_arbitrate',{task_id,action:'comment',comment_body:'verification update'});
    await comment();
    await resume();
    assert.equal(sent('DEV').length,1);
    await f.submit(task_id);
    await tick();
    await comment();
    await resume();
    assert.equal(sent('PM').length,1);
    await f.review(task_id,'reject');
    await tick();
    await resume();
    assert.equal(sent('DEV').length,2);
    await f.submit(task_id,'fixed version');
    await tick();
    assert.equal(sent('PM').length,2);
    await f.review(task_id);
    await f.merge(task_id);
    await notify('完整回执，待最终验收',{task_id,purpose:'final'});
    await tick();
    await resume();
    await notify('再次转述待终审',{purpose:'final',task_id});
    await tick();
    const recipient=f.targets[f.owner];
    assert.equal(sent(recipient).length,merged?3:1);
    await notify('新的验收附件',{purpose:'result',task_id});
    await tick();
    assert.equal(sent(recipient).length,merged?4:2);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n,1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM task_comments').get().n,2);
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE event_type='TASK_SUBMITTED'").get().n,2);
  });
  test(name+' blockers and decisions are addressed, repeatable after resolution, with independent help retained',async t=>{
    const f=await fixture(t,merged);
    const {notify,tick,queued,owner,targets,sent,live}=f;
    const {id:task_id}=await f.create();
    await tick();
    const addr=targets[owner];
    for (const state of ['working','waiting','blocked']) {
      live(addr,state);
      await notify('需要处理',{task_id,purpose:'blocker',reason_key:'input'});
      await tick();
      assert.equal(sent(addr).length,0);
      assert.ok(queued(owner).length===1&&queued(owner)[0].attempts===0);
    }
    live();
    await tick();
    assert.equal(sent(addr).length,1);
    await notify('仍需处理',{purpose:'blocker',task_id,reason_key:'input'});
    await tick();
    assert.equal(sent(addr).length,1);
    await notify('输入已补齐',{purpose:'resolved',task_id,reason_key:'input'});
    await notify('需要处理',{purpose:'blocker',task_id,reason_key:'input'});
    await tick();
    assert.equal(sent(addr).length,2);
    for(let n=0;n<2;n++){
      await notify('授权需确认',{purpose:'decision',task_id,reason_key:'approve'});
      await tick();
    }
    assert.equal(sent(addr).length,3);
    await notify('进度更新：主流程卡住，请决定是否继续',{task_id});
    await tick();
    assert.equal(sent(addr).length,4);
    await notify('例行进度：已交付，等待核收',{purpose:'progress',task_id});
    await tick();
    assert.equal(sent(addr).length,4);
    if(!merged){
      const second=await notify('独立要求',{source_session_id:'B',target_role:'pm'},'lead');
      await notify('同名事项由另一个窗口发起',{purpose:'decision',task_id,reason_key:'approve',
        reply_to_event_id:second.event_id});
      await tick();
      assert.equal(sent('B').length,1);
    }
  });
}

test('legacy progress is audited but not replayed, errors retry and uncertain receipts stay held',async t=>{
  const f=await fixture(t);
  const {db,epicId,tick,notify,sent,queued}=f;
  const {id:task_id}=await f.create();
  await tick();
  // Simulate rows already present when the upgraded worker first sees the project.
  runImmediateTransaction(db,tx=>{
    const time=new Date().toISOString();
    const id=tx.prepare("INSERT INTO events (actor_role,actor_source,event_type,task_id,epic_id,payload_json,created_at) VALUES ('pm','mcp','ROLE_NOTIFY_REQUESTED',?,?,?,?)")
      .run(task_id,epicId,JSON.stringify({from_role:'pm',target_role:'lead',message:'进度同步：正在验证',queued:true}),time).lastInsertRowid;
    tx.prepare("INSERT INTO pending_deliveries (target_role,target_session_id,dedup_key,trigger_event_id,subject,body,created_at,updated_at) VALUES ('lead','A',?,?,'legacy','old',?,?)")
      .run('notify:'+id,id,time,time);
  });
  await tick();
  assert.equal(queued('lead').length,0);
  assert.equal(sent('A').length,0);
  assert.equal(db.prepare("SELECT count(*) n FROM pending_deliveries WHERE status='CANCELLED' AND subject='legacy'").get().n,1);
  f.mode('reject');
  await notify('需要协助',{task_id,purpose:'blocker',reason_key:'ticket'});
  await tick();
  assert.equal(queued('lead')[0].attempts,1);
  f.mode('ok');
  await tick();
  assert.deepEqual(sent('A').map(r=>r.receipt),[false,true]);
  f.mode('unknown');
  await notify('需要另一次协助',{task_id,purpose:'blocker',reason_key:'second'});
  await tick();
  f.mode('ok');
  await notify('仍在等待',{task_id,purpose:'blocker',reason_key:'second'});
  await tick();
  assert.equal(sent('A').length,3);
  assert.equal(queued('lead')[0].last_error,'receipt_unknown');
});

test('a native decision reference never duplicates approval, unrelated and waiting questions remain',async t=>{
  const f=await fixture(t);
  const {db,epicId,create,tick,sent}=f;
  const gated=await create({decision_scope:'release'});
  await tick();
  assert.equal(sent('DEV').length,0);
  const card=listHumanDecisionsFromDb(db)[0];
  const ask=(question,opts={})=>runImmediateTransaction(db,tx=>createHumanDecision(tx,{
    epicId,role:'lead',sessionId:'A',source:'auto_chat_detect',question,context:question,...opts,
  }));
  const reminder='请确认原生审批卡 '+card.id;
  assert.equal(ask(reminder).covered,true);
  assert.equal(listHumanDecisionsFromDb(db).length,1);
  runImmediateTransaction(db,tx=>resolveHumanDecision(tx,{decisionId:card.id,chosenOption:card.options[0]}));
  assert.equal(ask(reminder).covered,true);
  assert.equal(listHumanDecisionsFromDb(db).length,0);
  assert.equal(ask(reminder+'。另请确认预算？').created,true);
  assert.equal(ask(reminder,{state:'waiting'}).created,true);
  assert.equal(ask('请确认原生审批卡 HDEC-9999').created,true);
  await tick();
  assert.equal(sent('DEV').length,1);
  assert.equal(db.prepare("SELECT approval_state FROM tasks WHERE id=?").get(gated.id).approval_state,'approved');
});

test('same result reuse is bounded and never absorbs a different assignment, scope, or approval', async t=>{
  const f=await fixture(t);
  const first=await f.create();
  const retry=await f.create();
  assert.equal(first.id,retry.id);
  assert.ok(retry.reused);
  const next=await f.create({file_scope:['different.txt']});
  assert.notEqual(next.id,first.id);
  // Non-panel scopes are reusable on identical retry but never absorb another scope.
  const localScoped=await f.create({decision_scope:'permissions'});
  assert.notEqual(localScoped.id,first.id);
  assert.equal(localScoped.approval_state,'not_required');
  const localRetry=await f.create({decision_scope:'permissions'});
  assert.equal(localRetry.id,localScoped.id);
  assert.ok(localRetry.reused);
  const protectedTask=await f.create({decision_scope:'release'});
  assert.notEqual(protectedTask.id,first.id);
  assert.equal(protectedTask.approval_state,'pending');
  await assert.rejects(f.notify('请认领',{task_id:protectedTask.id,target_role:f.dev,purpose:'dispatch'}),{code:'APPROVAL_REQUIRED'});
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM tasks").get().n,4);
});

test('a replay never dispatches unrelated pending work; a newly unblocked task is delivered', async t=>{
  const f=await fixture(t);
  const old=await f.create({title:'A'});
  const prerequisite=await f.create({title:'B'});
  const child=await f.create({title:'C',depends_on:[prerequisite.id]});
  await f.tick();
  assert.equal(f.sent('DEV').length,1);
  await f.submit(prerequisite.id);
  await f.review(prerequisite.id);
  await f.merge(prerequisite.id);
  await f.tick();
  assert.equal(f.sent('DEV').length,2);
  assert.ok(f.sent('DEV')[1].body.includes(child.id));
  assert.ok(!f.sent('DEV')[1].body.includes(old.id));
});

test('previous managed instructions upgrade and roll back without touching custom guidance',async t=>{
  const f=await fixture(t);
  const {workspaceGuidance}=await import('../src/core/workspace-guidance.js');
  const {governanceGuide}=await import('../src/core/playbooks.js');
  const {readRegistry}=await import('../src/core/db.js');
  const project=readRegistry().projects[f.projectId],backup=path.join(process.env.TEAM_HUB_HOME,'history');
  const file=path.join(f.wt.lead,'AGENTS.md'),pm=path.join(f.wt.pm,'AGENTS.md');
  const fresh=fs.readFileSync(file,'utf8');
  assert.match(fresh,/一张原单一次派工/);
  const prior='custom\n'+fresh.replace(governanceGuide('lead'),governanceGuide('lead',false,{previous:true}));
  assert.notEqual(fresh,prior);
  fs.writeFileSync(file,prior);
  const edited=fs.readFileSync(pm,'utf8').replace('总控负责拆单','自定义分工');
  fs.writeFileSync(pm,edited);
  const run=action=>workspaceGuidance(f.db,project,{action,backup});
  assert.ok(run('preview').some(item=>item.status==='update'));
  assert.ok(run('apply').some(item=>item.status==='updated'));
  assert.equal(fs.readFileSync(file,'utf8'),'custom\n'+fresh);
  assert.ok(!run('apply').some(item=>item.status==='updated'));
  assert.ok(run('rollback').some(item=>item.status==='restored'));
  assert.equal(fs.readFileSync(file,'utf8'),prior);
  assert.equal(fs.readFileSync(pm,'utf8'),edited);
});

test('legacy EPIC-011 managed instructions migrate to the narrowed policy and roll back safely',async t=>{
  const f=await fixture(t);
  const {workspaceGuidance}=await import('../src/core/workspace-guidance.js');
  const {governanceGuide,legacyGovernanceGuide}=await import('../src/core/playbooks.js');
  const {readRegistry}=await import('../src/core/db.js');
  const project=readRegistry().projects[f.projectId],backup=path.join(process.env.TEAM_HUB_HOME,'legacy-history');
  const file=path.join(f.wt.lead,'AGENTS.md'),pm=path.join(f.wt.pm,'AGENTS.md');
  const fresh=fs.readFileSync(file,'utf8');
  const prior='custom\n'+fresh.replace(governanceGuide('lead'),legacyGovernanceGuide('lead'));
  assert.notEqual(fresh,prior);
  assert.match(prior,/资金、模型、权限、全局规则和发布等门禁照常/);
  fs.writeFileSync(file,prior);
  const pmFresh=fs.readFileSync(pm,'utf8');
  const pmPrior=pmFresh.replace(governanceGuide('pm'),legacyGovernanceGuide('pm'));
  assert.notEqual(pmFresh,pmPrior);
  fs.writeFileSync(pm,pmPrior);
  const run=action=>workspaceGuidance(f.db,project,{action,backup});
  assert.equal(run('preview').filter(item=>item.status==='update').length,2);
  assert.equal(run('apply').filter(item=>item.status==='updated').length,2);
  assert.equal(fs.readFileSync(file,'utf8'),'custom\n'+fresh);
  assert.equal(fs.readFileSync(pm,'utf8'),pmFresh);
  assert.ok(run('apply').every(item=>item.status==='current'));
  assert.equal(run('rollback').filter(item=>item.status==='restored').length,2);
  assert.equal(fs.readFileSync(file,'utf8'),prior);
  assert.equal(fs.readFileSync(pm,'utf8'),pmPrior);
});

test('one human alert for the original gate, not its restatement, while a new question remains actionable',async t=>{
  const f=await fixture(t);
  const {db,create,host,tick,live}=f;
  const alerts=[];
  host.host.has=k=>k==='notifications.show';
  host.host.call=async(k,data)=>{ if(k==='notifications.show') alerts.push(data); };
  await create({decision_scope:'release'});
  await tick();
  const card=listHumanDecisionsFromDb(db)[0];
  assert.equal(alerts.filter(a=>a.title.includes('拍板')).length,1);
  const scan=async(text,state='done')=>{
    live('A',state,{ lastAssistantMessage:text });
    await worker.monitorGovernanceDriftAndContext(host);
    await tick();
  };
  await scan('请确认原生审批卡 '+card.id);
  runImmediateTransaction(db,tx=>resolveHumanDecision(tx,{decisionId:card.id,chosenOption:card.options[0]}));
  await scan('请确认原生审批卡 '+card.id);
  assert.equal(listHumanDecisionsFromDb(db,{status:null}).length,1);
  assert.equal(alerts.filter(a=>a.title.includes('拍板')).length,1);
  await scan('已处理 '+card.id+'。另请确认预算？');
  assert.equal(listHumanDecisionsFromDb(db).length,1);
  assert.equal(alerts.filter(a=>a.title.includes('拍板')).length,2);
  await scan('已处理 '+card.id+'。另请确认预算？');
  assert.equal(alerts.filter(a=>a.title.includes('拍板')).length,2);
  await scan('请确认原生审批卡 '+card.id,'waiting');
  assert.equal(listHumanDecisionsFromDb(db).length,2);
});

test('explicit decisions use the issuing chat and never inherit another question or approval',async t=>{
  const f=await fixture(t);
  const ask=async(id,title)=> (await f.rpc('lead','decision_record',{action:'ask_human',
    source_session_id:id,epic_id:f.epicId,title,options:['yes','no']})).human_decision;
  const first=await ask('A','Proceed?');
  assert.equal((await ask('A','Proceed?')).id,first.id);
  assert.notEqual((await ask('B','Proceed?')).id,first.id);
  assert.notEqual((await ask('A','Change the scope?')).id,first.id);
  assert.equal(listHumanDecisionsFromDb(f.db).length,3);
});

test('cold worker and panel reconciliation respect delivered dispatch and final, including same version comments',async t=>{
  const f=await fixture(t);
  const {projectId,sent,tick}=f;
  const {id}=await f.create();
  await tick();
  const handlers=new Map();
  const plugin={
    host:{has:k=>k==='settings.get',call:async()=>({settings:{autoStartWebBoard:false,autoWakeOnHandoff:true}})},
    events:{on(){}},commands:{register(){}},panels:{post(){},handle(k,fn){handlers.set(k,fn);}},log(){},
  };
  const cold=await import('../src/plugin/worker.js?cold-dispatch');
  await cold.default(plugin);
  try {
    const reconcile=()=>handlers.get('team-hub.reconcileBacklog')({projectId,force:true});
    const fromPanel=(method,extra)=>handlers.get('team-hub.'+method)({projectId,role:'lead',taskId:id,...extra});
    const status=await fromPanel('wakeRole',{message:'进度同步：正在验证'});
    assert.equal(status.via,'recorded');
    assert.equal(sent('A').length,0);
    await reconcile();
    await reconcile();
    assert.equal(sent('DEV').length,1);
    await f.submit(id);
    await tick();
    await f.review(id);
    await f.merge(id);
    await reconcile();
    await tick();
    await reconcile();
    assert.equal(sent('A').length,1);
    const receipt=f.db.prepare(`SELECT e.event_type,d.dedup_key FROM pending_deliveries d
      LEFT JOIN events e ON e.id=d.trigger_event_id WHERE d.target_role='lead' AND d.status='DELIVERED'`).get();
    assert.equal(receipt.event_type,'EPIC_READY_FOR_LEAD');
    assert.equal(receipt.dedup_key,'epic:'+f.epicId+':ready_for_lead');
    const closed=await fromPanel('rewakeRole',{purpose:'final',note:'原件验收'});
    assert.equal(closed.via,'coalesced');
    assert.equal(sent('A').length,1);
    assert.equal(sent('DEV').length,1);
  } finally { await cold.deactivate(); }
});

test('an independent reviewer receives work even when a routine progress message is recorded',async t=>{
  const f=await fixture(t,true);
  const {id:task_id}=await f.create();
  await f.tick();
  await f.submit(task_id);
  await f.tick();
  await f.notify('请独立复核当前交付',{task_id,target_role:'pm',purpose:'review'},f.dev);
  await f.notify('进度：等待跨审',{task_id,purpose:'progress'});
  await f.tick();
  assert.equal(f.sent('A').length,0);
  assert.equal(f.sent('PM').length,1);
  await assert.rejects(f.rpc(f.dev,'task_review',{task_id,mode:'cross_review',verdict:'LGTM',review_notes:'self'}),{code:'SELF_REVIEW_FORBIDDEN'});
  await f.notify('请独立复核当前稿件',{task_id,target_role:'qa_review',purpose:'review'},'pm');
  assert.equal(f.queued('qa_review').length,1);
  await f.tick();
  assert.deepEqual(f.sent('QA').map(r=>r.receipt),[true]);
  await f.rpc('qa_review','task_review',{task_id,mode:'cross_review',verdict:'LGTM',review_notes:'source checked'});
  await f.review(task_id);
  assert.equal(f.db.prepare('SELECT cross_review_verdict FROM tasks WHERE id=?').get(task_id).cross_review_verdict,'LGTM');
});

const reference = '**请在 Team‑Hub「等你拍板」中对 HDEC‑037 选择「同意这项工作」。** 你已确认方案。由于这次要改所有现有和新团队的规则，Team‑Hub 还要求业主在原生面板批准 TASK‑014，我不能代点。建队已由执行岗认领，独立继续。';

test('native card with nonbreaking hyphens and explanatory clauses does not create another decision',async t=>{
  const f=await fixture(t);
  const task=await f.create({decision_scope:'release'});
  const vote=listHumanDecisionsFromDb(f.db)[0];
  const text=reference.replace('HDEC‑037',vote.id.replace('-','‑')).replace('TASK‑014',task.id.replace('-','‑'));
  const detect=(context,extra={})=>runImmediateTransaction(f.db,tx=>createHumanDecision(tx,{
    source:'auto_chat_detect',epicId:f.epicId,role:'lead',sessionId:'A',context,question:context,...extra,
  }));
  assert.equal(detect(text).covered,true);
  runImmediateTransaction(f.db,tx=>resolveHumanDecision(tx,{decisionId:vote.id,chosenOption:vote.options[0]}));
  assert.equal(detect(text).covered,true);
  assert.equal(detect(text.replaceAll('‑','-')).covered,true);
  assert.equal(listHumanDecisionsFromDb(f.db,{status:null}).length,1);
  for(const more of ['另请确认发布窗口。','是否允许额外预算？','请决定是否上线。','还需要你确认新的权限。']) {
    assert.equal(detect(text+more).created,true);
  }
  assert.equal(detect(text,{state:'waiting'}).created,true);
});

const legacyMessages=[
  ['进度：磁盘空间不足，任务已暂停，等业主腾出空间。',1],
  ['进度：主仓不可写，急需处理。',1],
  ['EPIC-008 / TASK-013，已派工。执行岗已认领，正在处理。',0],
  ['进度：上次已批准，正在执行。',0],
  ['已提交完成，等待总控审核。',0],
];
for (const merged of [false,true]) test((merged?'merged':'lead')+' legacy reports distinguish a concrete stop from routine status',async t=>{
  const f=await fixture(t,merged);
  const {id:task_id}=await f.create();
  await f.tick();
  await f.rpc(f.dev,'task_claim',{task_id});
  const addr=f.targets[f.owner];
  const counts=[];
  for(const [message] of legacyMessages) {
    const before=f.sent(addr).length;
    await f.notify(message,{task_id});
    await f.tick();
    counts.push(f.sent(addr).length-before);
  }
  t.diagnostic('legacy sends '+counts.join(','));
  assert.deepEqual(counts,legacyMessages.map(([,count])=>count));
  assert.equal(f.sent(addr).filter(e=>e.receipt).length,2);
  assert.equal(f.queued(f.owner).length,0);
});

test('two issuing chats can independently raise and resolve the same issue at PM',async t=>{
  const f=await fixture(t);
  const issue=async(source_session_id,purpose='decision')=>{
    await f.notify('请确认时间',{target_role:'pm',source_session_id,purpose,reason_key:'time'},'lead');
    await f.tick();
  };
  await issue('A');
  await issue('B');
  await issue('A');
  assert.equal(f.sent('PM').length,2);
  await issue('A','resolved');
  await issue('B');
  assert.equal(f.sent('PM').length,2);
  await issue('A');
  assert.equal(f.sent('PM').length,3);
});

test('merged PM receives one direct final and no self-dispatch on startup',async t=>{
  const f=await fixture(t,true);
  const resume=()=>worker.reconcilePendingBacklog(f.host,{projectId:f.projectId,force:true});
  await resume();
  assert.equal(f.sent('PM').length,0);
  const {id:task_id}=await f.create();
  await f.tick();
  await f.submit(task_id);
  await f.tick();
  await f.review(task_id);
  await f.merge(task_id);
  await resume();
  await f.tick();
  await f.notify('全部合入，请最终验收',{task_id,target_role:'pm'});
  await f.tick();
  assert.equal(f.sent('PM').length,2);
});

test('pending human action is visible when automatic dispatch is disabled',async t=>{
  const f=await fixture(t);
  const alerts=[];
  f.host.host.has=k=>k==='notifications.show';
  f.host.host.call=async(k,data)=>{if(k==='notifications.show') alerts.push(data);};
  await f.create({decision_scope:'release'});
  await worker.maybeAutoWakeOnNewEvents(f.host,{autoWakeOnHandoff:false});
  assert.equal(alerts.filter(a=>a.title.includes('拍板')).length,1);
  assert.equal(f.sent('DEV').length,0);
});

test('queued notifications without a trigger still use their original event; new action survives a progress prefix',async t=>{
  const f=await fixture(t);
  const {id:task_id}=await f.create();
  await f.tick();
  const {db}=f;
  runImmediateTransaction(db,tx=>{
    const now=new Date().toISOString();
    const id=tx.prepare("INSERT INTO events (actor_role,actor_source,event_type,task_id,epic_id,payload_json,created_at) VALUES ('pm','mcp','ROLE_NOTIFY_REQUESTED',?,?,?,?)")
      .run(task_id,f.epicId,JSON.stringify({from_role:'pm',target_role:'lead',message:'已派工，正在处理。',queued:true}),now).lastInsertRowid;
    tx.prepare("INSERT INTO pending_deliveries (target_role,target_session_id,dedup_key,subject,body,created_at,updated_at) VALUES ('lead','A',?,'old','old progress',?,?)")
      .run('notify:'+id,now,now);
  });
  await f.tick();
  assert.equal(f.sent('A').length,0);
  await f.notify('进度：已完成核对，登录过期，等你扫码。',{task_id});
  await f.tick();
  assert.equal(f.sent('A').length,1);
});

test('new acceptance round supersedes a busy old one and later new results still arrive',async t=>{
  const f=await fixture(t);
  const complete=async id=>{
    await f.submit(id);
    await f.review(id);
    await f.merge(id);
    await f.tick();
  };
  const one=await f.create();
  f.live('A','working');
  await complete(one.id);
  assert.equal(f.queued('lead').length,1);
  const two=await f.create({title:'Second version'});
  f.live();
  await f.tick();
  assert.equal(f.sent('A').length,0);
  await complete(two.id);
  await f.notify('已合并，请负责人验收。',{task_id:two.id});
  await f.tick();
  assert.equal(f.sent('A').length,1);
  await f.notify('附第二版对照',{task_id:two.id,purpose:'result'});
  await f.tick();
  assert.equal(f.sent('A').length,2);
});

test('another active Epic cannot hide the referenced native card or an independent question',async t=>{
  const f=await fixture(t);
  await f.create({decision_scope:'release'});
  const card=listHumanDecisionsFromDb(f.db)[0];
  await f.rpc('lead','epic_manage',{action:'create',title:'Another item',goal:'Separate change',
    arch_spec:'Independent of original',source_session_id:'A'});
  const reminder='请确认原生审批卡 '+card.id;
  f.live('A','done',{lastAssistantMessage:reminder});
  await worker.monitorGovernanceDriftAndContext(f.host);
  assert.equal(listHumanDecisionsFromDb(f.db).length,1);
  const ask=(context,question)=>runImmediateTransaction(f.db,tx=>createHumanDecision(tx,{
    epicId:f.epicId,role:'lead',sessionId:'A',source:'auto_chat_detect',question,context,
  }));
  assert.equal(ask(reminder,'请确认新的上线窗口？').created,true);
  assert.equal(ask('周五上线，确认吗？','确认吗？').created,true);
  assert.equal(ask('下周上线，确认吗？','确认吗？').created,true);
});

async function legacyModules(t,revision) {
  // Only run against an explicitly selected, trusted commit of the same repository.
  assert.match(revision,/^[a-f0-9]{8,40}$/);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-base-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const archive=execFileSync('git',['archive',revision,'src','skills','package.json','orca-plugin.json'],
    {cwd:new URL('../',import.meta.url),maxBuffer:16*1024*1024});
  execFileSync('tar',['-xf','-','-C',root],{input:archive});
  const load=file=>import(pathToFileURL(path.join(root,'src',file)));
  return {provision:await load('core/provision.js'),db:await load('core/db.js'),
    worker:await load('plugin/worker.js'),mcp:await load('mcp/server.js')};
}

const base=process.env.TEAM_HUB_TEST_BASE;
if(base) for(const merged of [false,true]) test((merged?'merged':'lead')+' existing team from '+base,async t=>{
  const old=await legacyModules(t,base);
  const f=await fixture(t,merged,old);
  const {id:task_id}=await f.create();
  await f.tick();
  assert.equal(f.sent('DEV').length,1);
  const owner=f.targets[f.owner];
  f.live(owner,'working');
  await f.notify('进度同步：正在测试',{task_id});
  await f.notify('进度：磁盘空间不足，任务已暂停，等业主腾出空间。',{task_id});
  await f.tick();
  assert.equal(f.queued(f.owner).length,2);
  assert.equal(f.sent(owner).length,0);
  const roles=merged?['pm']:['lead','pm'];
  const guides=()=>roles.map(role=>fs.readFileSync(path.join(f.wt[role],'AGENTS.md'),'utf8'));
  const previous=guides();
  assert.ok(previous.every(text=>!text.includes('一张原单一次派工')));
  await f.upgrade();
  const {workspaceGuidance}=await import('../src/core/workspace-guidance.js');
  const {readRegistry}=await import('../src/core/db.js');
  const project=readRegistry().projects[f.projectId];
  const run=action=>workspaceGuidance(f.db,project,{action,backup:path.join(process.env.TEAM_HUB_HOME,'history')});
  assert.equal(run('preview').filter(r=>r.status==='update').length,roles.length);
  assert.equal(run('apply').filter(r=>r.status==='updated').length,roles.length);
  assert.ok(guides().every(text=>text.includes('一张原单一次派工')));
  assert.ok(!run('apply').some(r=>r.status==='updated'));
  const resume=()=>worker.reconcilePendingBacklog(f.host,{projectId:f.projectId,force:true});
  await f.tick();
  await resume();
  assert.equal(f.queued(f.owner).length,1);
  f.live();
  await f.tick();
  await resume();
  assert.equal(f.sent('DEV').length,1);
  assert.equal(f.sent(owner).length,1);
  assert.match(f.sent(owner)[0].body,/磁盘空间不足/);
  assert.doesNotMatch(f.sent(owner)[0].body,/正在测试/);
  await f.submit(task_id);
  await f.tick();
  await f.review(task_id);
  await f.merge(task_id);
  await f.tick();
  await f.notify('全部合入，请最终验收',{task_id});
  await f.tick();
  await resume();
  assert.equal(f.sent(owner).length,merged?3:2);
  assert.deepEqual(f.sent().map(r=>r.receipt),[true,true,true,true]);
  assert.equal(f.queued().length,0);
  assert.equal(run('rollback').filter(r=>r.status==='restored').length,roles.length);
  assert.deepEqual(guides(),previous);
  t.diagnostic(JSON.stringify({existing:merged?'merged':'lead',roles:roles.length,
    dispatch:1,progress:0,blocker:1,review:1,final:1,receipts:f.sent().length,queued:f.queued().length}));
});

test('retrying a claimed task only returns the PM-visible view and preserves a new instruction',async t=>{
  const f=await fixture(t);
  const first=await f.create({work_key:'cta'});
  await f.tick();
  const claim=await f.rpc(f.dev,'task_claim',{task_id:first.id});
  const reused=await f.create({work_key:'cta'});
  assert.equal(reused.id,first.id);
  assert.equal(reused.status,'IN_PROGRESS');
  assert.equal(JSON.stringify(reused).includes(claim.lease_token),false);
  await f.notify('请认领原单并执行，先停止当前写入等我复核。',{target_role:f.dev,task_id:first.id},'pm');
  await f.tick();
  assert.equal(f.sent('DEV').length,2);
  assert.match(f.sent('DEV')[1].body,/停止当前写入/);
});

test('an approval before the first poll still yields one addressed dispatch row',async t=>{
  const f=await fixture(t);
  await f.create({decision_scope:'release'});
  const vote=listHumanDecisionsFromDb(f.db)[0];
  runImmediateTransaction(f.db,tx=>resolveHumanDecision(tx,{decisionId:vote.id,chosenOption:vote.options[0]}));
  await f.tick();
  assert.equal(f.sent('DEV').length,1);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM pending_deliveries WHERE target_role=? AND status='DELIVERED'").get(f.dev).n,1);
});

const faults = ['测试报错 500','验证不通过','已完成部署但线上崩溃','等待接口超时恢复',
  '复核发现严重回归','测试出现异常','已发现生产数据库离线'];
const statuses = ['正在测试','测试正常','已排除故障','验证通过','没有异常','回归测试通过','已排除故障，正在验证',
  '测试未发现错误','已恢复正常，测试无报错'];
function audit(f, notification) {
  return JSON.parse(f.db.prepare('SELECT payload_json FROM events WHERE id=?').get(notification.event_id).payload_json);
}
function checkDisposition(f, notification, expected) {
  const p=audit(f,notification);
  assert.equal(notification.disposition,expected);
  assert.equal(p.disposition,expected);
  assert.equal(p.queued,expected==='queued');
  assert.equal(p.coalesced,expected==='coalesced');
  assert.equal(p.delivery_mode,notification.delivery_mode);
}

for (const merged of [false,true]) test('recheck legacy fault and status clauses, merged='+merged,async t=>{
  const f=await fixture(t,merged);
  const {id:task_id}=await f.create();
  await f.tick();
  await f.rpc(f.dev,'task_claim',{task_id});
  const addr=f.targets[f.owner];
  const unknown=['已完成独立分析，附第二版结论','测试环境证书将于明天到期','预计要重新分配权限吗？',
    '已排除故障，但仍需协助恢复','等待人工扫码','权限不足，无法推进'];
  const calls=[];
  for(const item of [...faults,...statuses,...unknown]) {
    const before=f.sent(addr).length;
    const n=await f.notify('进度：'+item,{task_id});
    const queued=f.queued(f.owner).length;
    await f.tick();
    calls.push([n,queued,f.sent(addr).length-before]);
  }
  t.diagnostic('legacy faults/status/other '+calls.map(c=>c[2]).join(''));
  const expected=[...faults.map(()=>1),...statuses.map(()=>0),...unknown.map(()=>1)];
  assert.deepEqual(calls.map(c=>c[1]),expected);
  assert.deepEqual(calls.map(c=>c[2]),expected);
  assert.ok(f.sent(addr).every(r=>r.receipt));
  for(const [n,count] of calls)checkDisposition(f,n,count?'queued':'recorded');
  assert.ok(calls.slice(0,faults.length).every(([n])=>n.purpose==='blocker'));
});

async function finishTask(f,id) {
  await f.submit(id);
  await f.review(id);
  await f.merge(id);
}

for (const explicit of [false,true]) test('recheck delivered task in a live Epic, explicit='+explicit,async t=>{
  const f=await fixture(t);
  const {id:task_id}=await f.create({decision_scope:'release'});
  const other=await f.create({title:'unrelated'});
  const card=listHumanDecisionsFromDb(f.db)[0];
  runImmediateTransaction(f.db,tx=>resolveHumanDecision(tx,{decisionId:card.id,chosenOption:card.options[0]}));
  await finishTask(f,task_id);
  await f.tick();
  await f.rpc(f.dev,'task_claim',{task_id:other.id});
  const message=task_id+(explicit?' 高风险单已合入，请最终验收':' 已合入，请负责人验收');
  const n=await f.notify(message,{task_id,...(explicit&&{purpose:'final'})});
  const queued=f.queued('lead').length;
  await f.tick();
  t.diagnostic('task acceptance '+[audit(f,n).queued,n.disposition,queued,f.sent('A').length].join('/'));
  assert.equal(queued,1);
  assert.deepEqual(f.sent('A').map(r=>r.receipt),[true]);
  checkDisposition(f,n,'queued');
  const retry=await f.notify('同一交付请终验',{task_id,purpose:'final'});
  checkDisposition(f,retry,'coalesced');
  const premature=await f.notify('请最终验收',{purpose:'final'});
  checkDisposition(f,premature,'recorded');
  const update=await f.notify('独立新结果',{purpose:'result',task_id});
  checkDisposition(f,update,'queued');
  await f.tick();
  assert.equal(f.sent('A').length,2);
});

for (const next of ['architecture','routine','approved','rejected','unchanged']) {
  test('recheck manual acceptance before automatic delivery, '+next,async t=>{
    const f=await fixture(t);
    const {id}=await f.create();
    await finishTask(f,id);
    f.live('A','working');
    const notice=await f.notify('全部合入，请最终验收',{purpose:'final'});
    assert.equal(f.queued('lead').length,1);
    let premature;
    if (next==='architecture'||next==='routine') {
      const reopened=await f.create({title:'second',decision_scope:next});
      premature=reopened.id;
    } else if(next!=='unchanged') {
      await f.rpc('lead','epic_manage',{action:'finalize_review',epic_id:f.epicId,
        verdict:next==='approved'?'approve':'reject',note:'owner action'});
    }
    f.live();
    await f.tick();
    await worker.reconcilePendingBacklog(f.host,{projectId:f.projectId,force:true});
    t.diagnostic('stale acceptance '+next+' '+f.sent('A').length);
    assert.equal(f.sent('A').length,Number(next==='unchanged'));
    assert.equal(f.queued('lead').length,0);
    checkDisposition(f,notice,'queued');
    if(premature) checkDisposition(f,await f.notify('请最终验收',{task_id:premature,purpose:'final'}),'recorded');
  });
}

for(const [first,clear] of [['lead','pm'],['pm','lead'],['pm','pm'],['lead','lead']]){
  test('recheck acting owner issue '+first+' to '+clear,async t=>{
    const f=await fixture(t,true);
    const {id:task_id}=await f.create();
    await f.tick();
    const ping=async(target_role,purpose)=>{
      const n=await f.notify('网络不可达',{target_role,purpose,task_id,reason_key:'network'});
      await f.tick();
      return n;
    };
    const notices=[await ping(first,'blocker'),await ping(clear,'resolved'),await ping(first,'blocker')];
    t.diagnostic('issue recurrence '+first+'/'+clear+' '+f.sent('PM').length);
    assert.deepEqual(f.sent('PM').map(r=>r.receipt),[true,true]);
    const duplicate=await ping(clear,'blocker');
    assert.equal(f.sent('PM').length,2);
    for(const [i,d] of ['queued','recorded','queued'].entries())checkDisposition(f,notices[i],d);
    checkDisposition(f,duplicate,'coalesced');
    f.live('PM','working');
    await ping(clear,'resolved');
    await ping(first,'blocker');
    await ping(clear,'resolved');
    assert.equal(f.queued('pm').length,0);
    f.live();
    await ping(clear,'blocker');
    assert.equal(f.sent('PM').length,3);
  });
}

if(base) for(const state of ['sent','busy','unknown']) test('recheck legacy direct PM final after upgrade, '+state,async t=>{
  const f=await fixture(t,true,await legacyModules(t,base));
  const {id}=await f.create();
  await finishTask(f,id);
  await f.tick();
  const start=f.sent('PM').length;
  if(state==='busy') f.live('PM','working');
  if(state==='unknown') f.mode('unknown');
  const n=await f.notify('全部合入，请最终验收',{target_role:'pm'});
  assert.equal(audit(f,n).purpose,undefined);
  await f.tick();
  const before=f.queued('pm').length;
  await f.upgrade();
  f.mode('ok');
  const recover=()=>worker.reconcilePendingBacklog(f.host,{projectId:f.projectId,force:true});
  await recover();
  const after=f.queued('pm').length;
  f.live();
  await recover();
  await f.tick();
  await recover();
  const messages=f.sent('PM').slice(start);
  t.diagnostic('upgrade '+[state,before,after,messages.length,messages.filter(m=>m.receipt).length].join('/'));
  assert.equal(before,Number(state!=='sent'));
  assert.equal(after,before);
  assert.equal(messages.length,1);
  assert.equal(messages[0].receipt,state!=='unknown');
  assert.doesNotMatch(messages[0].body,/共 2 条待办通知/);
  if(state==='unknown') assert.equal(f.queued('pm')[0].last_error,'receipt_unknown');
  else assert.equal(f.queued('pm').length,0);
});

for(const merged of [false,true]) test('recheck intentional panel recovery with note, merged='+merged,async t=>{
  const f=await fixture(t,merged);
  const handlers=new Map();
  const plugin={host:{has:k=>k==='settings.get',call:async()=>({settings:{autoStartWebBoard:false,autoWakeOnHandoff:false}})},
    events:{on(){}},commands:{register(){}},panels:{post(){},handle(k,fn){handlers.set(k,fn);}},log(){}};
  const cold=await import('../src/plugin/worker.js?recovery-'+merged);
  await cold.default(plugin);
  try {
    const addr=f.targets[f.owner];
    const recover=(note,extra={})=>handlers.get('team-hub.rewakeRole')({
      projectId:f.projectId,role:f.owner,note,...extra});
    const counts=[];
    for (const note of ['进度：已切换模型','','请继续核实原单']) {
      const before=f.sent(addr).length;
      const r=await recover(note);
      counts.push([r.woken,f.sent(addr).length-before]);
    }
    t.diagnostic('panel '+counts.map(c=>c[1]).join('/'));
    assert.deepEqual(counts,[[true,1],[true,1],[true,1]]);
    assert.ok(f.sent(addr).every(r=>r.receipt));
    assert.equal((await recover('进度：正在测试',{epicId:f.epicId})).via,'recorded');
    assert.equal((await recover('进度：已切换模型',{purpose:'progress'})).via,'recorded');
    const gated=await f.create({decision_scope:'release'});
    await assert.rejects(recover('请认领',{role:f.dev,taskId:gated.id}));
    assert.equal(f.sent('DEV').length,0);
    f.live(addr,'waiting');
    await recover('进度：已切换模型');
    f.live(addr,'working');
    await f.tick();
    assert.equal(f.sent(addr).length,3);
    assert.equal(f.queued(f.owner).length,1);
    f.live();
    await f.tick();
    assert.equal(f.sent(addr).length,4);
    await updateMemberProfile({projectId:f.projectId,role:f.dev,manualOnly:true});
    const manual=await recover('已切换模型',{role:f.dev});
    assert.equal(manual.woken,false);
    assert.equal(f.sent('DEV').length,0);
  } finally { await cold.deactivate(); }
});

for(const mode of ['manual','automatic','reconcile']) test('final state changes while looking up the recipient: '+mode,async t=>{
  const f=await fixture(t);
  const task=await f.create();
  await finishTask(f,task.id);
  if(mode==='manual') await f.notify('整项待终验',{task_id:task.id,purpose:'final'});
  await f.notify('新成果保留',{task_id:task.id,purpose:'result'});
  let reopened;
  f.host.host.has=k=>k==='workspace.list';
  f.host.host.call=async()=>({workspaces:[]});
  await f.tick();
  assert.equal(f.sent('A').length,0);
  assert.ok(f.queued('lead').every(row=>!row.attempts));
  const reads=await f.registeredOwner(async()=>{
    reopened=await f.create({title:'next scope',decision_scope:'release'});
  });
  if(mode==='reconcile') await worker.reconcilePendingBacklog(f.host,{projectId:f.projectId,force:true});
  else await f.tick();
  assert.equal(reads(),2);
  assert.equal(reopened.approval_state,'pending');
  await f.tick();
  const mail=f.sent('A');
  assert.deepEqual(mail.map(r=>r.receipt),[true]);
  assert.match(mail[0].body,/新成果保留/);
  assert.doesNotMatch(mail[0].body,/整项待终验|亲自终验|共 2 条待办通知/);
  assert.equal(f.queued('lead').length,0);
});

test('a new request scoped to a delivered protected task during a later work round has its own receipt',async t=>{
  const f=await fixture(t);
  const {id:task_id}=await f.create({decision_scope:'release'});
  const card=listHumanDecisionsFromDb(f.db)[0];
  runImmediateTransaction(f.db,tx=>resolveHumanDecision(tx,{decisionId:card.id,chosenOption:card.options[0]}));
  await finishTask(f,task_id);
  const old=await f.notify('本轮整项终验',{task_id,purpose:'final'});
  const other=await f.create({title:'new task'});
  const current=await f.notify(task_id+' 已合入，请负责人验收',{task_id});
  await f.tick();
  checkDisposition(f,old,'queued');
  checkDisposition(f,current,'queued');
  assert.equal(f.sent('A').length,1);
  assert.match(f.sent('A')[0].body,/请负责人验收/);
  assert.doesNotMatch(f.sent('A')[0].body,/本轮整项终验/);
  await finishTask(f,other.id);
  await f.tick();
  assert.equal(f.sent('A').length,2);
  await f.rpc('lead','epic_manage',{action:'finalize_review',epic_id:f.epicId,verdict:'approve'});
  checkDisposition(f,await f.notify('请负责人验收',{task_id,purpose:'final'}),'recorded');
  await f.tick();
  assert.equal(f.sent('A').length,2);
});

test('an issue resolved at a different role cannot cancel an independent lead or a later work round',async t=>{
  const f=await fixture(t);
  const {id:task_id}=await f.create();
  await f.tick();
  const ping=(target_role,purpose)=>f.notify('需排查',{task_id,purpose,reason_key:'ticket',target_role},f.dev);
  await ping('lead','blocker');
  await f.tick();
  await ping('pm','resolved');
  await ping('lead','blocker');
  await f.tick();
  assert.equal(f.sent('A').length,1);
  await f.submit(task_id);
  await f.review(task_id,'reject');
  await f.tick();
  await ping('lead','blocker');
  await f.tick();
  assert.equal(f.sent('A').length,2);
  assert.ok(f.sent('A').every(r=>r.receipt));
});

test('acting owner aliases preserve sender and individual acceptance ends on owner rejection',async t=>{
  const f=await fixture(t,true);
  const task=await f.create(), other=await f.create({title:'other'});
  const ping=async(from,target_role,purpose)=>{
    const n=await f.notify('等待材料',{task_id:task.id,target_role,purpose,reason_key:'sample'},from);
    await f.tick();
    return n;
  };
  checkDisposition(f,await ping(f.dev,'lead','blocker'),'queued');
  checkDisposition(f,await ping('qa_review','pm','resolved'),'recorded');
  checkDisposition(f,await ping(f.dev,'pm','blocker'),'coalesced');
  checkDisposition(f,await ping('qa_review','lead','blocker'),'queued');
  assert.equal(f.sent('PM').length,2);
  await finishTask(f,task.id);
  f.live('PM','working');
  checkDisposition(f,await f.notify('请验收本单',{task_id:task.id,purpose:'final'}),'queued');
  await f.tick();
  assert.equal(f.queued('pm').length,1);
  await finishTask(f,other.id);
  await f.rpc('pm','epic_manage',{action:'finalize_review',epic_id:f.epicId,verdict:'reject'});
  f.live();
  await f.tick();
  assert.equal(f.sent('PM').length,2);
  assert.equal(f.queued('pm').length,0);
});
