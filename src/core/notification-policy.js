import { PANEL_GATED_SCOPES } from './governance.js';

// A notification describes an action, not a second task. Old senders do not
// supply a purpose. Only recognize clear status reports in the owner channel;
// an unknown handoff, a question or an independent result stays actionable.
export const PURPOSES = ['progress','dispatch','review','decision','blocker','resolved','final','result','handoff'];

const normalize = text => String(text || '').replace(/[‐‑‒–−]/g,'-').replace(/[*\x60]/g,'').trim();
const progressLabel = /^(?:【|\[)?(?:例行进度|例行更新|进度(?:更新|同步|汇报|回报|报告|通知)?|进展(?:同步|汇报)?|状态同步|阶段(?:进展|进度|汇报)|过程更新|progress(?: update)?)(?:[】\]：:，、。\s]|$)/i;
const issue = /(?:阻塞|阻断|受阻|卡住|卡在|无法|不能继续|不可(?:写|读|用|达)|不足|耗尽|缺少|缺失|暂停|中断|拒绝访问|失败|求助|协助|急需|等待?(?:业主|你|您)|登录过期|阻碍|报错|异常|崩溃|超时|(?:不|未)通过|严重回归|故障|离线|冲突|错误|\b(?:blocked|blocker|help|failed|stopped|timeout|error|crash)\b)/i;
const request = /(?:[?？]|请(?:您|你|业主|负责人)?(?:决定|确认|授权|选择|回复|处理|提供|介入|批准|拍板|裁决)|(?:需要?|等待?|待)(?:业主|你|您)?(?:确认|授权|批准|决定|决策|拍板|裁决)|是否|如何|怎么|\bdecision\b)/i;
const acceptance = /(?:请|等待|待|交由|提交)(?:负责人|您|你)?(?:最终验收|终验|终审)|^最终验收[：:]|请(?:负责人)?亲验|请(?:负责人|您|你)验收|(?:已合入|已合并|集成完毕)[，,]?请验收|ready for (?:final review|lead)/i;

function routineClause(clause) {
  const text = clause.replace(/^(?:执行岗|原岗|负责人|总控|本单|任务|当前|目前|上次|此前|业主|已由执行岗)/,'');
  if (/^(?:回归测试|测试|验证|复核)?(?:(?:一切|已恢复)?正常|已?通过|(?:无|没有|未发现|未出现)(?:异常|报错|错误|故障|问题))$/.test(text)) return true;
  if (/^(?:已排除(?:故障|异常)|(?:故障|异常)已排除|阻塞已解除|进行中|in progress|\d{1,3}%)$/i.test(text)) return true;
  return /^(?:已(?:完成派工|建单|派工|认领|提交(?:完成|审核)?|送审|批准|确认|通过|退回返工|安排(?:独立)?(?:复核|跨审))|正在(?:执行|处理|验证|复核|测试|返工|修复)|等待(?:总控|独立|PM)?(?:审核|复核|跨审|核收|验收)|无需(?:回复|操作|拍板)|(?:暂无|没有|无)(?:实质)?阻塞|稍后回报|后续回报)$/i.test(text);
}

