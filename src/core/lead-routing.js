import { createHash } from 'node:crypto';
import { canonicalizePath } from './db.js';
import {
  canonicalChatId, findPrimaryLive, listOrcaWorkspaceSessionRecords, monitoringOnly,
  lookupOrcaSessionRecord, readOrcaChat, resolvePrimaryRuntime, sessionDeliveryHold,
} from './context-monitor.js';
import { isSupportedWebChatUrl, normalizeWebChatUrl } from './ego-web-bridge.js';

// A web destination is one preconfigured conversation, never a URL supplied
// by a worker. A changed URL invalidates the previous address.
export function webAddress(url) {
  if (!isSupportedWebChatUrl(url)) return null;
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.username || u.password || u.port ||
      !/\/(?:app|c|chat|prompts|s)\/[\w-]+\/?$/.test(u.pathname)) return null;
  return 'web:' + createHash('sha256').update(normalizeWebChatUrl(url)).digest('hex');
}

function matches(root, other) {
  return Boolean(root && other && canonicalizePath(root) === canonicalizePath(other));
}

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_REPORT_SOURCE' });
}

// Called inside the same transaction as the lead action. A shared stdio
// process may have no Orca identity. Never infer it from pane focus or model.
export function leadSource(db, identity, env, sourceSessionId) {
  if (identity.role !== 'lead') return null;
  const lead = db.prepare("SELECT * FROM member_profiles WHERE role='lead'").get();
  const root = identity.worktreeRoot;
  if (lead && (!lead.enabled || (lead.worktree_path && !matches(root, lead.worktree_path)))) {
    invalid('请从本项目已登记的总负责人工作区发起。');
  }
  if (env.TEAM_HUB_WEB_LEAD === '1') {
    const address = webAddress(lead?.web_chat_url);
    if (!address || sourceSessionId) invalid('网页总负责人需要本项目专属对话链接，不能指定 Orca 收件人。');
    return address;
  }
  const supplied = canonicalChatId(sourceSessionId);
  const inherited = canonicalChatId(env.ORCA_AGENT_SESSION_ID);
  if (supplied && inherited && supplied !== inherited) invalid('会话标识与当前 Orca 进程不符。');
  const id = supplied || inherited;
  if (id) {
    const r = lookupOrcaSessionRecord(id, { env });
    if (r?.tab_open && r.session_id === id && matches(root, r.workspace_path)) return id;
    if (supplied || lead?.worktree_path) invalid('无法核实当前 Orca 对话属于本项目总负责人工作区。');
  }
  // Legacy CLI workflows without a provisioned member retain manual routing.
  if (!lead?.worktree_path) return null;
  const open = listOrcaWorkspaceSessionRecords(root, { env }).filter(r => r.tab_open);
  if (open.length) invalid('共享 MCP 请读取当前对话的 ORCA_AGENT_SESSION_ID 并传 source_session_id，不要按活跃时间猜测。');
  return null;
}

// Only lead-authored events can establish a return address. Event IDs order
// simultaneous handoffs unambiguously, including multiple requests in one Epic.
const ORIGINS = `SELECT id, task_id, epic_id, json_extract(payload_json,'$.source_session_id') AS address
  FROM events WHERE actor_role='lead' AND (event_type='EPIC_CREATED' OR
    (event_type='ROLE_NOTIFY_REQUESTED' AND json_extract(payload_json,'$.target_role')='pm'))
  AND json_valid(payload_json) AND address IS NOT NULL`;

export function originByEvent(db, id, epicId, taskId, { directReply = false } = {}) {
  const origin = db.prepare(ORIGINS + ' AND id=?').get(id);
  if (!origin || (origin.epic_id && epicId && origin.epic_id !== epicId) ||
      (origin.task_id && (!directReply || taskId) && origin.task_id !== taskId)) invalid('交接编号与当前项目或任务不匹配。');
  return origin;
}

export function recentLeads(db) {
  return db.prepare(`SELECT address FROM (${ORIGINS}) GROUP BY address ORDER BY MAX(id) DESC`)
    .all().map(row => row.address);
}

export function reportAddress(db, { taskId, epicId, replyTo } = {}) {
  if (replyTo != null) return originByEvent(db, replyTo, epicId, taskId, { directReply: true }).address;
  if (taskId) {
    const task = db.prepare('SELECT epic_id, origin_event_id FROM tasks WHERE id=?').get(taskId);
    epicId ||= task?.epic_id;
    if (task?.origin_event_id) return originByEvent(db, task.origin_event_id, epicId, taskId).address;
    const direct = db.prepare(ORIGINS + ' AND task_id=? ORDER BY id LIMIT 1').get(taskId);
    if (direct) return direct.address;
  }
  if (epicId) {
    const owner = db.prepare(ORIGINS + ` AND epic_id=? AND task_id IS NULL
      ORDER BY (event_type='EPIC_CREATED') DESC, id LIMIT 1`).get(epicId);
    if (owner) return owner.address;
  }
  const recent = recentLeads(db);
  if (!taskId && !epicId && recent.length > 1) invalid('多个负责人同时发起过任务，请传任务、Epic 或 reply_to_event_id。');
  return recent[0] || null;
}

