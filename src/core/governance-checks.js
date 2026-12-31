import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectLocation, runImmediateTransaction } from './db.js';
import { held } from './governance.js';
import { isWorkerRole } from './identity.js';

// Advice only. No watcher, new permissions, automatic dispatch or edits to past events.
const reviewRoles = new Set(['retro', 'qa_review', 'qa_audit', 'architecture_review', 'fact_check']);
const reviewRequest = /^(?:请|仅|只|先|本次|负责人|亲自|独立|只读|已经?|完成|\s)*(?:看看|好好看|查看|评审|审核|审查|跨审|复现|核查|核对|检查|确认|排查|验证|分析|诊断|审计|调查|调研|复核|复验|回归复验|终审|评估|讨论|解释|查原因|取证|测试)/;
const reviewResult = /(?:评审|审查|复核|审核|核查|审计|调研|分析)(?:报告|清单|意见|结果)?$|验收(?:报告|清单)$|^(?:仅审|只读$|review[ -]only|read[ -]only)/i;
const implementation = /实施|开发|实现|编码|写代码|编程|修改代码|交付代码|提交代码|制作|改稿|重画|出稿|批量配置|批量修改|批量改|配置变更|修复|落地|调价|调整线上售价|交付设计稿/;
const solo = /(?:总?负责人|总控|\blead\b|\bpm\b)\s*(?:在(?:独立|专用)?分支(?:\s+[\w./-]+)?上?\s*)?(?:本人|亲自|自己|独自|独立|独占|单独|包揽|负责|直接|全程|一人|自行|完成|来){1,5}(?:编码|开发|实现|实施|编写代码|写代码|修改代码|制作|改稿|出稿|批量配置|重画|修复)/i;
const done = /(?:已经?|完成了?)(?:全部|直接|独立|亲自|自行|成功|实现并|开发并|验收并|\s){0,6}(?:完成|编码|实现|开发|实施|修改代码|提交代码|交付|制作|改稿|出稿|批量配置|修复|验收|集成|上线|发布)/;
const notAnAction = /禁止|不(?:得|许|能|要|允许|可|应|代|由|改稿|实施|开发|制作|实现|编码|写代码|做实现)|无需|避免|防止|严禁|未(?:经|完成)|尚未|如果|假设|例如|举例|示例|反例|测试用例|是否|[?？]/;
const scopes = value => Array.isArray(value) ? value : [];
const normalizeBranches = text => String(text || '').replace(/`([\w./-]+)`/g, '$1');

// Keep negation and examples local. A preceding review does not cancel a
// second affirmative action, even when joined by 并 instead of punctuation.
function actionClauses(text) {
  return normalizeBranches(text).split(/[。，,；;\n]/)
    .filter(line => !notAnAction.test(line))
    .flatMap(line => line.split(/(?:并且?|然后|再)(?=已|完成|修复|开发|实现|制作|编码|修改|交付)/))
    .map(line => line.trim()).filter(Boolean);
}

function isReview(text) {
  return reviewRequest.test(text) || reviewResult.test(text);
}

function requestsWork(clause) {
  return !isReview(clause) && implementation.test(clause);
}

// Retain the request before a reference to prior work ("修复已上线页面").
// Only normalize plans: in a delivery message "已完成" is itself evidence.
function currentPlan(epic) {
  const text = [epic.title, epic.goal, epic.arch_spec].join('\n');
  const history = /已经?(?:完成|加载|交付|部署|上线|修复|实现|开发).*?(?=本次|这次|现需|$)/g;
  const subject = /(?:修复|开发|实现|实施|编码)(?=方案|建议|思路|计划|效果|结果|记录|状态)/g;
  return actionClauses(text).map(clause => clause.replace(history, '').replace(subject, ''));
}

const implementationFile = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|s[ac]ss|less|go|py|rb|java|kt|rs|swift|c|cc|cpp|h|hpp|php|cs|sql|sh|ps1|lua|dart|jsonc?|ya?ml|toml|ini|conf|properties|xml|svg|fig|sketch|psd|ai|png|jpe?g|webp|avif|pdf)$/i;

function isImplementationPath(file) {
  if (!implementationFile.test(file)) return false;
  // Captures and reports from a read-only review are not implementation.
  return !/(?:^|\/)(?:screenshots?|evidence|test-results|coverage|review|reports?)(?:\/|[-_.]).*\.(?:png|jpe?g|webp|pdf|json|html)$/i.test(file);
}