export function purposeOf({ purpose, target_role: role, from_role: from, rerouted_from: via,
  message, urgent, rotate_session: rotate, retro_batch_id: retro }, task, mergedPm = false) {
  if (retro || rotate) return 'handoff';
  if (purpose) return purpose;
  const text = normalize(message).replace(/^(?:(?:EPIC|TASK)-\d+[\s/·，,:：-]*)+/i,'');
  if (from === 'pm' && task?.assignee_role === role &&
      /^(?:请|现在请)?(?:认领|领取|接单|执行原单|继续原单|开始执行|接续原单|按原单执行|task_claim)(?:原单|任务|工单|\s*TASK-\d+)?(?:并(?:执行|处理|提交|开始工作))?[。！]?$/.test(text)) return 'dispatch';
  if (role === 'pm' && task?.assignee_role === from && task.status === 'IN_REVIEW' &&
      /^(?:已提交|提交完成|请验收|请审核)(?:原单|审核|验收|，请验收|，请审核|\s*TASK-\d+)?[。！]?$/.test(text)) return 'review';
  if (from === 'lead' && role === 'pm' && !task &&
      /^(?:已立项[，。\s]*)?请(?:按(?:原)?规格)?(?:拆单|派工|安排执行)[。！]?$/.test(text)) return 'open';
  const owner = role === 'lead' || via === 'lead' || (role === 'pm' && mergedPm);
  if (!owner && !(role === 'pm' && from !== 'lead')) return 'handoff';

  // Classify every clause before dropping a status update. Past decisions,
  // negated blockers and a real request in the same message are distinct.
  const clauses = text.replace(progressLabel,'').split(/[。！，,；;\n]/).map(s=>s.trim()).filter(Boolean);
  const remaining = clauses.filter(s=>!routineClause(s)).join('，');
  if (issue.test(remaining)) return 'blocker';
  if (request.test(remaining)) return 'decision';
  if (owner && acceptance.test(remaining)) return 'final';
  if (urgent || /请|需要|必须|紧急|风险|新成果|证据|附件|例外|\b(?:urgent|please|action required)\b/i.test(remaining)) return 'handoff';
  // A progress heading says nothing about the rest of the message. Require
  // positive evidence for every clause, including single-clause updates.
  return clauses.length && !remaining ? 'progress' : 'handoff';
}

export function journalOnly(purpose, target) {
  return ['lead','pm'].includes(target) && ['progress','resolved'].includes(purpose);
}

function parse(text) {
  try { return JSON.parse(text) || {}; } catch { return {}; }
}

// Bound a receipt to the event which opened this round. Comments, heartbeats,
// subsequent unrelated merges and wall-clock age cannot start another round.
const actions = {
  dispatch: ['TASK_CREATED','TASK_OWNER_APPROVED','TASK_CHANGES_REQUESTED','TASK_FORCE_UNLOCKED',
    'HUMAN_TASK_FORCE_UNLOCKED','TASK_ARBITRATED','HUMAN_TASK_ARBITRATED','TASK_LEASE_EXPIRED','TASK_RELEASED'],
  review: ['TASK_SUBMITTED'],
  final: ['EPIC_READY_FOR_LEAD'],
  taskFinal: ['TASK_MERGED'],
  open: ['EPIC_CREATED'],
  escalation: ['TASK_ESCALATED','TASK_AUTO_ESCALATED','TASK_LEASE_EXPIRED_ESCALATED'],
};

function eventAt(db, phase, id, row) {
  const types = actions[phase];
  const field = ['open','final'].includes(phase) ? 'epic_id' : 'task_id';
  return db.prepare(`SELECT id FROM events WHERE ${field}=? AND event_type IN (${types.map(()=>'?').join()})
    AND (CASE WHEN ? IS NULL THEN created_at<=? ELSE id<=? END) ORDER BY id DESC LIMIT 1`)
    .get(id,...types,row.trigger_event_id,row.created_at,row.trigger_event_id)?.id;
}