// A second Lead can commission a distinct piece of work inside someone
// else's Epic. A single Epic-ready signal to the creator would miss them.
export function completedHandoff(db, task) {
  if (!task.origin_event_id) return null;
  const requested = originByEvent(db, task.origin_event_id, task.epic_id, task.id);
  const owner = db.prepare(ORIGINS + " AND epic_id=? AND event_type='EPIC_CREATED' LIMIT 1").get(task.epic_id);
  if (owner?.address === requested.address) return null;
  const tasks = db.prepare(`SELECT id,status,submission_summary FROM tasks
    WHERE epic_id=? AND origin_event_id=? ORDER BY id`).all(task.epic_id, requested.id);
  if (tasks.some(t => !['MERGED','CANCELLED'].includes(t.status))) return null;
  const results = tasks.map(t => t.id + ' ' +
    (t.status === 'CANCELLED' ? '已取消' : (t.submission_summary || '已验收').slice(0, 200)));
  return {
    targetRole: 'lead', targetSessionId: requested.address,
    dedupKey: 'handoff:' + requested.id + ':' + task.id,
    subject: '总控已验收交接 #' + requested.id,
    body: ['交接 #' + requested.id + ' 的工单已结案，请向用户汇报本次结果。', ...results].join('\n'),
  };
}

export function protectedLeads(db) {
  return new Set(db.prepare(`SELECT DISTINCT address FROM (${ORIGINS}) o
    JOIN epics e ON e.id=o.epic_id WHERE e.status NOT IN ('APPROVED','ARCHIVED')
    UNION SELECT target_session_id FROM pending_deliveries WHERE target_role='lead' AND status='QUEUED'
    UNION SELECT session_id FROM human_decisions WHERE role='lead' AND status='PENDING'`)
    .all().map(row => row.address).filter(id => id && !id.startsWith('web:')));
}

export function webQueue(rows, member) {
  const pinned = webAddress(member?.web_chat_url);
  return rows.filter(r => r.last_error !== 'receipt_unknown' &&
    (r.target_session_id ? r.target_session_id === pinned : member?.chat_channel === 'web_ego'));
}

export function groupDeliveries(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.target_session_id || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()];
}

function matchesOpenChat(id, root, rec, live) {
  const wt = live?.worktreeId || '';
  const livePath = wt.includes('::') ? wt.slice(wt.indexOf('::') + 2) : null;
  if (live?.hostId && live.hostId !== 'local') return false;
  if (livePath && !matches(root, livePath)) return false;
  if (!rec) return matches(root, livePath);
  return rec.tab_open && rec.session_id === id && matches(root, rec.workspace_path);
}

// Do not collapse panes or match another chat by provider, model or focus.
function panesFor(agents, id, record) {
  const native = record?.adopted_native_id;
  return agents.filter(a => a && (canonicalChatId(a.orcaSessionId) === id ||
    canonicalChatId(a.sessionId) === id || (native && canonicalChatId(a.sessionId) === native)));
}

function sameMailbox(agent, record, workspaceId = record.workspace_id) {
  const sid = canonicalChatId(agent.sessionId);
  return (!agent.orcaSessionId || canonicalChatId(agent.orcaSessionId) === record.session_id) &&
    (!sid || sid === record.session_id || sid === record.adopted_native_id) &&
    (!agent.hostId || agent.hostId === 'local') &&
    (!agent.worktreeId || agent.worktreeId === record.workspace_id) &&
    (!agent.workspaceId || agent.workspaceId === workspaceId || agent.workspaceId === record.workspace_id) &&
    (!agent.agent || !record.provider || agent.agent === record.provider);
}

