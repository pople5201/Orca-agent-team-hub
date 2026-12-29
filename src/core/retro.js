import { collectProposals, normalizeFindings } from './governance.js';
import { createHash } from 'node:crypto';

// Transactional projection over successful completions. Never count a
// submitted, cancelled, reopened or retrospective message as a new task.
const BATCH = 5;

function windowRows(db) {
  return db.prepare(`SELECT e.id, e.task_id, t.title, t.epic_id, t.delivery_kind
    FROM events e JOIN tasks t ON t.id=e.task_id
    WHERE e.id > CAST((SELECT value FROM meta WHERE key='retro_cursor') AS INTEGER)
      AND e.event_type='TASK_MERGED' AND t.status='MERGED'
    ORDER BY e.id LIMIT ?`).all(BATCH);
}

// Offer a local static review only at a retro boundary. No background
// scanner, repository uploads, global hooks or automatic fixes.
function architectureHint(db, nowIso) {
  const cursor = db.prepare("SELECT value FROM meta WHERE key='architecture_cursor'").get();
  const last = db.prepare("SELECT updated_at FROM meta WHERE key='architecture_last_hint'").get();
  const delta = db.prepare(`SELECT COUNT(*) AS n, MAX(e.id) AS last
    FROM events e JOIN tasks t ON t.id=e.task_id
    WHERE e.event_type='TASK_MERGED' AND e.id>? AND t.delivery_kind='code'`).get(Number(cursor.value));
  if (delta.n < 20 || (last && Date.parse(nowIso) - Date.parse(last.updated_at) < 7 * 86400000)) return '';
  db.prepare("INSERT OR REPLACE INTO meta(key,value,updated_at) VALUES ('architecture_last_hint',?,?)")
    .run(String(delta.last), nowIso);
  db.prepare("UPDATE meta SET value=?,updated_at=? WHERE key='architecture_cursor'").run(String(delta.last), nowIso);
  return '向总控建议一次 Archify 本地架构检查。对比固定版本，只报告新增循环依赖、越层或复杂度热点，确认可复现再拆优化单。';
}

export function collectRetro(db, nowIso) {
  const rows = windowRows(db);
  if (rows.length < BATCH) return null;
  const end = rows.at(-1).id;
  const project = db.prepare("SELECT value FROM meta WHERE key='project_id'").get().value;
  const scope = createHash('sha256').update(project).digest('hex').slice(0, 12);
  const id = 'RETRO-' + scope + '-' + end;
  db.prepare('INSERT INTO retro_batches(id,task_ids_json,created_at) VALUES (?,?,?)')
    .run(id, JSON.stringify(rows.map(r => r.task_id)), nowIso);
  db.prepare("UPDATE meta SET value=?,updated_at=? WHERE key='retro_cursor'").run(String(end), nowIso);
  return {
    id, subject: `五单复盘 · ${id}`,
    body: [
      `独立复盘批次 ${id}，请按 /retro 审核下列五项，逐条核对验收证据与返工原因。`,
      ...rows.map(r => `${r.task_id} · ${r.epic_id} · ${r.title.slice(0, 110)}`),
      architectureHint(db, nowIso),
      '只把本批有证据的问题编码写入 notify_role 的 findings 数组。没有问题传 []。报告中附工单编号与依据。',
      '用 team_status 传入本批 retro_batch_id 查阅证据。按影响列问题、依据、建议及下批验证办法，允许零问题。',
      `仅用 notify_role(target_role="pm",retro_batch_id="${id}",message="复盘报告") 回报一次，不得改代码或自动修改团队规则。`,
    ].filter(Boolean).join('\n'),
  };
}

// A focused report stays useful when the five tasks span closed Epics.
// Do not include claim tokens, private decisions or unrelated conversations.
export function readRetroEvidence(db, batchId) {
  const batch = db.prepare('SELECT * FROM retro_batches WHERE id=?').get(batchId);
  if (!batch) throw Object.assign(new Error('本项目没有此复盘批次。'), { code: 'NOT_FOUND' });
  const detail = db.prepare(`SELECT t.id,t.title,t.epic_id,e.goal,t.assignee_role,t.delivery_kind,
      t.description,t.acceptance_criteria,t.submission_summary,t.commit_sha,t.merge_commit_sha,
      t.review_notes,t.cross_review_verdict,t.cross_review_notes,t.retry_count,t.evidence_json
    FROM tasks t JOIN epics e ON e.id=t.epic_id WHERE t.id=?`);
  const revisions = db.prepare(`SELECT event_type,actor_role,created_at,
      json_extract(payload_json,'$.review_notes') AS notes FROM events
    WHERE task_id=? AND event_type IN ('TASK_CHANGES_REQUESTED','TASK_CROSS_REVIEWED','TASK_APPROVED')
    ORDER BY id DESC LIMIT 12`);
  const tasks = JSON.parse(batch.task_ids_json).map(id => {
    const { evidence_json, ...task } = detail.get(id);
    return { ...task, evidence: JSON.parse(evidence_json || '{}'), reviews: revisions.all(id).reverse() };
  });
  return { id: batch.id, completed_at: batch.completed_at, report: batch.report, tasks };
}

export function retroStatus(db) {
  const pending = db.prepare(`SELECT id,task_ids_json FROM retro_batches
    WHERE completed_at IS NULL ORDER BY rowid LIMIT 10`).all();
  return {
    progress: windowRows(db).length, interval: BATCH,
    pending_count: db.prepare('SELECT COUNT(*) n FROM retro_batches WHERE completed_at IS NULL').get().n,
    pending: pending.map(b => ({ id: b.id, task_ids: JSON.parse(b.task_ids_json) })),
    latest: db.prepare(`SELECT id,completed_at,substr(report,1,500) AS summary
      FROM retro_batches WHERE completed_at IS NOT NULL ORDER BY completed_at DESC, rowid DESC LIMIT 1`).get(),
  };
}

export function finishRetro(db, id, report, nowIso, categories = []) {
  const issues = normalizeFindings(categories);
  const done = db.prepare(`UPDATE retro_batches SET report=?,completed_at=?,findings_json=?
    WHERE id=? AND completed_at IS NULL`).run(report, nowIso, JSON.stringify(issues), id);
  if (!done.changes) throw Object.assign(new Error('复盘批次不存在或已经回报。'), { code: 'INVALID_STATE' });
  db.prepare(`UPDATE pending_deliveries SET status='CANCELLED',updated_at=?
    WHERE target_role='retro' AND dedup_key=? AND status='QUEUED'`).run(nowIso, 'retro:' + id);
  return collectProposals(db, id, issues, nowIso);
}