// Recover the scope at the time of the request. A later task must neither
// turn an old Epic final into a task review nor suppress a new task review.
function requestedAcceptance(db,row,event,p,task) {
  const kind = 'final', silent = {kind,silent:true};
  if (event.task_id && (task?.status !== 'MERGED' ||
      !['not_required','approved'].includes(task.approval_state))) return silent;
  const origin = p.reply_to_event_id || task?.origin_event_id;
  if (origin) {
    const completed = db.prepare(`SELECT dedup_key FROM pending_deliveries WHERE target_role=?
      AND target_session_id IS ? AND dedup_key LIKE ? AND created_at<=? ORDER BY id DESC LIMIT 1`)
      .get(row.target_role,row.target_session_id,'handoff:'+origin+':%',event.created_at);
    if (completed) return {kind,tag:completed.dedup_key,scope:event.epic_id};
  }
  const scope = event.epic_id;
  const epic = db.prepare('SELECT status FROM epics WHERE id=?').get(scope);
  if (!epic || ['APPROVED','ARCHIVED'].includes(epic.status)) return silent;
  const round = db.prepare(`SELECT id,event_type FROM events WHERE epic_id=? AND id<=?
    AND event_type IN ('EPIC_READY_FOR_LEAD','TASK_CREATED','EPIC_REJECTED','HUMAN_EPIC_REJECTED')
    ORDER BY id DESC LIMIT 1`).get(scope,event.id);
  if (round?.event_type === 'EPIC_READY_FOR_LEAD') {
    if (epic.status !== 'READY_FOR_LEAD') return silent;
    return {kind,scope,anchor:round.id,tag:JSON.stringify([kind,scope,round.id])};
  }
  if (!task || round?.event_type !== 'TASK_CREATED') return silent;
  if (db.prepare(`SELECT 1 FROM events WHERE epic_id=? AND id>?
    AND event_type IN ('EPIC_REJECTED','HUMAN_EPIC_REJECTED') LIMIT 1`).get(scope,event.id)) return silent;
  const merged = eventAt(db,'taskFinal',task.id,{trigger_event_id:event.id,created_at:event.created_at});
  if (!merged) return silent;
  return {kind:'taskFinal',scope:task.id,anchor:merged,tag:JSON.stringify(['taskFinal',task.id,merged])};
}

const phases = {
  created:'dispatch',ready:'dispatch',unlocked:'dispatch',unblocked:'dispatch',rework:'dispatch',
  submitted:'review',review:'review',escalated:'escalation',
};
export function occurrence(db, row, mergedPm) {
  const key = row.dedup_key || '';
  const task = /^task:(TASK-\d+):(\w+)/.exec(key);
  const backlog = /^reconcile:(ready|review|escalated):(TASK-\d+)/.exec(key);
  const epic = /^(?:reconcile:)?epic:(EPIC-\d+):(ready_for_lead|ready|created|open)/.exec(key);
  const handoff = /^handoff:(\d+):(TASK-\d+)$/.exec(key);
  let kind, id;
  if (task || backlog) {
    kind = phases[task?.[2] || backlog?.[1]];
    id = task?.[1] || backlog?.[2];
  } else if (epic) {
    kind = epic[2].startsWith('ready') ? 'final' : 'open';
    id = epic[1];
  } else if (handoff) {
    return { tag:key, scope:handoff[2], kind:'final' };
  } else if (/^notify:\d+$/.test(key)) {
    const eventId = Number(key.slice(7));
    if (row.trigger_event_id != null && row.trigger_event_id !== eventId) return null;
    const event = db.prepare("SELECT * FROM events WHERE id=? AND event_type='ROLE_NOTIFY_REQUESTED'").get(eventId);
    if (!event) return null;
    const p = parse(event.payload_json);
    if (p.target_role !== row.target_role && !(p.target_role === 'lead' && row.target_role === 'pm')) return null;
    const current = event.task_id && db.prepare('SELECT * FROM tasks WHERE id=?').get(event.task_id);
    const actingOwner = mergedPm && row.target_role === 'pm';
    kind = purposeOf(p,current,actingOwner);
    if (journalOnly(kind,row.target_role)) return { silent:true, kind };
    if (kind === 'result') return {kind};
    if (kind === 'open' && event.epic_id) {
      const owner = db.prepare("SELECT payload_json FROM events WHERE epic_id=? AND event_type='EPIC_CREATED' ORDER BY id LIMIT 1").get(event.epic_id);
      if (p.source_session_id && parse(owner?.payload_json).source_session_id === p.source_session_id) id = event.epic_id;
    }
    if (kind === 'decision' || kind === 'blocker') {
      // An explicit resolution ends just this issue at this address.
      const reason = p.reason_key || p.message;
      const scope = event.task_id || event.epic_id || '';
      const resolution = db.prepare(`SELECT MAX(id) id FROM events WHERE event_type='ROLE_NOTIFY_REQUESTED'
        AND epic_id IS ? AND task_id IS ? AND json_valid(payload_json)
        AND json_extract(payload_json,'$.purpose')='resolved'
        AND json_extract(payload_json,'$.source_session_id') IS ?
        AND (?=1 OR json_extract(payload_json,'$.rerouted_from') IS ?)
        AND json_extract(payload_json,'$.target_role')=? AND json_extract(payload_json,'$.reason_key')=?
        AND json_extract(payload_json,'$.reply_to_event_id') IS ? AND actor_role=?`)
        .get(event.epic_id,event.task_id,p.source_session_id ?? null,actingOwner ? 1 : 0,p.rerouted_from ?? null,row.target_role,reason,
          p.reply_to_event_id ?? null,event.actor_role).id;
      if (resolution > event.id) return {silent:true,kind};
      const cycle = event.task_id ? eventAt(db,'dispatch',event.task_id,row) : null;
      // A direct PM report and a rerouted Lead report address the same
      // acting owner. Keep origin, sender, task and work cycle independent.
      const via = actingOwner ? null : p.rerouted_from;
      return {kind,scope,tag:JSON.stringify([kind,scope,event.actor_role,p.source_session_id,via,
        p.reply_to_event_id,reason,resolution,cycle])};
    }
    if (kind === 'dispatch' && current?.assignee_role === row.target_role) id = event.task_id;
    if (kind === 'review' && row.target_role === 'pm' && current?.assignee_role === event.actor_role) id = event.task_id;
    if (kind === 'final' && event.epic_id && ['lead','pm'].includes(row.target_role)) {
      return requestedAcceptance(db,row,event,p,current);
    }
  }
  if (!id || !actions[kind]) return null;
  if (kind === 'final' && !db.prepare("SELECT 1 FROM epics WHERE id=? AND status='READY_FOR_LEAD'").get(id))
    return {kind,silent:true};
  const anchor = eventAt(db,kind,id,row);
  return anchor ? {kind,scope:id,anchor,tag:JSON.stringify([kind,id,anchor])} : null;
}