// Discard observations spanning a whole event-watch interval. updatedAt
// describes the last activity, not when the CLI answered the query.
const OBSERVATION_LIMIT_MS = 2500;
// The host may expose only an aggregate state for a provider-native ID.
export function ownerDeliveryEvidence({ member, id, record, chats, live, workspaceId, worktreeId, started, allowMonitoring, now = Date.now() }) {
  if (!record?.tab_open || record.session_id !== id || record.staged_target ||
      !matches(member.worktree_path, record.workspace_path) || live.failed ||
      (worktreeId && record.workspace_id !== worktreeId) || now < started || now - started > OBSERVATION_LIMIT_MS) return null;
  const details = panesFor(chats, id, record);
  const hosts = panesFor(live.agents, id, record);
  if (details.length > 1 || hosts.length > 1) return null;
  const [chat] = details, [host] = hosts;
  // An old headless client may only keep its original address. Selecting a
  // different chat always requires live proof from both inventories.
  if (!allowMonitoring && (!workspaceId || !host || !chat)) return null;
  const monitoring = allowMonitoring && monitoringOnly(chat);
  if (member.role === 'pm' && live.agents.some(a => a !== host && a.state === 'working')) return null;

  // Preserve the original headless, empty-inventory path for open idle tabs.
  // A missing result from an available source must not look like that path.
  if (!chat && (host || !live.unsupported || chats.length || workspaceId)) return null;
  if (chat && (!sameMailbox(chat, record, workspaceId) || !['chat', 'structured'].includes(chat.kind) ||
      (chat.state !== 'done' && chat.state !== 'idle' && !monitoring) ||
      (chat.mainAgentState != null && chat.mainAgentState !== 'done'))) return null;
  if (!host && (!live.unsupported || workspaceId)) return null;
  if (host && (!sameMailbox(host, record, workspaceId) || host.kind === 'terminal' ||
      host.state !== chat.state || (host.paneKey != null && chat.paneKey != null && host.paneKey !== chat.paneKey) ||
      (host.mainAgentState != null && host.mainAgentState !== 'done') ||
      (host.workingMode != null && host.workingMode !== chat.workingMode))) return null;

  const updated = chat?.updatedAt;
  if (chat && worktreeId) {
    const latest = Math.max(record.boundary_ms, record.created_at_ms, record.journal_activity_ms);
    if (chat.kind !== 'chat' || chat.hostId !== 'local' || chat.worktreeId !== worktreeId ||
        canonicalChatId(chat.orcaSessionId) !== id || !record.provider || chat.agent !== record.provider ||
        !Number.isFinite(updated) || updated <= 0 || updated > now || !Number.isFinite(latest) || updated < latest) return null;
  }
  if (monitoring) {
    if (!host || !worktreeId || !Number.isFinite(host.stateStartedAt) ||
        host.stateStartedAt <= 0 || host.stateStartedAt > now) return null;
    // Some hosts stamp the aggregate at read time. A real, earlier state
    // boundary must not postdate the detailed observation.
    if (host.stateStartedAt < live.queriedAt && host.stateStartedAt > updated) return null;
  }
  const turn = a => [a?.turnId, a?.mainAgentTurnId, a?.runId, a?.turnStartedAt];
  if (turn(host).some((v, i) => v != null && turn(chat)[i] != null && v !== turn(chat)[i])) return null;
  return {
    monitoring,
    identity: JSON.stringify([id, record.tab_id, record.workspace_id, record.adopted_native_id, updated,
      record.journal_activity_ms, record.model, record.effort, record.created_at_ms,
      record.provider, record.boundary_fence, record.boundary_ms, chat?.kind, chat?.state, chat?.workingMode,
      chat?.mainAgentState, chat?.stateStartedAt, chat?.hostId, chat?.worktreeId, chat?.agent,
      chat?.sessionId, chat?.windowId, chat?.paneId, chat?.paneKey, host?.windowId, host?.paneId, host?.paneKey,
      host?.rawSessionId, host?.state, host?.workingMode, host?.mainAgentState,
      host?.stateStartedAt < live.queriedAt ? host.stateStartedAt : null, turn(chat), turn(host)]),
  };
}

// Inspect one exact chat at a time. Transient ambiguity is never permission
// to send a second copy elsewhere. Never auto-launch a governance chat.
export function selectLead({ member, requested, recent, chats, read = id => readOrcaChat(id)?.record, skip = [], checkOwner = false }) {
  const root = member.worktree_path;
  const fallback = member.chat_channel === 'web_ego' ? webAddress(member.web_chat_url) : null;
  const candidates = new Set([requested, ...recent, fallback, member.orca_chat_session_id]);
  for (const id of candidates) {
    if (!id || skip.includes(id)) continue;
    if (id.startsWith('web:')) {
      if (id === webAddress(member.web_chat_url)) {
        return { id, web: true };
      }
      continue;
    }
    const rec = read(id);
    const live = findPrimaryLive(chats, id, rec);
    if (rec === undefined || (checkOwner && (panesFor(chats, id, rec).length > 1 ||
        (live && (!rec?.tab_open || !sameMailbox(live, rec, member.orca_workspace_id || undefined) ||
          !matches(root, rec.workspace_path)))))) {
      return { id, web: false, hold: 'queued_for_inventory' };
    }
    if (!matchesOpenChat(id, root, rec, live)) continue;
    const runtime = resolvePrimaryRuntime({ ...member, orca_chat_session_id: id }, rec, live);
    // Only defer the aggregate working check to the two-source owner check.
    // A fallback or an unrelated notification never qualifies.
    const defer = checkOwner && id === requested && monitoringOnly(live);
    return { id, web: false, hold: sessionDeliveryHold(runtime, defer ? null : live?.state) };
  }
  return null;
}
