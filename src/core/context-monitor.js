import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Zero-intrusion Read-Only Session & Runtime Anomaly Inspector.
 *
 * Engineering invariants:
 * - ZERO `console.log` calls (Stdio MCP zero-pollution rule).
 * - Strictly READ-ONLY access to Orca's `agent-session-domain.db` (`{ readOnly: true }`).
 * - Exact `orcaSessionId -> Antigravity conversationId` lookup (NEVER guesses brain dirs).
 * - Efficient tail-read of `transcript.jsonl` to read latest `PLANNER_RESPONSE` token usage
 *   (`input_tokens + cache_read_tokens`) purely for read-only display.
 * - Graceful degradation on any missing DB/file/IO error (NEVER throws to block dispatch).
 */

export const GOVERNANCE_ROLES = Object.freeze(new Set(['lead', 'pm']));

export function isGovernanceRole(role) {
  return GOVERNANCE_ROLES.has(String(role || '').trim().toLowerCase());
}

export function getOrcaUserDataPath(env = process.env) {
  const fromEnv = env?.ORCA_USER_DATA_PATH ? String(env.ORCA_USER_DATA_PATH).trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca');
  }
  if (process.platform === 'win32') {
    return path.join(env?.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca');
  }
  return path.join(env?.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca');
}

export function getOrcaAgentSessionDbPath(env = process.env) {
  return path.join(getOrcaUserDataPath(env), 'agent-session-domain.db');
}

function canonSafe(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function canonicalChatId(value) {
  return String(value || '').trim().replace(/^(?:orca_session_id:|structured-agent-session-)/, '').trim();
}

// A provider switch can commit before a new native conversation has been created.
// Never resume, bill context to, or delete a previous provider's handle in that gap.
export function hydrateOrcaSessionRow(row) {
  if (!row) return null;
  const rec = parseJsonSafe(row.record_json, {}) || {};
  const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : [];
  const lastLink = chain.length > 0 ? chain[chain.length - 1] : null;
  const handle = lastLink?.handle || {};
  const handleAgent = String(handle.agent || handle.provider || '').toLowerCase();
  const provider = String(rec.provider || handleAgent).trim().toLowerCase();
  const switchFence = Number(rec.providerSwitchedAtFence ?? -1);
  const staleHandle = (provider && handleAgent && provider !== handleAgent) ||
    (switchFence >= 0 && lastLink?.mintedAtFence != null && lastLink.mintedAtFence <= switchFence);
  const nativeId = staleHandle ? null :
    handle.nativeId || handle.sessionId || handle.threadId || row.adopted_native_id || null;
  const staged = rec.stagedTargetSelection;
  const target = staged?.agent ? {
    agent: String(staged.agent).trim().toLowerCase(),
    model: String(staged.options?.model || ''),
    effort: String(staged.options?.effort || ''),
  } : null;
  const workspaceId = rec?.location?.workspaceId || null;
  let workspacePath = null;
  if (typeof workspaceId === 'string' && workspaceId.includes('::')) {
    workspacePath = workspaceId.slice(workspaceId.indexOf('::') + 2);
  }
  const accountHomePath = rec?.accountHome?.path || rec?.launchedAccount?.accountHome?.path || null;
  const createdAtMs = Number(rec.createdAt || 0) || null;
  const updatedAtMs = Number(rec.updatedAt || 0) || null;
  const lastActivityAtMs = Number(row.last_activity_at || 0) || updatedAtMs || createdAtMs || null;

  return {
    session_id: row.session_id,
    adopted_native_id: nativeId ? String(nativeId) : null,
    provider: provider || null,
    staged_target: target,
    boundary_fence: Math.max(switchFence, Number(rec.providerContextBoundary?.afterFence ?? -1)),
    boundary_ms: Number(rec.providerContextBoundary?.clearedAt || 0),
    account_home: accountHomePath,
    model: rec?.options?.model ? String(rec.options.model) : '',
    effort: rec?.options?.effort ? String(rec.options.effort) : '',
    title: rec.conversationName ? String(rec.conversationName) : '',
    workspace_id: workspaceId,
    workspace_path: workspacePath,
    tab_id: row.tab_id || null,
    tab_open: Boolean(row.tab_id),
    created_at_ms: createdAtMs,
    updated_at_ms: updatedAtMs,
    last_activity_at_ms: lastActivityAtMs,
    created_at: createdAtMs ? new Date(createdAtMs).toISOString() : null,
    updated_at: updatedAtMs ? new Date(updatedAtMs).toISOString() : null,
    last_activity_at: lastActivityAtMs ? new Date(lastActivityAtMs).toISOString() : null,
  };
}

function withReadOnlyOrcaSessionDb(orcaDbPath, fn) {
  if (!orcaDbPath || !fs.existsSync(orcaDbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(orcaDbPath, { readOnly: true });
    return fn(db);
  } catch {
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Looks up exact Orca session metadata (including `orcaSessionId -> adopted_native_id` mapping)
 * directly from Orca's internal `agent-session-domain.db` in strictly read-only mode.
 */
export function lookupOrcaSessionRecord(orcaSessionId, { orcaDbPath = null, env = process.env } = {}) {
  const cleanId = canonicalChatId(orcaSessionId);
  if (!cleanId) return null;
  return readOrcaChat(cleanId, { orcaDbPath, env, delivery: false })?.record ?? null;
}

// A successful query with no matching row confirms deletion. A failed
// read must instead defer delivery until Orca's inventory is available.
export function readOrcaChat(cleanId, { orcaDbPath = null, env = process.env, delivery = true, verifiedPm = false } = {}) {
  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);
  return withReadOnlyOrcaSessionDb(dbPath, (db) => {
    const rows = db
      .prepare(
        `SELECT r.session_id, r.adopted_native_id, r.record_json,
                t.tab_id, j.last_activity_at
         FROM agent_session_records r
         LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
         LEFT JOIN journal_chat_state j ON j.session_id = r.session_id
         WHERE r.session_id = ?
         LIMIT 2`
      )
      .all(cleanId);
    if (delivery && rows.length > 1) return null; // ambiguous open tabs are not proof of closure
    if (verifiedPm && rows.length && !validPmRecord(rows[0], parseJsonSafe(rows[0].record_json))) return null;
    const record = hydrateOrcaSessionRow(rows[0]);
    // The display timestamp may fall back to a metadata edit. Only the
    // journal can establish subsequent activity on the conversation.
    if (delivery && record) record.journal_activity_ms = Number(rows[0].last_activity_at || 0);
    return { record };
  });
}

/**
 * Resolves either an Orca `session_id` OR a provider `adopted_native_id` (which Orca's
 * `agents.list` host RPC returns in `.sessionId`) to the canonical Orca session record.
 * Prevents phantom duplicate entries where the same chat appears twice under both IDs!
 */
export function lookupOrcaSessionByIdOrNativeId(
  idOrNativeId,
  { orcaDbPath = null, env = process.env } = {}
) {
  const cleanId = canonicalChatId(idOrNativeId);
  if (!cleanId) return null;
  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);
  return withReadOnlyOrcaSessionDb(dbPath, (db) => {
    const row = db
      .prepare(
        `SELECT r.session_id, r.adopted_native_id, r.record_json,
                t.tab_id, j.last_activity_at
         FROM agent_session_records r
         LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
         LEFT JOIN journal_chat_state j ON j.session_id = r.session_id
         WHERE r.session_id = ? OR r.adopted_native_id = ?
         ORDER BY (r.session_id = ?) DESC, (t.tab_id IS NOT NULL) DESC, COALESCE(j.last_activity_at, 0) DESC
         LIMIT 1`
      )
      .get(cleanId, cleanId, cleanId);
    const record = hydrateOrcaSessionRow(row);
    return record?.session_id === cleanId || record?.adopted_native_id === cleanId ? record : null;
  });
}

// Older Orca records omit the embedded ID or workspaceKind. An explicit
// contradiction is never legacy evidence, even for an already auto-bound PM.
function validPmRecord(row, data) {
  const location = data?.location;
  const sameId = value => canonicalChatId(value) === row.session_id;
  if (!location || data.stagedTargetSelection) return false;
  return (!Object.hasOwn(data,'sessionId') || sameId(data.sessionId)) &&
    (!Object.hasOwn(data,'orcaSessionId') || sameId(data.orcaSessionId)) &&
    (!Object.hasOwn(location,'workspaceKind') || location.workspaceKind === 'git-worktree') &&
    (!location.kind || ['git-worktree','worktree','git'].includes(location.kind)) &&
    (!location.worktreeId || location.worktreeId === location.workspaceId) &&
    (!data.kind || ['chat','structured'].includes(data.kind)) &&
    [data.hostId,data.executionHostId,location.hostId,location.executionHostId]
      .every(id => id == null || id === 'local');
}

// Discovery must see every open tab, including duplicate panes and tabs that
// have not finished attaching. The history picker is intentionally paginated.
export function openOrcaChatTabs(env = process.env) {
  return withReadOnlyOrcaSessionDb(getOrcaAgentSessionDbPath(env), db => {
    const rows = db.prepare(`SELECT t.session_id, t.tab_id, r.record_json, r.adopted_native_id,
        j.last_activity_at FROM agent_session_tabs t
        LEFT JOIN agent_session_records r ON r.session_id=t.session_id
        LEFT JOIN journal_chat_state j ON j.session_id=t.session_id`).all();
    return rows.map(row => {
      const data = parseJsonSafe(row.record_json, null);
      const record = hydrateOrcaSessionRow(row);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Incomplete tab');
      // Every explicit embedded ID must name this same conversation. Never
      // discard an orcaSessionId or accept a prefixed/native alias of another.
      const declared = [];
      for (const key of ['sessionId','orcaSessionId']) {
        if (!Object.hasOwn(data, key) || data[key] == null) continue;
        const id = canonicalChatId(data[key]);
        if (!id || id !== record.session_id) throw new Error('Inconsistent tab');
        declared.push(id);
      }
      // A folder has no Git path. Keep its IDs for collision checks, but
      // never let an unrelated, well-formed folder hide a Git conversation.
      const location = data.location;
      const folder = /^folder:[^\s]/.test(record.workspace_id) && !record.workspace_id.includes('::') &&
        (!location?.kind || location.kind === 'folder') &&
        (!Object.hasOwn(location || {},'workspaceKind') || location.workspaceKind === 'folder') &&
        !location?.worktreeId;
      if (!record.tab_open || !record.session_id || record.session_id !== canonicalChatId(record.session_id) ||
          (!folder && (!record.workspace_path || !path.isAbsolute(record.workspace_path)))) {
        throw new Error('Incomplete tab');
      }
      return { ...record, physical: folder ? null : canonSafe(record.workspace_path),
        eligible: !folder && validPmRecord(row,data), declaredId: declared[0] || null,
        declaredIds: [...new Set(declared)],
        journal_activity_ms: Number(row.last_activity_at || 0) };
    });
  });
}

/**
 * Batch lookup of Orca session records in one single read-only DB open (fast for board snapshots).
 */
export function lookupOrcaSessionRecordsBatch(sessionIds, { orcaDbPath = null, env = process.env } = {}) {
  const cleanIds = [...new Set((sessionIds || []).map(canonicalChatId).filter(Boolean))];
  const map = new Map();
  if (cleanIds.length === 0) return map;
  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);
  withReadOnlyOrcaSessionDb(dbPath, (db) => {
    const placeholders = cleanIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT r.session_id, r.adopted_native_id, r.record_json,
                t.tab_id, j.last_activity_at
         FROM agent_session_records r
         LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
         LEFT JOIN journal_chat_state j ON j.session_id = r.session_id
         WHERE r.session_id IN (${placeholders})`
      )
      .all(...cleanIds);
    for (const row of rows) {
      const hydrated = hydrateOrcaSessionRow(row);
      if (hydrated) map.set(hydrated.session_id, hydrated);
    }
  });
  return map;
}

/**
 * Batch reads the latest visible journal item per Orca session (strictly read-only) so we can
 * detect provider quota/capacity/auth/runtime errors even when Orca settles the chat back to `done`.
 * Gracefully returns an empty Map when `journal_items` is absent (e.g. older Orca or mock DBs).
 */
export function lookupOrcaSessionTailStateBatch(
  sessionIds,
  { orcaDbPath = null, env = process.env } = {}
) {
  const cleanIds = [...new Set((sessionIds || []).map(canonicalChatId).filter(Boolean))];
  const map = new Map();
  if (cleanIds.length === 0) return map;
  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);
  withReadOnlyOrcaSessionDb(dbPath, (db) => {
    const hasTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'journal_items' LIMIT 1`)
      .get();
    if (!hasTable) return;
    const cols = new Set(db.prepare('PRAGMA table_info(journal_items)').all().map((r) => r.name));
    const clearCheck = cols.has('context_clear')
      ? 'OR context_clear = 1' : '';
    const stmt = db.prepare(
      `SELECT kind, message_role, signed_out, queue_failed_outcome, payload_json,
              ${cols.has('owner_fence') ? 'owner_fence' : 'NULL'} AS owner_fence,
              ${cols.has('context_clear') ? 'context_clear' : '0'} AS context_clear
       FROM journal_items
       WHERE session_id = ? AND hidden = 0
         AND (
           message_role = 'assistant'
           OR kind = 'error'
           OR signed_out = 1
           OR queue_failed_outcome IS NOT NULL
           ${clearCheck}
         )
       ORDER BY ordinal DESC, sequence DESC
       LIMIT 1`
    );
    for (const sid of cleanIds) {
      try {
        const row = stmt.get(sid);
        if (!row) continue;
        const payload = parseJsonSafe(row.payload_json, {}) || {};
        const body = payload.body || {};
        let text = '';
        if (Array.isArray(body.blocks)) {
          text = body.blocks
            .map((b) => (typeof b?.text === 'string' ? b.text : typeof b?.message === 'string' ? b.message : ''))
            .filter(Boolean)
            .join('\n')
            .trim();
        } else if (typeof body.text === 'string') {
          text = body.text.trim();
        } else if (typeof body.message === 'string') {
          text = body.message.trim();
        } else if (typeof payload.error === 'string') {
          text = payload.error.trim();
        }
        map.set(sid, {
          session_id: sid,
          owner_fence: row.owner_fence,
          context_clear: Boolean(row.context_clear),
          kind: row.kind || body.kind || null,
          message_role: row.message_role || body.role || null,
          signed_out: Boolean(row.signed_out),
          queue_failed_outcome: row.queue_failed_outcome ? String(row.queue_failed_outcome) : null,
          text,
          observed_at_ms: Number(payload.observedAt || 0) || null,
        });
      } catch {
        // ignore single-session read failure
      }
    }
  });
  return map;
}

/**
 * Classifies whether a session's latest settled turn ended in a provider runtime failure
 * (model quota/capacity limit, rate limit, auth expiry, context overflow, or API error)
 * rather than normal task completion. Auto-clears the instant `state === 'working'`.
 */
export function detectSessionRuntimeAnomaly({
  state = 'done',
  lastAssistantMessage = '',
  tailItem = null,
  updatedAtMs = null,
} = {}) {
  const normState = String(state || '').trim().toLowerCase();
  if (normState === 'working') {
    return {
      has_error: false,
      code: null,
      badge: null,
      title: null,
      message: '',
      reset_in: null,
      observed_at_ms: null,
    };
  }

  const tailText = String(tailItem?.text || '').trim();
  const msgText = String(lastAssistantMessage || '').trim();
  const rawText = tailText || msgText;
  const cleanText = rawText.replace(/\s+/g, ' ').trim();
  const observedMs = Number(tailItem?.observed_at_ms || updatedAtMs || 0) || null;
  const isStructuredErr = Boolean(
    tailItem?.signed_out ||
      tailItem?.queue_failed_outcome ||
      String(tailItem?.kind || '').toLowerCase() === 'error'
  );
  const startsWithErrorGlyph =
    /^(?:[⚠⚠️❌❗]|Error\b|API Error\b|Rate limit|Quota\b|Third-party quota|You(?:'ve| have)\s+hit\s+your|Usage\s+limit|Credit\s+balance|Model\s+capacity|Resource[_\s]?exhausted|Overloaded|Invalid\s+API\s+key|Prompt\s+is\s+too\s+long|HTTP\s*(?:401|403|429|500|502|503|529)|\b(?:401|403|429|500|502|503|529)\b)/i.test(
      cleanText
    );

  // False-positive guard: a normal assistant narrative/diagnostic report (e.g. Lead explaining
  // why another role hit quota, or a dev reporting they fixed rate-limit handling) is NOT a
  // runtime failure of THIS session unless Orca marked it as a structured error or it begins
  // directly with a provider error banner!
  const looksLikeAssistantReport =
    /(?:查到了|不是\s*Team-Hub|唤醒后|目前(?:完好)?停留在|你选(?:下面|以下)|改派给|已(?:完成|提交|合并|核对|修复|实现|更新|验收)|测试(?:全部)?通过|下一步|请你拍板|方案\s*[A1]|(?:\bEPIC-\d+|\bTASK-\d+))/i.test(
      cleanText
    ) || /(?:^|\n)\s*(?:[-*•>]|#+\s|\d+\.\s)/.test(rawText);

  if (
    !isStructuredErr &&
    !startsWithErrorGlyph &&
    (cleanText.length > 280 || looksLikeAssistantReport)
  ) {
    return {
      has_error: false,
      code: null,
      badge: null,
      title: null,
      message: '',
      reset_in: null,
      observed_at_ms: observedMs,
    };
  }

  const resetMatch = cleanText.match(/resets?\s+in\s+([0-9]+[dhms](?:[0-9]+[dhms])*)/i);
  const resetIn = resetMatch ? resetMatch[1] : null;

  const quotaRe =
    /(?:third-party\s+quota\s+reached|quota\s+(?:reached|exceeded|exhausted)|resource_exhausted|insufficient_quota|credit\s+balance\s+is\s+too\s+low|usage\s+limit\s+reached|hit\s+your\s+(?:usage\s+)?limit|capacity\s+(?:reached|exceeded|limit)|model\s+capacity|rate[_\s-]?limit(?:ed|_error|_exceeded)?|overloaded(?:_error)?|too\s+many\s+requests|http\s*429|\b429\b.*(?:quota|limit|rate|capacity)|额度(?:已)?(?:耗尽|用尽|上限)|配额(?:不足|已满|超限)|模型容量上限|触发限流)/i;
  if (quotaRe.test(cleanText)) {
    return {
      has_error: true,
      code: 'quota_exhausted',
      badge: '🚨 额度上限',
      title: resetIn ? `模型额度/容量已达上限（${resetIn} 后重置）` : '模型额度/容量已达上限',
      message: cleanText.slice(0, 260),
      reset_in: resetIn,
      observed_at_ms: observedMs,
    };
  }

  const authRe =
    /(?:invalid_api_key|invalid\s+api\s+key|authentication_error|unauthenticated|unauthorized|token\s+expired|please\s+sign\s+in|re-?authenticate|api\s*key.*(?:invalid|expired|missing)|http\s*401|登录已过期|鉴权失败|未登录)/i;
  if (tailItem?.signed_out || authRe.test(cleanText)) {
    return {
      has_error: true,
      code: 'auth_expired',
      badge: '🚨 鉴权失效',
      title: '账号登录或 API 鉴权已失效',
      message: cleanText.slice(0, 260) || 'Orca 检测到该对话会话已登出（signed_out）。',
      reset_in: null,
      observed_at_ms: observedMs,
    };
  }

  const ctxOverflowRe =
    /(?:context\s+length\s+exceeded|maximum\s+context\s+length|exceeds\s+the\s+context\s+window|prompt\s+is\s+too\s+long|input\s+token\s+count\s+exceeds|上下文长度超限|超出最大上下文)/i;
  if (ctxOverflowRe.test(cleanText)) {
    return {
      has_error: true,
      code: 'context_overflow',
      badge: '🚨 上下文爆窗',
      title: '上下文超出模型上限导致中断',
      message: cleanText.slice(0, 260),
      reset_in: null,
      observed_at_ms: observedMs,
    };
  }

  const providerErrRe =
    /(?:internal\s+server\s+error|service\s+unavailable|bad\s+gateway|gateway\s+timeout|http\s*(?:500|502|503|529)|econnrefused|etimedout|model\s+not\s+found|invalid\s+model|api\s+error|request\s+failed|upstream\s+error)/i;
  if (
    isStructuredErr ||
    (startsWithErrorGlyph && (providerErrRe.test(cleanText) || cleanText.startsWith('⚠')))
  ) {
    return {
      has_error: true,
      code: 'provider_error',
      badge: '🚨 模型异常',
      title: '模型调用异常导致任务停住',
      message: cleanText.slice(0, 260) || `异常状态：${tailItem?.queue_failed_outcome || 'provider_error'}`,
      reset_in: resetIn,
      observed_at_ms: observedMs,
    };
  }

  return {
    has_error: false,
    code: null,
    badge: null,
    title: null,
    message: '',
    reset_in: null,
    observed_at_ms: observedMs,
  };
}

/**
 * Lists Orca Chat sessions associated with a given worktree directory (newest first),
 * strictly read-only. Used by the panel's "绑定主会话" session picker.
 */
export function listOrcaWorkspaceSessionRecords(
  worktreePath,
  { orcaDbPath = null, env = process.env, limit = 25 } = {}
) {
  if (!worktreePath) return [];
  const targetReal = canonSafe(worktreePath);
  const targetRaw = path.resolve(worktreePath);
  const dbPath = orcaDbPath || getOrcaAgentSessionDbPath(env);

  const rows =
    withReadOnlyOrcaSessionDb(dbPath, (db) => {
      const baseRaw = path.basename(targetRaw);
      const baseReal = path.basename(targetReal);
      const patRaw = `%::%/${baseRaw}`;
      const patReal = `%::%/${baseReal}`;
      const patFull = `%${targetRaw}%`;
      return db
        .prepare(
          `SELECT r.session_id, r.adopted_native_id, r.record_json,
                  t.tab_id, j.last_activity_at
           FROM agent_session_records r
           LEFT JOIN agent_session_tabs t ON t.session_id = r.session_id
           LEFT JOIN journal_chat_state j ON j.session_id = r.session_id
           WHERE json_extract(r.record_json, '$.location.workspaceId') LIKE ?
              OR json_extract(r.record_json, '$.location.workspaceId') LIKE ?
              OR r.record_json LIKE ?
           GROUP BY r.session_id
           ORDER BY (t.tab_id IS NOT NULL) DESC,
                    COALESCE(j.last_activity_at, CAST(json_extract(r.record_json, '$.updatedAt') AS INTEGER), 0) DESC
           LIMIT 200`
        )
        .all(patRaw, patReal, patFull);
    }) || [];

  const matched = [];
  for (const row of rows) {
    const h = hydrateOrcaSessionRow(row);
    if (!h || !h.workspace_path) continue;
    const rowCanon = canonSafe(h.workspace_path);
    if (rowCanon === targetReal || path.resolve(h.workspace_path) === targetRaw) {
      matched.push(h);
      if (matched.length >= limit) break;
    }
  }
  return matched;
}

/**
 * Resolves the exact Antigravity transcript path for a known `conversationId`.
 * NEVER guesses directories when `conversationId` is absent.
 */
export function getAntigravityTranscriptPath(conversationId, { accountHome = null, env = process.env } = {}) {
  const cleanId = String(conversationId || '').trim();
  if (!cleanId || cleanId.includes('..') || cleanId.includes('/') || cleanId.includes('\\')) {
    return null;
  }
  const geminiRoot =
    (accountHome && String(accountHome).trim()) ||
    (env?.GEMINI_HOME && String(env.GEMINI_HOME).trim()) ||
    path.join(os.homedir(), '.gemini');
  return path.join(
    geminiRoot,
    'antigravity-cli',
    'brain',
    cleanId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
}

/**
 * Efficiently reads the latest `PLANNER_RESPONSE` entry from an Antigravity `transcript.jsonl`
 * by scanning bounded chunks from EOF backwards (handles multi-megabyte transcripts in <5ms).
 * Computes `total_tokens = input_tokens + cache_read_tokens`.
 */
export function readAntigravityTranscriptUsage(
  conversationId,
  { accountHome = null, transcriptPath = null, env = process.env } = {}
) {
  const filePath = transcriptPath || getAntigravityTranscriptPath(conversationId, { accountHome, env });
  if (!filePath) {
    return { available: false, reason: 'missing_conversation_id', transcript_path: null };
  }
  try {
    if (!fs.existsSync(filePath)) {
      return { available: false, reason: 'transcript_not_found', transcript_path: filePath };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return { available: false, reason: 'transcript_empty', transcript_path: filePath };
    }

    // Read tail chunks progressively: 512 KiB -> 2 MiB -> 8 MiB -> full file (cap 32 MiB)
    const windowSizes = [512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024, Math.min(stat.size, 32 * 1024 * 1024)];
    const fd = fs.openSync(filePath, 'r');
    try {
      let prevWin = 0;
      for (const rawWin of windowSizes) {
        const win = Math.min(stat.size, rawWin);
        if (win <= prevWin && prevWin > 0) break;
        prevWin = win;

        const startPos = stat.size - win;
        const buf = Buffer.allocUnsafe(win);
        const bytesRead = fs.readSync(fd, buf, 0, win, startPos);
        const text = buf.toString('utf8', 0, bytesRead);
        const lines = text.split('\n');

        // If we started mid-file, drop the potentially partial first line
        const firstIdx = startPos > 0 ? 1 : 0;
        for (let i = lines.length - 1; i >= firstIdx; i -= 1) {
          const line = lines[i].trim();
          if (!line || !line.includes('PLANNER_RESPONSE')) continue;
          const obj = parseJsonSafe(line, null);
          if (!obj || obj.type !== 'PLANNER_RESPONSE') continue;
          const hasTokenField =
            typeof obj.input_tokens === 'number' || typeof obj.cache_read_tokens === 'number';
          if (!hasTokenField) continue;

          const inputTokens = Number(obj.input_tokens || 0);
          const cacheReadTokens = Number(obj.cache_read_tokens || 0);
          const totalTokens = Math.max(0, inputTokens + cacheReadTokens);
          return {
            available: true,
            conversation_id: conversationId || null,
            transcript_path: filePath,
            input_tokens: inputTokens,
            cache_read_tokens: cacheReadTokens,
            output_tokens: Number(obj.output_tokens || 0),
            total_tokens: totalTokens,
            current_k: Math.round(totalTokens / 1000),
            model: obj.model || null,
            updated_at: obj.created_at || stat.mtime.toISOString(),
          };
        }

        if (startPos === 0) break;
      }
      return { available: false, reason: 'no_planner_response_found', transcript_path: filePath };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return {
      available: false,
      reason: `read_error:${err?.code || err?.message || 'unknown'}`,
      transcript_path: filePath,
    };
  }
}

// Match only the bound conversation. Another pane in the same workspace is not a fallback.
export function findPrimaryLive(agents, sessionId, record) {
  const sid = canonicalChatId(sessionId);
  if (!sid) return null;
  const nativeId = record?.session_id === sid ? record.adopted_native_id : null;
  return agents.find((a) => {
    if (!a || a.kind === 'terminal') return false;
    if (a.orcaSessionId) return canonicalChatId(a.orcaSessionId) === sid;
    const raw = canonicalChatId(a.sessionId);
    return raw === sid || Boolean(nativeId && raw === nativeId);
  }) || null;
}

export function monitoringOnly(chat) {
  return chat?.kind === 'chat' && chat.state === 'working' &&
    chat.workingMode === 'monitoring' && chat.mainAgentState === 'done';
}

export function sessionDeliveryHold(runtime, state) {
  if (state === 'working') return 'queued_while_working';
  if (state === 'blocked' || state === 'waiting') return 'queued_for_human';
  if (runtime?.staged_target) return 'queued_for_switch';
  return null;
}

// Orca chat IDs survive a provider switch, /clear and reopening in another window.
// The bind snapshot is a fallback, never a reason to undo a change made inside Orca.
export function resolvePrimaryRuntime(member, sessionRecord = null, live = null) {
  const sid = canonicalChatId(member?.orca_chat_session_id);
  if (!sid) return null;
  const rec = sessionRecord && canonicalChatId(sessionRecord.session_id) === sid ? sessionRecord : null;
  const exactLive = live ? findPrimaryLive([live], sid, rec) : null;
  const agent = String(rec?.provider || exactLive?.agent || member.session_bound_agent ||
    member.preferred_agent || '').trim().toLowerCase();
  // Empty options are real defaults. In particular, don't show a Gemini model on a Codex chat.
  const bound = member.session_bound_agent || member.preferred_agent;
  const fallback = (key) => agent === bound
    ? (member.session_bound_agent ? member['session_bound_' + key] : member['preferred_' + key]) || ''
    : '';
  const runtime = {
    agent,
    model: rec?.model ?? fallback('model'),
    effort: rec?.effort ?? fallback('effort'),
    source: rec?.provider ? 'orca' : exactLive?.agent ? 'live' : member.session_bound_agent ? 'binding' : 'preset',
  };
  const target = rec?.staged_target;
  if (target && (target.agent !== agent || target.model !== runtime.model || target.effort !== runtime.effort)) {
    runtime.staged_target = target;
  }
  return runtime;
}

// The CLI can retain the previous provider's last reply until the new one responds.
// Apply the same boundary to quota warnings, decision prompts and reply previews.
export function currentSessionActivity(record, live, tail) {
  const fence = record?.boundary_fence ?? -1;
  const clearedAt = record?.boundary_ms || 0;
  const beforeBoundary = tail?.context_clear ||
    (fence >= 0 && tail?.owner_fence != null && tail.owner_fence <= fence) ||
    (clearedAt && tail?.observed_at_ms && tail.observed_at_ms <= clearedAt);
  const unconfirmed = (fence >= 0 || clearedAt) && !(
    (tail?.owner_fence != null && tail.owner_fence > fence) ||
    (tail?.observed_at_ms && tail.observed_at_ms > clearedAt)
  );
  if (beforeBoundary || unconfirmed) return { tailItem: null, lastAssistantMessage: '' };
  const differentAgent = live?.agent && record?.provider && live.agent !== record.provider;
  return {
    tailItem: tail || null,
    lastAssistantMessage: differentAgent ? '' : live?.lastAssistantMessage || '',
  };
}

/**
 * Computes whether a role's bound primary session has drifted from its current panel config
 * (Agent / Model / Effort) or from the latest on-disk Team-Hub MCP source mtime.
 */
export function computeMemberConfigDrift(
  member,
  { latestMcpSourceMtimeMs = 0, sessionRecord = null } = {}
) {
  if (!member || !member.orca_chat_session_id) {
    return {
      drifted: false,
      model_drifted: false,
      mcp_drifted: false,
      reasons: [],
    };
  }

  const reasons = [];
  let modelDrifted = false;
  const prefAgent = String(member.preferred_agent || 'antigravity').trim().toLowerCase();
  const prefModel = String(member.preferred_model || '').trim();
  const prefEffort = String(member.preferred_effort || '').trim().toLowerCase();

  const boundAgent = String(member.session_bound_agent || '').trim().toLowerCase();
  const boundModel = String(member.session_bound_model || '').trim();
  const boundEffort = String(member.session_bound_effort || '').trim().toLowerCase();

  // Only a changed panel preset can request rotation. If the user already applied that
  // preset in this chat, the launch-time snapshot no longer represents pending work.
  const current = resolvePrimaryRuntime(member, sessionRecord);
  const baseline = parseJsonSafe(member.session_bound_preset) ||
    (boundAgent ? { agent: boundAgent, model: boundModel, effort: boundEffort } : null);
  if (baseline) {
    const agentChanged = baseline.agent !== prefAgent;
    const modelChanged = prefModel && baseline.model !== prefModel;
    const effortChanged = prefEffort && baseline.effort !== prefEffort;
    if (agentChanged || modelChanged || effortChanged) {
      if (current.agent !== prefAgent) reasons.push(`Agent 预设为 ${prefAgent}，当前为 ${current.agent}`);
      if (prefModel && current.model !== prefModel) reasons.push(`模型预设为 ${prefModel}，当前为 ${current.model || '默认'}`);
      if (prefEffort && current.effort !== prefEffort) reasons.push(`思考强度预设为 ${prefEffort}，当前为 ${current.effort || '默认'}`);
      modelDrifted = reasons.length > 0;
    }
  }

  let mcpDrifted = false;
  const boundMcpMtime = Number(member.session_bound_mcp_mtime || 0);
  if (latestMcpSourceMtimeMs > 0) {
    if (boundMcpMtime > 0) {
      if (boundMcpMtime + 2000 < latestMcpSourceMtimeMs) {
        mcpDrifted = true;
        reasons.push('绑定后 Team-Hub MCP 源码有更新');
      }
    } else if (sessionRecord?.created_at_ms && sessionRecord.created_at_ms + 2000 < latestMcpSourceMtimeMs) {
      mcpDrifted = true;
      reasons.push('主会话创建于最新 Team-Hub MCP 升级之前');
    }
  }

  return {
    drifted: modelDrifted || mcpDrifted,
    model_drifted: modelDrifted,
    mcp_drifted: mcpDrifted,
    reasons,
  };
}