// A poll may see creation and approval, or two submissions, in one batch.
// Drop the obsolete prompt before building a bundle. Keep the original events.
export function superseded(db, intent) {
  if (!intent?.anchor) return false;
  const {kind,scope,anchor} = intent;
  const field = ['open','final'].includes(kind) ? 'epic_id' : 'task_id';
  const types = actions[kind];
  return Boolean(db.prepare(`SELECT 1 FROM events WHERE ${field}=? AND id>?
    AND event_type IN (${types.map(()=>'?').join()}) LIMIT 1`).get(scope,anchor,...types));
}

// Reuse the outbox receipt, including on cold startup. The existing key and
// trigger ID remain intact for the original routing and recovery code.
export function previousDelivery(db, row, intent, mergedPm) {
  if (!intent?.tag) return null;
  const like = '%' + intent.scope + '%';
  const candidates = db.prepare(`SELECT d.* FROM pending_deliveries d
    LEFT JOIN events e ON e.id=d.trigger_event_id
    WHERE d.target_role=? AND d.target_session_id IS ?
      AND (d.status='QUEUED' OR (d.status='DELIVERED' AND d.delivered_at IS NOT NULL))
      AND (d.dedup_key LIKE ? OR d.dedup_key=? OR e.epic_id=? OR e.task_id=?)
      AND (d.id<? OR d.status='DELIVERED' OR d.last_error='receipt_unknown')
      AND d.id!=? ORDER BY d.id DESC`).all(row.target_role,row.target_session_id,like,intent.tag,
        intent.scope,intent.scope,row.id ?? Number.MAX_SAFE_INTEGER,row.id ?? -1);
  return candidates.find(prior=>occurrence(db,prior,mergedPm)?.tag===intent.tag) || null;
}

