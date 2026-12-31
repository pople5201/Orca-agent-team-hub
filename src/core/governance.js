// The project ledger stores decisions. It never executes instructions from a report.
// All 11 keys stay valid for older clients; only PANEL_GATED_SCOPES need a panel click.
export const SCOPES = Object.freeze({
  routine: '本地可撤回的开发、界面、模拟测试与调研（免面板）',
  product: '产品定位或业务模式（对话对齐后直接推进，免面板）',
  visual: '整体视觉方向（对话对齐后直接推进，免面板）',
  pricing: '变更线上实际售价（需面板审批）',
  funds: '真实资金、退款或付费投放（需面板审批）',
  release: '正式发布、生产变更或生产权限（需面板审批）',
  global_rules: '全局规则（对话对齐后直接推进，免面板）',
  permissions: '团队权限（对话对齐后直接推进，免面板）',
  model: '更改模型配置（需面板审批）',
  architecture: '架构调整（对话对齐后直接推进，免面板）',
  irreversible: '不可逆删除等操作（需面板审批）',
});

// Only these five real external/production/irreversible/billing actions keep the
// hard panel gate and SQLite trigger. The other six scopes advance directly,
// while independent cross-review, PM verification and owner final review remain.
export const PANEL_GATED_SCOPES = Object.freeze(['funds', 'release', 'pricing', 'irreversible', 'model']);
const panelGatedSet = new Set(PANEL_GATED_SCOPES);
export const requiresPanelApproval = (scope) => panelGatedSet.has(scope);

// A non-gated structured scope is normally authoritative. Unambiguous red-line
// action titles still escalate so a legacy client or mislabelled permissions
// ticket cannot bypass production, payment, price, deletion or simulation limits.
// Local development and research titles (e.g. 本地模拟支付测试) stay in their scope.
const actions = [
  ['release', /^(?:正式上线|发布到生产|部署到生产|生产部署|上线发布|开通生产权限|授予管理员权限|deploy to prod\b|deploy to production\b)/i],
  ['pricing', /^(?:调整线上售价|线上调价|修改在售价格|修改线上价格|变更实际售价)/],
  ['funds', /^(?:执行退款|发起转账|执行打款|付费投放)/],
  ['irreversible', /^(?:永久删除|清空生产)/],
];
export function classifyScope(scope, title) {
  if (typeof scope !== 'string' || !Object.hasOwn(SCOPES, scope)) fail('INVALID_INPUT','未知决策范围。');
  if (requiresPanelApproval(scope)) return scope;
  return actions.find(([, re]) => re.test(title.trim()))?.[0] || scope;
}

export const APPROVE = '同意这项工作';
export const DECLINE = '暂不执行';
export const PROPOSE = '请总控起草方案';
export const FINDINGS = Object.freeze({
  sources: '资料和报价标清来源、采样日期及适用条件。',
  renewal: '价格对比分开列首购、续费、有效期和权益。',
  reproduce: '修复缺陷时附复现步骤和回归验证结果。',
  mobile: '涉及页面时附手机窄屏与异常状态的验收证据。',
  repeat_work: '重复手工步骤优先复用项目脚本。缺少脚本时由总控单独派发可回滚的自动化改进单，保留负责人复核。',
  handoff: '交接时列出已完成、未解决、负责人和下一步。',
  scope: '开工前核对改动范围，共享接口指定唯一写者。',
  global_rules: '讨论是否调整全局协作规则',
  permissions: '讨论是否改变团队权限',
  model: '讨论是否更换模型或推理预设',
  architecture: '讨论是否调整软件架构',
});
export const SPECIALISTS = Object.freeze([
  'market_research','pricing','fact_check','growth_ops','writer','visual_design',
  'ui_design','qa_review','collector','architecture_review',
]);
const needsOwner = key => Object.hasOwn(SCOPES,key);
const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
export const held = t => ['pending','declined'].includes(t?.approval_state);
export function isGate(row) {
  return /^(task-gate|proposal-gate):/.test(row?.source_key || '');
}

export function requestGate(task, nowIso) {
  return {
    role:'pm', epicId:task.epic_id, source:'mcp_explicit', sourceKey:'task-gate:' + task.id,
    question:'是否同意' + String(SCOPES[task.decision_scope] || task.decision_scope).replace(/（需面板审批）$/,'') + '？' + task.id + ' · ' + task.title,
    options:[APPROVE, DECLINE], nowIso,
    context:['负责岗位 ' + task.assignee_role, '范围 ' + task.file_scope.slice(0,300),
      task.description.slice(0,700), task.acceptance_criteria.slice(0,350)].filter(Boolean).join('\n'),
  };
}