function matches(file, patterns) {
  return patterns.some(pattern => {
    if (typeof pattern !== 'string' || !pattern.trim()) return false;
    const glob = pattern.trim().replace(/^\.\//, '');
    return file === glob || file.startsWith(glob.replace(/\/$/, '') + '/') || path.matchesGlob(file, glob);
  });
}

// Only an explicit, standalone owner quote for this Epic can explain a one-off
// exception. It is not an approval and never affects claim, review or release gates.
function exceptionScope(spec) {
  const quote = /^业主原话[：:][ \t]*["“「]?(?:这次|这一次|本次)(?:请你本人制作|由你本人制作|不用团队)[。. ]?["”」]?[。. \t]*$/m;
  if (!quote.test(spec)) return [];
  const range = /^例外范围[：:](.+)$/m.exec(spec);
  return range ? range[1].split(/[,，、]/).map(item => item.trim()).filter(Boolean) : [];
}

function isExecution(t) {
  if (held(t) || t.status === 'CANCELLED' || t.blocked_by?.length) return false;
  if (!isWorkerRole(t.assignee_role) || reviewRoles.has(t.assignee_role)) return false;

  // A submitted implementation is stronger evidence than a word in its
  // title ("只读视图"). Review reports still cannot cover source changes.
  if (t.delivery_kind === 'code' && t.branch_name && t.commit_sha) {
    const scope = scopes(t.file_scope);
    if (scope.some(file => !/\.(?:md|txt|rst)$/i.test(file))) return true;
  }
  const title = actionClauses(t.title);
  const work = title.some(requestsWork);
  const reviewOnly = /^(?:只读(?:审查|核查|复核|评审)|仅审|仅评审|read[ -]only)/i;
  if (!work && (reviewOnly.test(t.description) || title.some(isReview))) return false;
  if (t.delivery_kind === 'code') return true;
  // Non-routine artifact work keeps delivery scrutiny even without a panel gate
  // (product/visual/architecture/global_rules/permissions plus the five red lines).
  const protectedDelivery = (t.approval_state === 'approved' ||
    (t.decision_scope && t.decision_scope !== 'routine')) && scopes(t.evidence?.artifact_refs).length > 0;
  return protectedDelivery || work || ['writer','ui_design','visual_design'].includes(t.assignee_role);
}

function needsCrossReview(task) {
  // Quality gate stays broader than panel approval: architecture, global rules,
  // permissions and high-impact titles still need an independent current-version review.
  const sensitive = (task.decision_scope && task.decision_scope !== 'routine') || /高风险|高影响/.test(task.title);
  if (!sensitive && !task.cross_review_verdict) return false;
  return task.cross_review_verdict !== 'LGTM' || !task.cross_review_by ||
    task.cross_review_by === task.assignee_role ||
    task.claim_history?.some(claim => claim.role === task.cross_review_by);
}

function git(root, args) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const key of ['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE']) delete env[key];
  return execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env,
  });
}

const digest = data => createHash('sha256').update(data).digest('hex');
const baselineKey = id => 'governance_start:' + id;

// Keep only hashes of dirty paths and bytes. A pre-existing dirty file that
// is later committed unchanged is still part of the starting point.
function fingerprint(root, file) {
  const name = path.join(root, file);
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (!stat) return 'deleted';
  if (!stat.isFile() || fs.realpathSync(name) !== name) return null;
  if (stat.size > 8 * 1024 * 1024) return stat.size + '/' + stat.mtimeMs;
  return digest(fs.readFileSync(name));
}

function sample(projectId, role, root) {
  const loc = resolveProjectLocation(root);
  if (loc.projectId !== projectId || loc.worktreeRoot !== root || !loc.gitCommonDir ||
      fs.readFileSync(path.join(root, '.agent-role'), 'utf8').trim() !== role) return null;
  const head = git(root, ['rev-parse', '--verify', 'HEAD']).trim();
  const status = git(root, ['status', '--porcelain=v1', '--no-renames', '-z', '-uall', '--ignore-submodules=all']);
  const dirty = new Map();
  for (const line of status.split('\0')) {
    const file = line.slice(3);
    if (isImplementationPath(file)) dirty.set(file, fingerprint(root, file));
  }
  return { root, head, dirty, branch: loc.branch };
}

export function captureStart(projectId, worktrees, now, source = 'creation') {
  const start = {};
  for (const role of ['lead','pm']) {
    const root = worktrees?.[role];
    if (!root) continue;
    try {
      const current = sample(projectId, role, root);
      if (current) start[role] = {
        tree: digest(root), head: current.head, source, observed_at: now,
        dirty: Object.fromEntries([...current.dirty].map(([file, hash]) => [digest(file), hash])),
      };
    } catch { /* Missing Git evidence is not a reason to refuse a request. */ }
  }
  return start;
}

export function saveStart(db, id, start, now) {
  db.prepare('INSERT INTO meta(key,value,updated_at) VALUES(?,?,?)')
    .run(baselineKey(id), JSON.stringify(start), now);
}