export function knownDecision(db, { question, context, epicId, role, sessionId, state }) {
  if (['waiting','blocked'].includes(state)) return null;
  const text = normalize(context || question);
  if (question && !text.replace(/\s+/g,' ').includes(normalize(question).replace(/\s+/g,' '))) return null;
  const mentions = [...new Set(text.match(/\bHDEC-\d+\b/g) || [])];
  if (mentions.length !== 1) return null;
  const card = db.prepare("SELECT * FROM human_decisions WHERE id=? AND source='mcp_explicit'").get(mentions[0]);
  if (!card || (epicId && card.epic_id && card.epic_id !== epicId) ||
      (card.session_id && card.session_id !== sessionId) ||
      (card.role !== role && !/^(task-gate|proposal-gate):/.test(card.source_key))) return null;

  // A quoted approval may span paragraphs. Strip only the specific card
  // reference and its own action. A new question must keep its own alert.
  if (card.epic_id && (text.match(/\bEPIC-\d+\b/g) || []).some(id=>id!==card.epic_id)) return null;
  const gateTask = card.source_key?.match(/^task-gate:(TASK-\d+)$/)?.[1];
  if (gateTask && (text.match(/\bTASK-\d+\b/g) || []).some(id=>id!==gateTask)) return null;
  const clauses = text.split(/[。！；;\n]/).map(s=>s.trim()).filter(Boolean);
  let linked = false;
  for (const clause of clauses) {
    if (clause.includes(card.id)) {
      if (!/拍板|审批|卡片|已批准|已处理|已同意|原生|决定卡/.test(clause) ||
          /另(?:外|请|需|一)|同时请|还需|第二项|还要|新增|并请|还请|以及是否/.test(clause)) return null;
      const rest = clause.replace(normalize(card.question),'').replace(/「等你拍板」/g,'')
        .replace(/请(?:您|你)?(?:在|到)?(?:原生)?(?:审批|拍板)?卡(?:片)?(?:中|上)?(?:确认|选择|回复|拍板)?/g,'')
        .replace(/请确认(?=原生|审批|拍板|卡片|\s*HDEC-)/g,'');
      if (request.test(rest) || /[，,]请|另有/.test(rest)) return null;
      linked = true;
    } else if (request.test(clause) || /请|还需|能否|另需|另外|求助/.test(clause)) return null;
  }
  return linked ? card : null;
}

// For older callers require a bounded, identical open deliverable. A title,
// file, role or unscoped inquiry alone never establishes equivalence.
export function priorWork(db, request) {
  const { epicId, originEventId, key, files, criteria, scope = 'routine' } = request;
  if (!key && !files.length && !criteria) return null;
  const gatedMarks = PANEL_GATED_SCOPES.map(() => '?').join(',');
  const tasks = db.prepare(`SELECT t.*, e.payload_json FROM tasks t JOIN events e ON e.task_id=t.id
    WHERE e.event_type='TASK_CREATED' AND t.epic_id=? AND t.origin_event_id IS ?
      AND t.decision_scope=? AND t.decision_scope NOT IN (${gatedMarks}) AND t.status!='CANCELLED'
      AND t.approval_state NOT IN ('pending','declined')
      AND NOT EXISTS (SELECT 1 FROM task_dependencies WHERE task_id=t.id)`)
    .all(epicId, originEventId, scope, ...PANEL_GATED_SCOPES);
  for (const t of tasks) {
    const payload = parse(t.payload_json);
    if (key ? key !== payload.work_key : payload.work_key || t.status === 'MERGED') continue;
    if (t.assignee_role === request.role && t.title === request.title && t.description === request.description &&
        t.delivery_kind === request.kind && t.acceptance_criteria === criteria && t.priority === request.priority &&
        t.max_retries === request.maxRetries && t.requires_screenshot === request.reqShot &&
        t.auto_dispatch === request.autoDispatch &&
        JSON.stringify(JSON.parse(t.file_scope).sort()) === JSON.stringify([...files].sort())) return {id:t.id};
    if (key) return {conflict:true};
  }
  return null;
}