// Called only via the host's decision handler, within the decision's transaction.
export function settleGate(db, row, choice, nowIso) {
  if (row.status !== 'PENDING') fail('INVALID_STATE','决定已处理。');
  const [kind,id] = row.source_key.split(':');
  const task = kind === 'task-gate';
  if (![task ? APPROVE : PROPOSE,DECLINE].includes(choice)) {
    fail('INVALID_INPUT','请用明确的选项拍板，自由回复或忽略不会触发授权。');
  }
  const ok = choice !== DECLINE;
  const result = task
    ? db.prepare("UPDATE tasks SET approval_state=?, version=version+1, updated_at=? WHERE id=? AND approval_state='pending' AND status='PENDING'")
      .run(ok ? 'approved' : 'declined',nowIso,id)
    : db.prepare("UPDATE improvements SET status=?, decided_at=?, reason=? WHERE id=? AND status='OWNER_REVIEW'")
      .run(ok ? 'PLAN_ONLY' : 'DECLINED',nowIso,choice,id);
  if (!result.changes) fail('INVALID_STATE','关联任务或改进提案已变化，请刷新。');
  return {
    taskId: task ? id : null, approved:ok,
    message: id + ' · ' + choice + (task ? (ok ? '。仅限本单原有范围。' : '。请取消或另拟方案。') :
      '。此次决定不授予修改配置、权限、架构或全局规则的权限。'),
  };
}

export function normalizeFindings(value) {
  if (!Array.isArray(value) || value.some(k => typeof k !== 'string' || !Object.hasOwn(FINDINGS,k))) {
    fail('INVALID_INPUT','复盘仅接受预定义问题类别。');
  }
  return [...new Set(value)];
}

// Only adjacent batches in task-completion order count. Late reports cannot
// jump over a gap, and a batch cannot be reused in a second proposal.
export function collectProposals(db, batchId, findings, nowIso) {
  if (!findings.length) return [];
  const center = db.prepare('SELECT rowid FROM retro_batches WHERE id=?').get(batchId).rowid;
  const rows = db.prepare('SELECT rowid,id,completed_at,findings_json FROM retro_batches WHERE rowid BETWEEN ? AND ? ORDER BY rowid')
    .all(center-2,center+2);
  const created = [];
  for (const key of findings) {
    const last = db.prepare('SELECT status,through_batch FROM improvements WHERE category=? ORDER BY through_batch DESC LIMIT 1').get(key);
    if (['ACTIVE','PM_REVIEW','OWNER_REVIEW'].includes(last?.status)) continue;
    for (let i=2; i<rows.length; i++) {
      const window = rows.slice(i-2,i+1);
      if (window[0].rowid <= (last?.through_batch || 0) ||
          window[2].rowid - window[0].rowid !== 2 ||
          !window.every(b => b.completed_at && JSON.parse(b.findings_json).includes(key))) continue;
      const ids = window.map(b=>b.id);
      const proposal = {
        id: 'IMP-' + key + '-' + window[2].id, category:key, suggestion:FINDINGS[key],
        batch_ids:ids, status:needsOwner(key) ? 'OWNER_REVIEW' : 'PM_REVIEW',
      };
      db.prepare('INSERT INTO improvements(id,category,batch_ids_json,through_batch,status,created_at) VALUES (?,?,?,?,?,?)')
        .run(proposal.id,key,JSON.stringify(ids),window[2].rowid,proposal.status,nowIso);
      created.push(proposal);
      break;
    }
  }
  return created;
}

export function reviewImprovement(db, id, verdict, reason, nowIso) {
  const from = verdict === 'revoke' ? 'ACTIVE' : 'PM_REVIEW';
  const states = {adopt:'ACTIVE', dismiss:'DECLINED', revoke:'REVOKED'};
  if (!Object.hasOwn(states,verdict) || !id || typeof reason !== 'string' || !reason.trim()) {
    fail('INVALID_INPUT','请提供提案编号、处理方式和理由。');
  }
  const item = db.prepare('SELECT * FROM improvements WHERE id=?').get(id);
  if (!item || needsOwner(item.category) || item.status !== from) fail('INVALID_STATE','该提案不能由总控执行此操作。');
  db.prepare('UPDATE improvements SET status=?,reason=?,decided_at=? WHERE id=?')
    .run(states[verdict],reason.trim().slice(0,500),nowIso,id);
  return {id, category:item.category, status:states[verdict]};
}

export function improvements(db) {
  return db.prepare("SELECT * FROM improvements WHERE status IN ('PM_REVIEW','OWNER_REVIEW','ACTIVE','PLAN_ONLY') ORDER BY rowid DESC")
    .all().map(({id,category,status,batch_ids_json})=>({
      id,category,status,suggestion:FINDINGS[category],batch_ids:JSON.parse(batch_ids_json),
    }));
}

export function projectChecklist(db) {
  return db.prepare("SELECT category FROM improvements WHERE status='ACTIVE' ORDER BY rowid").all()
    .filter(r=>!needsOwner(r.category)).map(r=>FINDINGS[r.category]).filter(Boolean);
}