// Only an authenticated status refresh or a foreground board sweep may establish
// an observation. Never rewrite an existing role's baseline or synthesize events.
export function observeMissingStarts(db, projectId, worktrees, now, epicId) {
  const roots = {};
  const profiles = db.prepare("SELECT role,enabled,worktree_path FROM member_profiles WHERE role IN ('lead','pm')").all();
  for (const role of ['lead','pm']) {
    const member = profiles.find(p => p.role === role);
    const root = worktrees?.[role];
    if (root && (!member || (member.enabled && member.worktree_path === root))) roots[role] = root;
  }
  const rows = db.prepare("SELECT id FROM epics WHERE status NOT IN ('APPROVED','ARCHIVED') AND (? IS NULL OR id=?)").all(epicId, epicId);
  const pending = [];
  const missing = {};
  const lookup = db.prepare('SELECT value FROM meta WHERE key=?');
  for (const { id } of rows) {
    const key = baselineKey(id);
    const previous = lookup.get(key)?.value;
    let start;
    try { start = JSON.parse(previous ?? '{}'); } catch { continue; }
    if (!start || typeof start !== 'object' || Array.isArray(start)) continue;
    const roles = Object.keys(roots).filter(role => !Object.hasOwn(start, role));
    for (const role of roles) missing[role] = roots[role];
    if (roles.length) pending.push({ key, previous, start, roles });
  }
  if (!pending.length) return;
  const observed = captureStart(projectId, missing, now, 'first_observation');
  if (!Object.keys(observed).length) return;
  runImmediateTransaction(db, tx => {
    const save = tx.prepare("INSERT INTO meta(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE meta.value=?");
    for (const { key, previous, start, roles } of pending) {
      if (!roles.some(role => observed[role])) continue;
      for (const role of roles) if (observed[role]) start[role] = observed[role];
      save.run(key, JSON.stringify(start), now, previous ?? null);
    }
  });
}

function changedFiles(start, current) {
  const files = new Map(current.dirty);
  if (start.head !== current.head) {
    const changed = git(current.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--name-only', '-z', start.head, current.head, '--']);
    for (const file of changed.split('\0')) {
      if (isImplementationPath(file) && !files.has(file)) files.set(file, fingerprint(current.root, file));
    }
  }
  return [...files].filter(([file, hash]) => hash && hash !== start.dirty[digest(file)]).map(([file]) => file);
}

// Compare the actual content with approved worker commits. A merge SHA alone
// cannot excuse extra paths or amendments made in the PM tree.
function uncovered(current, files, tasks) {
  const remaining = new Set(files);
  for (const t of tasks) {
    if (!['APPROVED','MERGED'].includes(t.status)) continue;
    const candidates = [...remaining].filter(file => !t.file_scope.length || matches(file, t.file_scope));
    if (!candidates.length) continue;
    if (t.delivery_kind === 'artifact') {
      for (const file of candidates) {
        if (matches(file, t.file_scope) || scopes(t.evidence?.artifact_refs).includes(file)) remaining.delete(file);
      }
    } else if (/^[a-f0-9]{7,40}$/i.test(t.commit_sha)) {
      try {
        const diff = git(current.root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
          '--name-only', '-z', t.commit_sha, '--', ...candidates]);
        const different = new Set(diff.split('\0'));
        for (const file of candidates) {
          if (!different.has(file) && !current.dirty.has(file)) remaining.delete(file);
        }
      } catch { /* An unavailable candidate cannot establish a clean integration. */ }
    }
  }
  return [...remaining];
}

function latestReport(db, id) {
  const row = db.prepare("SELECT payload_json FROM events WHERE epic_id=? AND event_type='ROLE_NOTIFY_REQUESTED' AND actor_role IN ('lead','pm') ORDER BY id DESC LIMIT 1").get(id);
  if (!row) return '';
  try { return JSON.parse(row.payload_json)?.message || ''; } catch { return ''; }
}

const remedy = '按最新业主决定暂停冲突写入、保留成果，交总控核实范围，正式派执行单，核对交付版本并独立验收后再终审。';

function checkDelivery(epic, tasks, exception, message, finalizing, add) {
  const plan = currentPlan(epic);
  const soloPlan = plan.some(line => solo.test(line));
  if (soloPlan && !exception.length && !tasks.length) {
    add('SOLO_PLAN', '立项指定负责人或总控独自实施。' + remedy);
  }

  const workGoal = plan.some(requestsWork);
  const deliveryClaims = actionClauses(message).filter(line => done.test(line) && !isReview(line));
  const delivery = deliveryClaims.length > 0;
  const claimsWork = delivery && (deliveryClaims.some(requestsWork) || workGoal || soloPlan);
  const reviewPlan = !workGoal && plan.some(isReview);
  const finalSha = epic.final_commit_sha;
  const ready = finalizing || epic.status === 'READY_FOR_LEAD';
  const delivered = tasks.some(t => ['IN_REVIEW','APPROVED','MERGED'].includes(t.status) &&
    (!finalSha || t.delivery_kind === 'code'));
  if (!exception.length && !delivered) {
    if (claimsWork || (finalSha && !reviewPlan)) {
      add('NO_EXECUTION', '已有实施交付声明或最终提交号，缺少对应的执行岗交付。只读审查单不能代替实施单。' + remedy);
    } else if (ready && workGoal) {
      add('MISSING_TASK', '目标包含实施，终审前尚无对应的执行岗交付。' + remedy);
    }
  }
  for (const t of tasks) {
    if (['IN_REVIEW','APPROVED','MERGED'].includes(t.status) && needsCrossReview(t)) {
      const step = t.status === 'IN_REVIEW'
        ? '请从未认领此单的执行岗核对本次交付并用 task_review 提交结论，通过后再由总控独验。'
        : '请暂停报完成，按原审批安排从未认领此单的独立岗复核该版本，由总控重新核验。';
      add('CROSS_REVIEW', '当前版本缺独立跨审通过记录。' + step, t.id);
    }
    if ((ready || delivery || finalSha) && (t.status !== 'MERGED' || !t.review_notes?.trim())) {
      add('PM_REVIEW', '尚缺总控独验或集成记录。请核对当前版本，完成 pm_gate 和 task_merge 后再报完成。', t.id);
    }
  }
}

function worktreeChecks(db) {
  const projectId = db.prepare("SELECT value FROM meta WHERE key='project_id'").get()?.value;
  const profiles = db.prepare("SELECT role,enabled,worktree_path FROM member_profiles WHERE role IN ('lead','pm')").all();
  // Legacy script worktrees register by heartbeat before a profile is created.
  for (const hb of db.prepare("SELECT role,worktree_path FROM heartbeats WHERE role IN ('lead','pm')").all()) {
    if (!profiles.some(p => p.role === hb.role)) profiles.push({ ...hb, enabled: true });
  }
  const open = db.prepare("SELECT id,integration_branch,arch_spec FROM epics WHERE status NOT IN ('ARCHIVED','APPROVED')").all();
  const samples = new Map();
  return (epic, tasks, exception, add) => {
    const row = db.prepare('SELECT value FROM meta WHERE key=?').get(baselineKey(epic.id));
    if (!row) return;
    let start;
    try { start = JSON.parse(row.value); } catch { return; }
    for (const { role, enabled, worktree_path: root } of profiles) {
      if (!enabled || !root || start?.[role]?.tree !== digest(root)) continue;
      try {
        if (!samples.has(role)) samples.set(role, sample(projectId, role, root));
        const current = samples.get(role);
        if (!current) continue;
        if (open.length > 1) {
          const candidates = open.filter(e => current.branch === e.integration_branch ||
            current.branch?.toUpperCase().match(/EPIC-\d+/)?.[0] === e.id ||
            normalizeBranches(e.arch_spec).match(/(?:独立|专用)分支\s+([\w./-]+)/)?.[1] === current.branch);
          if (candidates.length !== 1 || candidates[0].id !== epic.id) continue;
        }
        const files = changedFiles(start[role], current).filter(file =>
          role !== epic.created_by || !matches(file, exception));
        const extra = uncovered(current, files, tasks);
        if (!extra.length) continue;
        const listed = extra.slice(0, 3).map(f => f.slice(0, 100)).join('、');
        const since = start[role].source === 'first_observation' ? '首次可信观察' : '立项';
        add('UNASSIGNED_CHANGE', role + ' 工作区自' + since + '后新增差异（' + listed + '，共 ' + extra.length +
          ' 项），缺少匹配的已审执行版本，作者及归属待核。' + remedy);
      } catch {
        add('CHECK_UNAVAILABLE', role + ' 工作区差异暂不可核实。请检查绑定和 Git 基线，人工核对本次改动。');
      }
    }
  };
}

// Each snapshot recomputes the same keyed notices. They never enter the outbox.
export function governanceWarnings(db, epics, tasks, { inspectTrees = false, report, finalizing = false } = {}) {
  const warnings = [];
  const active = epics.filter(e => !['ARCHIVED','APPROVED'].includes(e.status));
  if (!active.length) return warnings;
  const checkTrees = inspectTrees ? worktreeChecks(db) : null;
  for (const epic of active) {
    const add = (code, message, taskId = null) => warnings.push({ epic_id: epic.id, task_id: taskId, code, message });
    const exception = exceptionScope(epic.arch_spec);
    const executing = tasks.filter(t => t.epic_id === epic.id && isExecution(t));
    checkDelivery(epic, executing, exception, report ?? latestReport(db, epic.id), finalizing, add);
    checkTrees?.(epic, executing, exception, add);
  }
  return warnings;
}
