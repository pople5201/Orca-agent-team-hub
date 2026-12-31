import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  discoverRuntimeCatalog,
  ensurePlugAndPlayBootstrap,
  getCatalogSnapshot,
  getLatestMcpSourceMtimeMs,
  inspectRunningMcpProcesses,
  launchAgentViaOrcaCli,
  listLiveOrcaAgentsViaCli,
  completeLocalInventory,
  inspectOrcaProjectWorktrees,
  registrationCurrent,
  readOrcaSessionHistoryViaCli,
  removeOrcaWorktree,
  restartStaleMcpProcesses,
  sendMessageToOrcaChat,
  setOrcaWorktreeDisplayName,
} from '../core/catalog.js';
import {
  canonicalChatId,
  computeMemberConfigDrift,
  currentSessionActivity,
  detectSessionRuntimeAnomaly,
  findPrimaryLive,
  resolvePrimaryRuntime,
  sessionDeliveryHold,
  isGovernanceRole,
  listOrcaWorkspaceSessionRecords,
  lookupOrcaSessionByIdOrNativeId,
  lookupOrcaSessionRecord,
  readOrcaChat,
  openOrcaChatTabs,
  lookupOrcaSessionRecordsBatch,
  lookupOrcaSessionTailStateBatch,
  readAntigravityTranscriptUsage,
} from '../core/context-monitor.js';
import {
  closeAllDbs,
  getProjectDbById,
  listRegisteredProjects,
  readRegistry,
  resolveProjectLocation,
  runImmediateTransaction,
  utcNow,
} from '../core/db.js';
import {
  acknowledgeAppliedPreset,
  autoBoundPm,
  assertCanAutoSpawnSession,
  canRoleRotateSessionNow,
  coalesceQueuedDeliveriesForRole,
  compactBoardForPanelIpc,
  createHumanDecision,
  detectHumanDecisionNeededInMessage,
  enqueuePendingDelivery,
  enqueuePanelNotice,
  getProjectBoardById,
  humanAddTaskComment,
  humanArbitrateTask,
  isMergedPmGovernance,
  isOwnerReport,
  humanForceUnlockTask,
  humanReviewEpic,
  listHumanDecisionsFromDb,
  listQueuedDeliveries,
  markDeliveriesDelivered,
  pruneObsoleteQueuedDeliveries,
  recordDeliveryAttemptError,
  resolveHumanDecision,
  sweepProjectLeasesById,
  touchPrimarySessionUsed,
} from '../core/engine.js';
import { getRoleMeta, normalizeRole } from '../core/identity.js';
import {
  gitWorktreesBase,
  localGitProjects,
  selectedGitProject,
  verifyRegisteredRoot,
  verifyRoleWorktree,
} from '../core/local-git-projects.js';
import {
  addGitMemberToProject,
  bindPrimaryChatSession,
  bindDiscoveredPm,
  bindWorktreeToRole,
  deleteTeamProject,
  ensureOnDemandMember,
  finishTeamProvision,
  inspectGitRepoBaseRef,
  provisionGitTeamProject,
  removeMemberFromProject,
  syncProjectDependencies,
  updateMemberProfile,
} from '../core/provision.js';
import {
  bulkCleanClosedSessions,
  listManagedOrcaSessions,
  permanentlyDeleteClosedSession,
  resolveSessionDiskBacking,
} from '../core/session-manager.js';
import {
  DEDICATED_WEB_LEAD_SPACE_NAME,
  buildWebChatPushMessage,
  detectWebChatPlatform,
  listOpenEgoWebChatTabs,
  normalizeWebChatUrl,
  pushMessageToEgoWebChat,
} from '../core/ego-web-bridge.js';
import { protectedLeads, groupDeliveries, ownerDeliveryEvidence, recentLeads, reportAddress, selectLead, webAddress, webQueue } from '../core/lead-routing.js';
import { isGate, SPECIALISTS } from '../core/governance.js';
import { roleGuide } from '../core/playbooks.js';
import { getTemplate } from '../core/templates.js';
import { applyProjectWorktreeLayout } from '../core/worktree-layout.js';
import { changeSkillFile, listSkillTargets } from '../core/skill-files.js';
import { createWebServer, PLUGIN_VERSION } from '../daemon/web-server.js';

/**
 * Team-Hub Orca v2 Plugin Worker (`execution: "trusted-worker"`).
 *
 * - Runs in Orca's out-of-process Node.js worker with built-in `node:sqlite`.
 * - Single-primary-session reuse ("一岗一主会话、长期复用、非必要绝不新开") with
 *   durable SQLite `pending_deliveries` coalescing queue while target is `working`.
 * - Two-tier hard lock: `lead` & `pm` are NEVER auto-spawned by worker/MCP/agents;
 *   unbound/unreachable governance roles retain queued messages and alert the human.
 * - Per-role context threshold monitoring (Antigravity read-only transcript parsing,
 *   Claude `.claude/settings.local.json` sync with `.git/info/exclude`).
 */

let pollTimer = null;
let eventWatchTimer = null;
let watchingEvents = false;
let drainingDeliveries = false;
let updatingWorktreeLayouts = false;
let webAutoPushBusy = false;
let embeddedWebServer = null;
const disposables = [];
const lastSeenEventByProject = new Map();
const lastAlertSentAt = new Map();
const webAutoPushNextRetryAt = new Map();

function getWebBridgePrefsPath() {
  const base = process.env.TEAM_HUB_HOME || path.join(os.homedir(), '.team-hub');
  return path.join(base, 'web-bridge.json');
}

function readWebBridgePrefs() {
  try {
    const raw = fs.readFileSync(getWebBridgePrefsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      auto_push_to_web: parsed?.auto_push_to_web !== false,
    };
  } catch {
    return { auto_push_to_web: true };
  }
}

function writeWebBridgePrefs(next) {
  const filePath = getWebBridgePrefsPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const merged = {
    ...readWebBridgePrefs(),
    ...next,
    updated_at: utcNow(),
  };
  fs.writeFileSync(filePath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  return merged;
}

async function collectAllWebChatBindings() {
  const out = [];
  for (const proj of listRegisteredProjects()) {
    try {
      const entry = await getProjectDbById(proj.project_id);
      if (!entry) continue;
      const rows = entry.db
        .prepare(
          `SELECT role, label, chat_channel, web_chat_url
           FROM member_profiles
           WHERE chat_channel = 'web_ego' OR COALESCE(web_chat_url, '') != ''`
        )
        .all();
      for (const r of rows) {
        out.push({
          project_id: proj.project_id,
          project_name: proj.name || proj.project_id,
          role: r.role,
          label: r.label || r.role,
          chat_channel: r.chat_channel || 'orca',
          web_chat_url: r.web_chat_url || '',
          norm_url: normalizeWebChatUrl(r.web_chat_url || ''),
        });
      }
    } catch {
      // ignore inaccessible project DB
    }
  }
  return out;
}

async function notifyHumanOnce(orca, dedupKey, { title, body, cooldownMs = 120_000 }) {
  if (!orca.host.has('notifications.show')) return false;
  const nowMs = Date.now();
  const prevMs = lastAlertSentAt.get(dedupKey) || 0;
  if (nowMs - prevMs < cooldownMs) return false;
  lastAlertSentAt.set(dedupKey, nowMs);
  try {
    await orca.host.call('notifications.show', { title, body });
    return true;
  } catch {
    return false;
  }
}

function canonPath(p) {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

async function readPluginSettings(orca) {
  const defaults = {
    autoStartWebBoard: false,
    autoWakeOnHandoff: true,
    webBoardUrl: 'http://127.0.0.1:3888',
    refreshIntervalSec: 15,
  };
  if (!orca.host.has('settings.get')) return defaults;
  try {
    const res = await orca.host.call('settings.get', {});
    const settings = res?.settings || {};
    return {
      autoStartWebBoard:
        typeof settings.autoStartWebBoard === 'boolean'
          ? settings.autoStartWebBoard
          : defaults.autoStartWebBoard,
      autoWakeOnHandoff:
        typeof settings.autoWakeOnHandoff === 'boolean'
          ? settings.autoWakeOnHandoff
          : defaults.autoWakeOnHandoff,
      webBoardUrl:
        typeof settings.webBoardUrl === 'string' && settings.webBoardUrl.trim()
          ? settings.webBoardUrl.trim()
          : defaults.webBoardUrl,
      refreshIntervalSec:
        typeof settings.refreshIntervalSec === 'number' && settings.refreshIntervalSec >= 5
          ? Math.min(300, Math.floor(settings.refreshIntervalSec))
          : defaults.refreshIntervalSec,
    };
  } catch (err) {
    orca.log(`settings.get failed: ${err.message}`);
    return defaults;
  }
}

// Only use a server we own. An unrelated process listening on the selected
// port must never receive a launch ticket or be opened as the dashboard.
async function ensureEmbeddedWebBoard(settings) {
  if (embeddedWebServer?.listening) return embeddedWebServer;
  const parsed = new URL(settings.webBoardUrl);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('请将看板地址设为本机地址，例如 http://127.0.0.1:3888');
  }
  const port = Number(parsed.port || 80);
  // createWebServer generates a fresh 256-bit token, ignoring inherited credentials.
  const server = createWebServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  embeddedWebServer = server;
  return server;
}

async function listOrcaLocalGitProjects(orca, { required = false } = {}) {
  if (!orca.host.has('project.list')) {
    if (required) throw new Error('无法重新核实 Orca 项目登记。');
    return [];
  }
  try {
    const res = await orca.host.call('project.list', {});
    if (!Array.isArray(res?.projects) || res.truncated) throw new Error('Orca 未返回完整项目列表。');
    return localGitProjects(res.projects, readRegistry());
  } catch (err) {
    if (required) throw err;
    orca.log(`project.list failed: ${err.message}`);
    return [];
  }
}

async function selectedProject(orca, id, key) {
  const projects = await listOrcaLocalGitProjects(orca, { required: true });
  return selectedGitProject(projects, id, key);
}

async function memberProject(orca, projectId, project) {
  const root = verifyRegisteredRoot(project, projectId);
  const entry = await getProjectDbById(projectId);
  if (!entry) throw new Error('未找到团队账本。');
  const saved = entry.db.prepare("SELECT value FROM meta WHERE key='orca_folder_selection'").get();
  const projects = await listOrcaLocalGitProjects(orca, { required: Boolean(saved) || orca.host.has('project.list') });
  if (saved) {
    const { id, selectionKey } = JSON.parse(saved.value);
    const source = selectedGitProject(projects, id, selectionKey);
    if (source.path !== root || source.team_project_id !== projectId) throw new Error('文件夹已与登记仓库脱离。');
    return source;
  }
  return projects.find(p => p.path === root && p.team_project_id === projectId);
}

async function listOrcaWorkspaces(orca, { complete = false } = {}) {
  if (!orca.host.has('workspace.list')) return [];
  try {
    const res = await orca.host.call('workspace.list', {});
    if (complete && (!Array.isArray(res?.workspaces) || !completeLocalInventory(res, res.workspaces))) return [];
    return res?.workspaces || [];
  } catch (err) {
    if (!complete) orca.log(`workspace.list failed: ${err.message}`);
    return [];
  }
}

async function resolveFocusedWorkspace(orca) {
  if (!orca.host.has('workspace.readContext')) return null;
  try {
    const ctx = await orca.host.call('workspace.readContext', {});
    if (!ctx) return null;
    let workspacePath = null;
    let orcaProjectId = null;
    if (ctx.workspaceId) {
      const workspaces = await listOrcaWorkspaces(orca);
      const matched = workspaces.find((w) => w.id === ctx.workspaceId);
      if (matched) {
        workspacePath = matched.path || null;
        orcaProjectId = matched.projectId || null;
      }
    }
    let projectId = null;
    if (workspacePath) {
      try {
        projectId = resolveProjectLocation(workspacePath).projectId;
      } catch {
        projectId = null;
      }
    }
    return {
      workspaceId: ctx.workspaceId || null,
      orcaProjectId,
      displayName: ctx.displayName || null,
      branch: ctx.branch || null,
      path: workspacePath,
      projectId,
    };
  } catch (err) {
    orca.log(`workspace lookup failed: ${err.message}`);
    return null;
  }
}

async function buildProjectsOverview(orca) {
  const [settings, focused, orcaProjects, mcpStatus, allCliAgents] = await Promise.all([
    readPluginSettings(orca),
    resolveFocusedWorkspace(orca),
    listOrcaLocalGitProjects(orca),
    inspectRunningMcpProcesses(),
    listLiveOrcaAgentsViaCli().catch(() => []),
  ]);
  const cliBySessionId = new Map(
    allCliAgents.filter((a) => a && a.orcaSessionId).map((a) => [a.orcaSessionId, a])
  );
  const catalog = getCatalogSnapshot();
  if (catalog.warming) {
    void discoverRuntimeCatalog()
      .then(() => {
        orca.panels.post('team-hub.updated', {
          reason: 'catalog_ready',
          utc_now: utcNow(),
        });
      })
      .catch(() => {});
  }
  const registered = listRegisteredProjects();
  const projects = [];
  const pendingHumanDecisions = [];
  const pendingWebPushes = [];
  const runtimeAnomalies = [];
  const allPrimarySids = [];
  const projectSnaps = [];

  for (const p of registered) {
    try {
      const snap = await getProjectBoardById(p.project_id, {
        includeEvents: false,
        sweep: false,
      });
      projectSnaps.push({ p, snap });
      for (const m of snap.members || []) {
        if (m.orca_chat_session_id) allPrimarySids.push(m.orca_chat_session_id);
      }
    } catch {
      projectSnaps.push({ p, snap: null });
    }
  }

  const tailStateMap = lookupOrcaSessionTailStateBatch(allPrimarySids);
  const recBatchMap = lookupOrcaSessionRecordsBatch(allPrimarySids);
  const nowMs = Date.now();
  const MAX_ANOMALY_AGE_MS = 12 * 60 * 60_000;

  for (const { p, snap } of projectSnaps) {
    if (!snap) {
      projects.push({
        project_id: p.project_id,
        name: p.name,
        repo_root: p.repo_root,
        template_id: 'web_site',
        updated_at: p.updated_at,
        counts: null,
        epic_count: 0,
        needs_lead_count: 0,
        human_decision_count: 0,
        runtime_anomaly_count: 0,
      });
      continue;
    }

    const roleLabels = new Map((snap.members || []).map((m) => [m.role, m.label || m.role]));
    const hdecs = Array.isArray(snap.pending_human_decisions) ? snap.pending_human_decisions : [];
    for (const hd of hdecs) {
      pendingHumanDecisions.push({
        ...hd,
        project_id: p.project_id,
        project_name: p.name,
        role_label: roleLabels.get(hd.role) || hd.role,
      });
    }

    let projAnomalyCount = 0;
    for (const m of snap.members || []) {
      if (m.web_pending_count > 0) {
        pendingWebPushes.push({
          project_id: p.project_id,
          project_name: p.name,
          role: m.role,
          role_label: m.label || m.role,
          queued_count: m.web_pending_count,
          urgent: Boolean(m.pending_delivery_urgent),
          oldest_at: m.pending_delivery_oldest_at || null,
          web_chat_url: m.web_chat_url || '',
          platform: m.web_chat_url ? detectWebChatPlatform(m.web_chat_url) : 'Gemini / Web',
          has_orca_primary: Boolean(m.orca_chat_session_id),
        });
      }
      const sid = m.orca_chat_session_id;
      if (!sid) continue;
      const rec = recBatchMap.get(sid) || null;
      const liveCli = cliBySessionId.get(sid) || null;
      // Only flag anomalies on currently open tabs (closed historical tabs won't nag forever)
      if (!rec?.tab_open && !liveCli) continue;
      const anomaly = detectSessionRuntimeAnomaly({
        state: liveCli?.state || 'done',
        ...currentSessionActivity(rec, liveCli, tailStateMap.get(sid)),
        updatedAtMs: liveCli?.updatedAt || rec?.last_activity_at_ms || null,
      });
      if (
        anomaly.has_error &&
        (!anomaly.observed_at_ms || nowMs - anomaly.observed_at_ms <= MAX_ANOMALY_AGE_MS)
      ) {
        projAnomalyCount += 1;
        const blockedTasks = (snap.tasks || [])
          .filter(
            (t) =>
              t.assignee_role === m.role &&
              ['PENDING', 'IN_PROGRESS', 'CHANGES_REQUESTED'].includes(t.status)
          )
          .map((t) => t.id);
        const runtime = resolvePrimaryRuntime(m, rec, liveCli);
        runtimeAnomalies.push({
          project_id: p.project_id,
          project_name: p.name,
          role: m.role,
          role_label: m.label || m.role,
          session_id: sid,
          short_id: shortSid(sid),
          provider: runtime.agent,
          model: runtime.model,
          blocked_task_ids: blockedTasks,
          ...anomaly,
        });
      }
    }

    projects.push({
      project_id: p.project_id,
      name: p.name,
      repo_root: p.repo_root,
      template_id: snap.template_id,
      updated_at: p.updated_at,
      counts: snap.counts,
      epic_count: snap.epics.length,
      needs_lead_count: snap.escalations.length,
      human_decision_count: hdecs.length,
      runtime_anomaly_count: projAnomalyCount,
    });
  }

  pendingHumanDecisions.sort(
    (a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0)
  );
  pendingWebPushes.sort(
    (a, b) => Number(b.urgent) - Number(a.urgent) || Date.parse(a.oldest_at || 0) - Date.parse(b.oldest_at || 0)
  );
  runtimeAnomalies.sort((a, b) => Number(b.observed_at_ms || 0) - Number(a.observed_at_ms || 0));

  const webPrefs = readWebBridgePrefs();

  return {
    utc_now: utcNow(),
    focused_workspace: focused,
    focused_project_id: focused?.projectId || null,
    plugin_version: PLUGIN_VERSION,
    auto_wake_enabled: settings.autoWakeOnHandoff,
    auto_push_to_web: webPrefs.auto_push_to_web,
    pending_human_decisions: pendingHumanDecisions,
    pending_web_pushes: pendingWebPushes,
    runtime_anomalies: runtimeAnomalies,
    mcp_status: mcpStatus,
    orca_projects: orcaProjects,
    catalog,
    projects,
  };
}

/**
 * Finds or creates an Orca-managed worktree for a specific functional role inside an Orca Git project,
 * then writes `.agent-role` + `.git/info/exclude` + binds it into Team-Hub SQLite.
 */
async function applyChineseWorktreeDisplayName(orca, { workspaceId, worktreePath, displayName }) {
  const cleanName = String(displayName || '').trim();
  if (!cleanName) return;
  let renamed = false;
  if (workspaceId && orca.host.has('workspace.rename')) {
    try {
      await orca.host.call('workspace.rename', { workspaceId, name: cleanName });
      renamed = true;
    } catch {
      renamed = false;
    }
  }
  if (!renamed && worktreePath) {
    await setOrcaWorktreeDisplayName({ worktreePath, displayName: cleanName }).catch(() => {});
  }
}

async function provisionRoleInOrcaProject(
  orca,
  {
    project,
    role,
    tier = null,
    label = null,
    description = null,
    manualOnly = null,
    requiresScreenshot = null,
    preferredAgent = 'antigravity',
    preferredModel = '',
    preferredEffort = '',
    preferredSurface = 'chat',
    templateId = null,
    baseBranch = null,
    notes = null,
  }
) {
  const normRole = normalizeRole(role);
  if (!normRole) {
    throw new Error(`Invalid role slug "${role}". Use lowercase letters/numbers/underscores (e.g. seo_opt).`);
  }
  const displayName = String(label || getRoleMeta(normRole)?.label || normRole).trim();
  const targetName = `team-${normRole}`;
  let workspaces = await listOrcaWorkspaces(orca);
  const current = await selectedProject(orca, project.id, project.selectionKey);
  if (current.kind !== 'git') throw new Error('仅原生 Git 项目支持 Orca 建树。');
  const orcaProjectId = current.id;
  const targetRepoPath = current.path;
  gitWorktreesBase(targetRepoPath);

  let ws = workspaces.find((w) => {
    if (w.projectId !== orcaProjectId || w.kind === 'folder' || (w.hostId && w.hostId !== 'local')) return false;
    if (w.name === targetName || w.name === normRole || w.name === displayName) return true;
    try {
      const rf = path.join(w.path, '.agent-role');
      return fs.existsSync(rf) && normalizeRole(fs.readFileSync(rf, 'utf8')) === normRole;
    } catch {
      return false;
    }
  });

  if (!ws) {
    const repoInfo = inspectGitRepoBaseRef(targetRepoPath);
    if (!repoInfo.has_commits) throw new Error('Git 仓库已失效，请重新选择。');
    const effectiveBaseBranch = baseBranch || repoInfo.base_branch;

    const createParams = {
      projectId: orcaProjectId,
      name: targetName,
      setup: 'skip',
      open: false,
    };
    if (effectiveBaseBranch) createParams.baseBranch = effectiveBaseBranch;
    let created;
    try {
      created = await orca.host.call('workspace.create', createParams);
    } catch (createErr) {
      const rawMsg = createErr?.message || String(createErr);
      throw new Error(
        `Orca 创建工作区「${targetName}」失败（${rawMsg}）${effectiveBaseBranch ? `；基线分支=${effectiveBaseBranch}` : ''}${targetRepoPath ? `；仓库=${targetRepoPath}` : ''}。请确认该 Git 仓库已有初始提交且无同名冲突分支。`
      );
    }
    workspaces = await listOrcaWorkspaces(orca);
    ws = workspaces.find((w) => w.id === created.workspaceId && w.projectId === orcaProjectId &&
      w.kind !== 'folder' && (!w.hostId || w.hostId === 'local'));
    if (!ws || !ws.path) {
      throw new Error(`Orca created workspace "${created.workspaceId}" but path could not be resolved.`);
    }
  }

  gitWorktreesBase(targetRepoPath, path.dirname(ws.path));
  verifyRoleWorktree(targetRepoPath, ws.path, normRole, { native: true });
  // Always display the Chinese role name in Orca's sidebar while keeping clean ASCII Git branch `team/<role>`
  await applyChineseWorktreeDisplayName(orca, {
    workspaceId: ws.id,
    worktreePath: ws.path,
    displayName,
  });

  // For non-governance Chat-mode roles, optionally open one idle Chinese-named Chat tab on initial provisioning.
  // HARD LOCK: NEVER auto-launch `lead` or `pm` here — governance sessions are opened/bound explicitly by the human.
  let initSessionId = null;
  let boundMcpMtime = 0;
  if (preferredSurface !== 'terminal' && !isGovernanceRole(normRole) && !manualOnly && normRole !== 'agy_seo') {
    const initLaunch = await launchAgentViaOrcaCli({
      agent: preferredAgent || 'antigravity',
      worktreePath: ws.path,
      surface: 'chat',
      model: preferredModel || '',
      effort: preferredEffort || '',
      prompt: '',
      chatTitle: displayName,
      focus: false,
    }).catch((err) => {
      orca.log(`init idle chat tab for ${normRole} failed: ${err.message}`);
      return null;
    });
    if (initLaunch?.sessionId) {
      initSessionId = initLaunch.sessionId;
      boundMcpMtime = getLatestMcpSourceMtimeMs();
    }
  }

  return bindWorktreeToRole({
    worktreePath: ws.path,
    role: normRole,
    tier,
    label: displayName,
    description,
    manualOnly,
    requiresScreenshot,
    preferredAgent,
    preferredModel,
    preferredEffort,
    preferredSurface,
    templateId,
    orcaWorkspaceId: ws.id,
    orcaChatSessionId: initSessionId,
    orcaChatLastUsedAt: initSessionId ? utcNow() : null,
    sessionBoundAgent: initSessionId ? preferredAgent || 'antigravity' : null,
    sessionBoundModel: initSessionId ? preferredModel || '' : null,
    sessionBoundEffort: initSessionId ? preferredEffort || '' : null,
    sessionBoundMcpMtime: initSessionId ? boundMcpMtime : null,
    notes,
    actorSource: 'orca_panel',
  });
}

async function resolveMemberOrcaWorkspaceId(orca, projectId, role, { allowBind = true, skipInventory = false } = {}) {
  const board = await getProjectBoardById(projectId, { includeEvents: false, sweep: false });
  const normRole = normalizeRole(role) || role;
  const member = (board.members || []).find((m) => m.role === normRole);
  if (!member) throw new Error(`Member "${role}" not found.`);

  const started = Date.now();
  const workspaces = skipInventory ? [] : await listOrcaWorkspaces(orca, { complete: !allowBind });
  const exact = member.orca_workspace_id && workspaces.find(w =>
    w.id === member.orca_workspace_id && canonPath(w.path) === canonPath(member.worktree_path));
  if (!allowBind) {
    // Retain the complete first observation for the owner check. Do not use
    // the ordinary path-based auto-binding below for addressed reports.
    return { workspaceId: exact?.id || null, member, path: member.worktree_path, workspaces, started };
  }
  if (exact) return { workspaceId: exact.id, member, path: exact.path };
  if (member.worktree_path) {
    const targetReal = canonPath(member.worktree_path);
    const byPath = workspaces.find((w) => canonPath(w.path) === targetReal);
    if (byPath) {
      await updateMemberProfile({
        projectId,
        role: normRole,
        orcaWorkspaceId: byPath.id,
        actorSource: 'orca_panel',
      });
      return { workspaceId: byPath.id, member, path: byPath.path };
    }
  }
  return { workspaceId: null, member, path: member.worktree_path };
}

export function buildRoleStartupPrompt(memberOrRole, worktreePath, extraPrompt = '') {
  const member =
    typeof memberOrRole === 'string'
      ? { role: memberOrRole, ...(getRoleMeta(memberOrRole) || {}) }
      : memberOrRole;
  const role = member.role;
  const label = member.label || role;
  const desc = member.description ? `职责：${member.description}` : '';

  let base;
  if (role === 'retro') {
    base = `Team-Hub 独立复盘（worktree_path: ${worktreePath}）。请用 team_status 核对待复盘批次。`;
  } else if (role === 'lead') {
    base = `已进入 Team-Hub 总负责人 (${label} / lead) 工作区（worktree_path: ${worktreePath}）。请先调用 team_status 查看当前项目状态、团队成员配置与架构规范。仅评审时直接给出你的判断。需要实施时对齐目标后用 epic_manage 立项交给总控 pm。所有汇总与拍板问题统一由你向我汇报。`;
  } else if (role === 'pm') {
    if (member.merged_governance) {
      base = `已进入 Team-Hub 总控兼负责人 (${label} / pm) 工作区（worktree_path: ${worktreePath}）。当前项目未配置独立总负责人 (lead)，已自动开启「精简双层模式」：请先调用 team_status 查看当前项目状态、团队成员与决策清单，可直接与我对齐目标、调用 epic_manage(create/finalize_review) 立项与终审、用 decision_record 记录架构规范与否决红线、拆单派发给执行者并合并验收，完成后直接向我汇报。`;
    } else {
      base = `已进入 Team-Hub 总控 (${label} / pm) 工作区（worktree_path: ${worktreePath}）。请调用 team_status 查看当前 Epic、已配置的职能成员列表、待验收工单与就绪队列，按团队规约拆单派发、验收并合并至集成分支，全部达标后向总负责人 lead 汇报。`;
    }
  } else {
    const interactiveHint =
      role === 'agy_seo' || member.manual_only
        ? '当前为人工前台交互会话，所有 MCP 调用请显式传入 execution_mode="interactive"。'
        : '';
    const shotHint = member.requires_screenshot ? '交付时请附带截图路径以便 pm 验收。' : '';
    base = `已进入 Team-Hub 职能角色【${label}】(${role}) 工作区（worktree_path: ${worktreePath}）。${desc} 请调用 team_status / task_claim 认领你名下的就绪工单，严格遵循 arch_spec、vetoes 与持久记忆卡（member_notes），按 delivery_kind 交付。代码须独立分支和提交号，成果型须 artifact_refs，均用 task_submit。${shotHint}${interactiveHint}`;
  }

  base += '\n' + roleGuide(role, { merged: member.merged_governance });
  return extraPrompt ? `${base}\n\n补充任务：${extraPrompt}` : base;
}

export function buildRoleHandoffMessage(
  member,
  worktreePath,
  note,
  { isNewSession = false, rotationReason = null } = {}
) {
  const label = member.label || member.role;
  const cleanNote = String(note || '').trim();
  if (!isNewSession) {
    const interactiveHint =
      member.role === 'agy_seo' || member.manual_only
        ? '\n（人工前台交互会话：请传 execution_mode="interactive"）'
        : '';
    return [
      `【Team-Hub 交接 · ${label} (${member.role})】`,
      cleanNote,
      roleGuide(member.role, { merged: member.merged_governance }),
      `（worktree_path: ${worktreePath} · 请调用 team_status 对齐最新账本后继续推进。）${interactiveHint}`,
      '（通信提示：本消息由 Team-Hub 系统单向派发，from=team_hub 不是可回复的 Orca 邮箱，严禁调用 orca orchestration reply/send 回复 team_hub；所有进度同步与跨角色通信请一律使用 team-hub MCP 工具。）',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const base = buildRoleStartupPrompt(member, worktreePath, cleanNote);
  const parts = [base];
  if (rotationReason) {
    parts.push(`【会话轮换说明】${rotationReason}`);
  }
  if (member.notes && String(member.notes).trim()) {
    parts.push(`【持久记忆卡 (member_notes · 零失忆交接)】\n${String(member.notes).trim()}`);
  }
  return parts.join('\n\n');
}

async function launchMemberSession(
  orca,
  {
    projectId = null,
    resolved,
    agent,
    model,
    effort,
    surface,
    prompt,
    focus = true,
    triggerSource = 'orca_worker',
  }
) {
  // CODE-LEVEL HARD LOCK: Background workers / MCP / agents are permanently forbidden
  // from launching new sessions for `lead` or `pm`.
  assertCanAutoSpawnSession(resolved.member.role, triggerSource);

  const effectiveAgent = agent || resolved.member.preferred_agent || 'antigravity';
  const effectiveModel =
    model !== undefined && model !== null
      ? String(model).trim()
      : resolved.member.preferred_model || '';
  const effectiveEffort =
    effort !== undefined && effort !== null
      ? String(effort).trim()
      : resolved.member.preferred_effort || '';
  const effectiveSurface =
    surface === 'terminal' ? 'terminal' : resolved.member.preferred_surface || 'chat';
  const chineseLabel = String(resolved.member.label || resolved.member.role).trim();

  if (!resolved.path || !fs.existsSync(resolved.path)) {
    throw new Error(
      `成员「${chineseLabel}」的工作区已不存在，请先点击「+ 创建工作区」重建或移除该角色。`
    );
  }

  // Ensure Orca sidebar worktree displays Chinese name
  await applyChineseWorktreeDisplayName(orca, {
    workspaceId: resolved.workspaceId,
    worktreePath: resolved.path,
    displayName: chineseLabel,
  });

  const nowIso = utcNow();
  const mcpMtimeMs = getLatestMcpSourceMtimeMs();

  try {
    const cliRes = await launchAgentViaOrcaCli({
      agent: effectiveAgent,
      worktreePath: resolved.path,
      surface: effectiveSurface,
      model: effectiveModel,
      effort: effectiveEffort,
      prompt,
      chatTitle: chineseLabel,
      focus,
    });
    if (projectId && cliRes.sessionId) {
      await updateMemberProfile({
        projectId,
        role: resolved.member.role,
        orcaWorkspaceId: resolved.workspaceId || null,
        orcaChatSessionId: cliRes.sessionId,
        orcaChatLastUsedAt: nowIso,
        sessionBoundAgent: effectiveAgent,
        sessionBoundModel: effectiveModel,
        sessionBoundEffort: effectiveEffort,
        sessionBoundMcpMtime: mcpMtimeMs,
        replaceSessionId: true,
        actorRole: triggerSource === 'human_explicit_click' ? 'human' : 'system',
        actorSource: 'orca_panel',
      }).catch(() => {});
    }
    return {
      ...cliRes,
      workspaceId: resolved.workspaceId,
    };
  } catch (cliErr) {
    orca.log(`orca CLI agent launch failed (${cliErr.message}); checking host fallback.`);
    if (resolved.member.role !== 'retro' && resolved.workspaceId && orca.host.has('agent.launch')) {
      const launched = await orca.host.call('agent.launch', {
        workspaceId: resolved.workspaceId,
        agent: effectiveAgent,
        prompt,
      });
      if (focus && orca.host.has('workspace.open')) {
        await orca.host
          .call('workspace.open', { workspaceId: resolved.workspaceId })
          .catch(() => {});
      }
      return {
        launched: true,
        via: 'host_fallback',
        surface: 'terminal',
        workspaceId: resolved.workspaceId,
        terminalId: launched.terminalId,
        agent: effectiveAgent,
        model: effectiveModel,
        effort: effectiveEffort,
      };
    }
    throw cliErr;
  }
}

function registeredOwnerTree(projectId, member) {
  try {
    const project = readRegistry().projects[projectId];
    const root = project.repo_root;
    const dir = fs.realpathSync(member.worktree_path);
    const location = resolveProjectLocation(dir);
    const roleFile = path.join(dir, '.agent-role');
    if (location.projectId !== projectId || location.repoRoot !== root || location.worktreeRoot !== dir ||
        project.worktrees?.[member.role] !== dir || project.git_common_dir !== location.gitCommonDir ||
        !fs.lstatSync(roleFile).isFile() || fs.readFileSync(roleFile,'utf8').trim() !== member.role) return null;
    return { root, dir };
  } catch { return null; }
}

// A host identity and an agent worktree ID are different namespaces. Join
// them through a unique row from this repository, never a path-only fallback.
async function ownerWorkspace(orca, projectId, member, initialWorkspaces, requireSetup = false) {
  const saved = member.orca_workspace_id;
  if (!orca.host.has('workspace.list')) {
    // Legacy headless delivery still requires an independently verified open tab.
    return saved || orca.host.has('agents.list') || orca.host.has('project.list') ? null : { workspaceId: null, worktreeId: null };
  }
  try {
    const registered = registeredOwnerTree(projectId, member);
    if (!registered) return null;
    const { root, dir } = registered;

    // A newly provisioned team's profile may have only a chat binding. Resolve
    // both IDs for this attempt without writing a guessed or stale binding.
    const workspaces = initialWorkspaces ?? await listOrcaWorkspaces(orca, { complete: true });
    const matches = workspaces.filter(w => canonPath(w.path) === dir);
    const [workspace] = matches;
    if (matches.length !== 1 || !workspace.id || (saved && workspace.id !== saved) ||
        workspaces.filter(w => w.id === workspace.id).length !== 1 ||
        (workspace.kind != null && !['worktree','git'].includes(workspace.kind)) ||
        (workspace.hostId && workspace.hostId !== 'local')) return null;
    const workspaceId = workspace.id;
    const identity = workspaceId.startsWith('identity:');
    if (identity && !workspaceId.startsWith('identity:wt2:local:')) return null;
    // Both namespaces must prove the same registration, even for a saved
    // native ID whose repository prefix differs from the project selector.
    const listProjects = orca.host.has('project.list') ? () => orca.host.call('project.list', {}) : null;
    const { worktrees: inventory, source } = await inspectOrcaProjectWorktrees({
      repoPath: root, listProjects, expectedProjectId: workspace.projectId ?? null,
    });
    if (source && (workspace.hostId !== 'local' || workspace.projectId !== source.hostProjectId)) return null;
    const matchesId = w => identity ? 'identity:' + w.identity?.key === workspaceId : w.id === workspaceId;
    const rows = inventory.filter(w => matchesId(w) || canonPath(w.path) === dir);
    const [tree] = rows;
    if (rows.length !== 1 || !matchesId(tree) || !tree.id ||
        inventory.filter(w => w.id === tree.id).length !== 1 || canonPath(tree.path) !== dir ||
        tree.isArchived || tree.isMainWorktree ||
        [tree.hostId, tree.identity?.hostId, tree.identity?.executionHostId].some(id => id && id !== 'local') ||
        (!source && tree.repoId && workspace.projectId && tree.repoId !== workspace.projectId)) return null;
    if (!source) {
      const [prefix, ...parts] = tree.id.split('::');
      if (!prefix || !parts.length || canonPath(parts.join('::')) !== dir ||
          (prefix !== 'local' && prefix !== tree.repoId)) return null;
    }
    if (requireSetup && (!source || workspace.isArchived || workspace.isMainWorktree ||
        [workspace.executionHostId,workspace.identity?.executionHostId,workspace.identity?.hostId]
          .some(host=>host && host!=='local') ||
        (workspace.worktreeId && workspace.worktreeId !== tree.id) ||
        (workspace.identity?.key && workspace.identity.key !== tree.identity?.key) ||
        (workspace.repoId && workspace.repoId !== source.repoId) ||
        (workspace.projectHostSetupId && workspace.projectHostSetupId !== source.setupId))) return null;
    return { workspaceId, worktreeId: tree.id, source,
      evidence: JSON.stringify([workspace.projectId, workspace.hostId, workspace.kind, tree.repoId,
        tree.identity?.key, tree.path, source]) };
  } catch {
    return null;
  }
}

// The event watcher shares one read of the open-tab table across unbound
// teams. Only a single, newly visible PM candidate warrants host/CLI probes.
const pendingPmProbes = new Map();

function pmTabs(tabs, member) {
  return tabs?.filter(t => t.physical === member.worktree_path);
}

function pmTabIdentity(tab) {
  return new Set([tab.session_id, tab.declaredId, ...(tab.declaredIds || []), tab.adopted_native_id]
    .map(canonicalChatId).filter(Boolean));
}

function uniquePmTab(tabs, member) {
  const candidates = pmTabs(tabs, member);
  if (candidates?.length !== 1) return null;
  const [tab] = candidates;
  const ids = pmTabIdentity(tab);
  if (!tab.eligible || !tab.provider || !ids.size ||
      tabs.some(t => t !== tab && (t.tab_id === tab.tab_id ||
        [...pmTabIdentity(t)].some(id => ids.has(id))))) return null;
  return tab;
}

// A bound target only needs its own exact tab and no cross-tab identity or
// handle collisions. Another legal chat in the same tree must not silence it;
// a busy chat there is still held by ownerDeliveryEvidence.
function pmTabExclusive(member, sessionId) {
  try {
    const tabs = openOrcaChatTabs();
    const targets = tabs.filter(t => t.session_id === sessionId);
    if (targets.length !== 1) return false;
    const [tab] = targets;
    if (tab.physical !== member.worktree_path || !tab.eligible || !tab.provider) return false;
    const ids = pmTabIdentity(tab);
    return ids.size > 0 && !tabs.some(t => t !== tab &&
      (t.tab_id === tab.tab_id || [...pmTabIdentity(t)].some(id => ids.has(id))));
  } catch { return false; }
}

function pmRegistration(entry, member) {
  const registered = registeredOwnerTree(entry.projectId,member);
  if (!registered || registered.dir !== member.worktree_path) return false;
  const {projects} = readRegistry();
  const project = projects[entry.projectId];
  if (Object.values(projects).some(other => other !== project &&
      (other.repo_root === registered.root || other.worktrees?.pm === registered.dir))) return false;
  const root = verifyRegisteredRoot(project,entry.projectId);
  return root === registered.root && verifyRoleWorktree(root,registered.dir,'pm');
}

// A native handle can rule out uniqueness, never establish it by itself.
function refersToPm(agent, record) {
  const id = canonicalChatId(agent.sessionId);
  return canonicalChatId(agent.orcaSessionId) === record.session_id || id === record.session_id ||
    Boolean(record.adopted_native_id && id === record.adopted_native_id);
}

// Apply the same optional host fields both on discovery and after binding.
// Older hosts can omit them, but an explicit mismatch must hold the queue.
function pmAgentScope(a, binding) {
  return (!a.kind || ['chat','structured'].includes(a.kind)) &&
    (!a.workspaceKind || a.workspaceKind === 'git-worktree') &&
    (!a.projectId || [binding.source.repoId,binding.source.projectId].includes(a.projectId)) &&
    (!a.repoId || a.repoId === binding.source.repoId) &&
    (!a.projectHostSetupId || a.projectHostSetupId === binding.source.setupId) &&
    (!a.executionHostId || a.executionHostId === 'local') && !a.stagedTargetSelection;
}

// Verify a canonical Orca ID, never choose a provider handle or the most
// recently active conversation. Busy tabs may bind; the drain still waits.
async function pmObservation(orca, entry, member, tab) {
  const binding = await ownerWorkspace(orca,entry.projectId,member,null,true);
  if (!binding?.source || binding.worktreeId !== tab.workspace_id) return null;
  const host = await orca.host.call('agents.list',{workspaceId:binding.workspaceId});
  if (!Array.isArray(host?.agents) || !completeLocalInventory(host,host.agents)) return null;
  const agents = host.agents.filter(a => a.kind !== 'terminal');
  const chats = await listLiveOrcaAgentsViaCli({forDelivery:true, localOnly:true});
  if (!chats) return null;
  const matches = a => {
    const wt = a.worktreeId;
    return refersToPm(a,tab) ||
      a.workspaceId === binding.workspaceId || wt === binding.worktreeId ||
      (typeof wt === 'string' && wt.includes('::') && canonPath(wt.slice(wt.indexOf('::')+2)) === member.worktree_path);
  };
  const collision = a => a.kind === 'terminal' && refersToPm(a,tab);
  if (host.agents.some(collision) || chats.some(collision)) return null;
  const candidates = chats.filter(a => a.kind !== 'terminal' && matches(a));
  if (agents.length > 1 || candidates.length > 1) return {multiple:true};
  if (agents.length !== 1 || candidates.length !== 1) return null;
  const [live] = agents, [chat] = candidates;
  const sameId = a => (!a.orcaSessionId || canonicalChatId(a.orcaSessionId) === tab.session_id) &&
    (!a.sessionId || [tab.session_id,tab.adopted_native_id].includes(canonicalChatId(a.sessionId)));
  const sameScope = a => pmAgentScope(a,binding) && (!a.hostId || a.hostId === 'local') &&
    (!a.worktreeId || a.worktreeId === binding.worktreeId) &&
    (!a.workspaceId || [binding.workspaceId,binding.worktreeId].includes(a.workspaceId)) &&
    (!a.agent || a.agent === tab.provider);
  if (chat.kind !== 'chat' || chat.hostId !== 'local' || chat.worktreeId !== binding.worktreeId ||
      canonicalChatId(chat.orcaSessionId) !== tab.session_id || chat.agent !== tab.provider ||
      (!live.orcaSessionId && !live.sessionId) ||
      ![live,chat].every(a=>sameId(a) && sameScope(a)) ||
      !['done','idle','working','waiting','blocked'].includes(chat.state) || live.state !== chat.state ||
      !Number.isFinite(chat.updatedAt) || chat.updatedAt <= 0 || chat.updatedAt > Date.now() ||
      !(chat.updatedAt >= Math.max(tab.boundary_ms,tab.created_at_ms,tab.journal_activity_ms)) ||
      ['paneKey','paneId','windowId','turnId','mainAgentState','workingMode'].some(k=>
        live[k] != null && chat[k] != null && live[k] !== chat[k])) return null;
  const view = a => [a.orcaSessionId,a.sessionId,a.state,a.mainAgentState,a.workingMode,a.windowId,a.paneId,a.paneKey,a.turnId];
  return {binding, signature:JSON.stringify([binding.evidence,binding.workspaceId,binding.worktreeId,
    view(live),view(chat),chat.updatedAt])};
}

async function discoverPm(orca, entry, member, tabs) {
  const key = entry.dbPath;
  const choose = async () => {
    if (entry.db.prepare("SELECT orca_chat_session_id FROM member_profiles WHERE role='pm'").get()?.orca_chat_session_id) return;
    lastAlertSentAt.set('gov-unbound:'+entry.projectId+':pm',Date.now());
    if (pendingPmProbes.get(key)?.multiple) return;
    pendingPmProbes.set(key,{multiple:true});
    await notifyHumanOnce(orca,'pm-choice:'+key,{
      title:'Team-Hub · 请选择总控主会话',
      body:'同一总控工作区有多个打开的对话。请在团队面板中手动选择要接收通知的主会话。'
    });
  };
  if (pmTabs(tabs,member)?.length > 1) return choose();
  const tab = uniquePmTab(tabs,member);
  if (!tab) { pendingPmProbes.delete(key); return; }
  const started = Date.now();
  const fingerprint = JSON.stringify([tab.session_id,tab.tab_id,tab.workspace_id,tab.provider,member.updated_at]);
  const prior = pendingPmProbes.get(key);
  if (prior?.fingerprint === fingerprint && started < prior.next) return;
  pendingPmProbes.set(key,{fingerprint,next:started+15_000});
  const merged = isMergedPmGovernance(entry.db);
  if (!pmRegistration(entry,member)) return;
  const current = () => {
    const latest = uniquePmTab(openOrcaChatTabs(),member);
    return latest && JSON.stringify(latest) === JSON.stringify(tab) &&
      Date.now() >= started && Date.now()-started <= 2500;
  };
  const first = await pmObservation(orca,entry,member,tab);
  if (first?.multiple) return choose();
  if (!first || !current()) return;
  const last = await pmObservation(orca,entry,member,tab);
  if (last?.multiple) return choose();
  if (!last || last.signature !== first.signature || !pmRegistration(entry,member)) return;
  const {workspaceId,source} = last.binding;
  const bound = bindDiscoveredPm(entry,{
    member,merged,record:tab,workspaceId,mcpMtime:getLatestMcpSourceMtimeMs(),
    // Only synchronous filesystem and read-only tab checks inside BEGIN IMMEDIATE.
    stillCurrent:()=>registeredOwnerTree(entry.projectId,member)?.dir === member.worktree_path &&
      registrationCurrent(source) && current(),
  });
  if (!bound) return;
  pendingPmProbes.delete(key);
  orca.panels.post('team-hub.updated',{reason:'primary_session_bound',projectId:entry.projectId,role:'pm'});
}

async function inspectWorkspaceLiveSessions(orca, workspaceId, boundSessionId = null) {
  if (!orca.host.has('agents.list') || !workspaceId) {
    return { unsupported: !orca.host.has('agents.list'), busy: false, primaryBusy: false, sessionId: null, primaryAgent: null, agents: [] };
  }
  try {
    const queriedAt = Date.now();
    const res = await orca.host.call('agents.list', { workspaceId });
    const agents = Array.isArray(res?.agents) ? res.agents : [];
    const sorted = [...agents]
      .map((a) => {
        // Orca's `agents.list` may return provider `adopted_native_id` in `.sessionId`;
        // normalize to canonical `orca_session_id` so we never confuse nativeId with orcaSessionId!
        const id = canonicalChatId(a.orcaSessionId || a.sessionId);
        const rec = id && a.kind !== 'terminal' ? lookupOrcaSessionByIdOrNativeId(id) : null;
        return {
          ...a,
          rawSessionId: a?.sessionId || null,
          orcaSessionId: a.kind === 'terminal' ? null : rec?.session_id || canonicalChatId(a.orcaSessionId) || null,
          nativeId: rec?.adopted_native_id || a?.sessionId || null,
        };
      })
      .sort((a, b) => Number(b.stateStartedAt || 0) - Number(a.stateStartedAt || 0));

    const boundRec = boundSessionId ? lookupOrcaSessionByIdOrNativeId(boundSessionId) : null;
    const primaryAgent = findPrimaryLive(sorted, boundSessionId, boundRec);
    const busy = sorted.some((a) => a.state === 'working');
    const primaryBusy = Boolean(primaryAgent && primaryAgent.state === 'working');
    const chatSession = sorted.find((a) => a.orcaSessionId);
    return {
      queriedAt,
      failed: !Array.isArray(res?.agents) || !completeLocalInventory(res, agents),
      busy,
      primaryBusy,
      sessionId: primaryAgent?.orcaSessionId || chatSession?.orcaSessionId || null,
      primaryAgent,
      agents: sorted,
    };
  } catch {
    return { failed: true, busy: false, primaryBusy: false, sessionId: null, primaryAgent: null, agents: [] };
  }
}

function parseJsonSafe(raw, fallback = {}) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function shortSid(sessionId) {
  const s = String(sessionId || '').trim();
  return s ? s.slice(0, 8) : '';
}

function recordWakeEvent(db, projectId, payload, nowIso = utcNow()) {
  const newEvId = runImmediateTransaction(db, (tx) => {
    const ins = tx
      .prepare(
        `INSERT INTO events (epic_id, task_id, actor_role, actor_source, event_type, payload_json, created_at)
         VALUES (NULL, NULL, 'system', 'orca_worker', 'ROLE_WAKE_DISPATCHED', ?, ?)`
      )
      .run(JSON.stringify(payload), nowIso);
    return Number(ins.lastInsertRowid || 0);
  });
  // Only the event reader may advance its cursor.
  return newEvId;
}

/**
 * Pure read-only helper: returns current Antigravity transcript size in K tokens (or null).
 * Performs NO compaction, NO thresholds, NO alerts, and NO file writes.
 */
function readReadOnlyCurrentK(rec, fallbackAgent = '') {
  const provider = String(rec?.provider || fallbackAgent || '').toLowerCase();
  if (provider !== 'antigravity' || !rec?.adopted_native_id) return null;
  const usage = readAntigravityTranscriptUsage(rec.adopted_native_id, {
    accountHome: rec.account_home,
  });
  return usage.available ? usage.current_k : null;
}

// Host lookups may allow a change of round or a new receipt. Rebuild the
// outgoing message from the original address and IDs only. New results
// which arrived during the lookup belong to the next drain.
function currentBundle(db,role,bundle,reportsOnly = false) {
  const ids = new Set(bundle.ids);
  return runImmediateTransaction(db,tx=>{
    const {kept_rows} = pruneObsoleteQueuedDeliveries(tx,role);
    return coalesceQueuedDeliveriesForRole(kept_rows.filter(r=>ids.has(r.id) &&
      r.target_session_id === bundle.target_session_id && r.last_error !== 'receipt_unknown' &&
      (!reportsOnly || isOwnerReport(tx,r))));
  });
}

/**
 * Single-primary-session delivery engine for ONE role's coalesced `pending_deliveries` bundle.
 *
 * Enforces ALL 4 architectural invariants:
 * 1. Reuse canonical `orca_chat_session_id` via `orca orchestration send --from team_hub --to orca_session_id:<id>`.
 * 2. If target worktree has any `working` agent, leave rows `QUEUED` (NEVER spawn parallel tab!).
 * 3. HARD LOCK: `lead` & `pm` NEVER auto-launch — if unbound/unreachable, keep rows `QUEUED` & alert human.
 * 4. Workers only launch a new session in 3 cases: cold start/unreachable, valid PM `rotate_session=true`,
 *    or a pending panel preset change (blocked during rework and open release windows).
 */
export async function deliverCoalescedBundleForRole(
  orca,
  { db, projectId, projectName, role, bundle, focus = false, loadChats = listLiveOrcaAgentsViaCli, skip = [], pmAlreadyPrompted = false }
) {
  const candidate = role === 'lead' ||
    (role === 'pm' && isMergedPmGovernance(db));
  const reportRows = candidate ? listQueuedDeliveries(db, role)
    .filter(r => bundle.ids.includes(r.id) && isOwnerReport(db, r)) : [];
  const nativePm = role === 'pm' && db.prepare("SELECT * FROM member_profiles WHERE role='pm' AND chat_channel='orca'").get();
  const autoPm = nativePm && autoBoundPm(db,nativePm.orca_chat_session_id);
  const resolved = await resolveMemberOrcaWorkspaceId(orca, projectId, role, {
    // With no workspace ID, keep the first read and its concurrent manual
    // binding check. Only skip repeat lookups for the same waiting rows.
    skipInventory: Boolean(nativePm && !nativePm.orca_chat_session_id &&
      (nativePm.orca_workspace_id || pmAlreadyPrompted)),
    allowBind: !reportRows.length && !(nativePm && (!nativePm.orca_chat_session_id || autoPm)),
  });
  const member = resolved.member;
  const label = member.label || role;
  const isManual = member.role === 'agy_seo' || Boolean(member.manual_only);
  if (role === 'retro' && (isManual || member.preferred_surface !== 'chat' || member.chat_channel !== 'orca')) {
    return { woken: false, via: 'retro_waiting_for_chat', role };
  }
  const requested = role === 'lead' ? bundle.target_session_id : null;
  if (!member.enabled) return { woken: false, via: 'disabled', role };
  const address = requested || (role === 'pm' && member.merged_governance && member.chat_channel === 'orca'
    ? member.orca_chat_session_id : null);
  // No address and no binding is a human recovery case, not a rebind.
  // A drain cannot infer a primary session or fill an unverified workspace.
  // The watcher independently verifies PM candidates before the drain.
  const unbound = !bundle.target_session_id && !address && !member.orca_chat_session_id;
  const checkOwner = Boolean(reportRows.length && !isManual && !unbound && (address || member.chat_channel === 'orca'));
  const verifyChat = checkOwner || autoPm;
  if (nativePm && (nativePm.orca_chat_session_id !== member.orca_chat_session_id ||
      (bundle.target_session_id && bundle.target_session_id !== member.orca_chat_session_id))) {
    return { woken:false,via:'queued_after_rebind',role };
  }
  if (checkOwner && bundle.target_session_id && bundle.target_session_id !== address) {
    return { woken: false, via: 'queued_after_rebind', role };
  }
  const pick = (chats) => selectLead({ member, requested, recent: recentLeads(db), chats, skip, checkOwner });
  const started = resolved.started ?? Date.now();
  const explicitWeb = requested?.startsWith('web:') && requested === webAddress(member.web_chat_url) &&
    !skip.includes(requested);
  const inventoryOptions = { forDelivery:true, localOnly:Boolean(autoPm) };
  const initial = verifyChat && !explicitWeb ? await loadChats(inventoryOptions) : null;
  if (verifyChat && !explicitWeb && !initial) return { woken: false, via: 'queued_for_inventory', role };
  const route = requested && !isManual ? pick(initial || await loadChats()) : null;
  if (requested && !isManual && !route) {
    await notifyHumanOnce(orca, 'no-lead:' + projectId, {
      title: `Team-Hub · ${projectName}`, body: '原发起对话及同项目备用对话均不可达。消息已保留，请打开总负责人对话。',
    });
    return { woken: false, via: 'governance_unreachable_retained', role };
  }
  if (route?.hold) return { woken: false, via: route.hold, role };
  const isWebEgo = !isManual && (route ? route.web : member.chat_channel === 'web_ego');
  const nowIso = utcNow();

  // OPTIONAL SWITCHABLE WEB BACKUP CHANNEL (`web_ego`):
  // When `auto_push_to_web` is ON and a dedicated, non-colliding `web_chat_url` is bound,
  // safely auto-pushes into the dedicated Ego TaskSpace (`team-hub-gemini-leads`) — NEVER claims Space 0,
  // NEVER interrupts user-paused spaces / typing / active generation, with serialized backoff.
  if (isWebEgo) {
    const webPrefs = readWebBridgePrefs();
    const targetUrl = String(member.web_chat_url || '').trim();
    const retryKey = `${projectId}:${role}:${requested || 'default'}`;
    const nowMs = Date.now();
    const nextRetryMs = webAutoPushNextRetryAt.get(retryKey) || 0;

    if (webPrefs.auto_push_to_web && webAddress(targetUrl) && !webAutoPushBusy && nowMs >= nextRetryMs) {
      const allBindings = await collectAllWebChatBindings();
      const otherBindings = allBindings.filter(
        (b) => !(b.project_id === projectId && b.role === role)
      );
      const normTarget = normalizeWebChatUrl(targetUrl);
      const collision = normTarget
        ? otherBindings.find((b) => b.norm_url && b.norm_url === normTarget)
        : null;

      if (!collision) {
        webAutoPushBusy = true;
        try {
          const current = db.prepare('SELECT * FROM member_profiles WHERE role=?').get(role);
          if (!current?.enabled || current.manual_only || current.web_chat_url !== targetUrl ||
              (!route && current.chat_channel !== 'web_ego')) {
            return { woken: false, via: 'queued_after_rebind', role };
          }
          bundle = currentBundle(db,role,bundle);
          if (!bundle) return {woken:false,via:'superseded',role};
          const message = buildWebChatPushMessage({
            projectName: projectName || projectId,
            role,
            label,
            worktreePath: member.worktree_path || '',
            bundle,
          });
          const pushRes = await pushMessageToEgoWebChat({
            targetUrl,
            message,
            backgroundAuto: true,
            dedicatedSpaceName: DEDICATED_WEB_LEAD_SPACE_NAME,
            excludeUrls: otherBindings.map((b) => b.web_chat_url).filter(Boolean),
          });
          if (pushRes.sent) {
            webAutoPushNextRetryAt.delete(retryKey);
            runImmediateTransaction(db, (tx) => {
              markDeliveriesDelivered(tx, bundle.ids, { nowIso });
            });
            recordWakeEvent(
              db,
              projectId,
              {
                target_role: role,
                via: 'ego_web_chat_auto_push',
                web_url: pushRes.url || targetUrl,
                web_title: pushRes.title || null,
                bundled_count: bundle.count,
                trigger_event_id: bundle.trigger_event_id,
              },
              nowIso
            );
            await notifyHumanOnce(orca, `web-ego-autopushed:${projectId}:${role}:${bundle.ids.join(',')}`, {
              title: `Team-Hub · ${projectName || projectId}（🌐 已自动推送至网页）`,
              body: `已将 ${bundle.count} 条新汇报自动送入【${label}】网页对话（${pushRes.title || detectWebChatPlatform(targetUrl)}）`,
              cooldownMs: 15_000,
            });
            return {
              woken: true,
              via: 'ego_web_chat_auto_push',
              role,
              label,
              bundled_count: bundle.count,
              url: pushRes.url || targetUrl,
            };
          }

          if (pushRes.reason === 'receipt_unknown') {
            runImmediateTransaction(db, tx => recordDeliveryAttemptError(tx, bundle.ids, { errorMessage: 'receipt_unknown' }));
            await notifyHumanOnce(orca, 'web-receipt:' + projectId + bundle.ids.join(','), {
              title: `Team-Hub · ${projectName}`, body: pushRes.error,
            });
            return { woken: false, via: 'receipt_unknown', role };
          }
          if (route && pushRes.reason === 'confirmed_chat_missing') {
            return deliverCoalescedBundleForRole(orca, {
              db, projectId, projectName, role, bundle, focus, loadChats, skip: [...skip, route.id],
            });
          }
          // Busy/paused/not-in-dedicated-space -> back off cleanly and fall back to yellow banner
          const reason = pushRes.reason || 'auto_push_deferred';
          const backoffMs =
            reason === 'busy_generating' || reason === 'web_page_generating' || reason === 'unsent_user_draft'
              ? 20_000
              : 60_000;
          webAutoPushNextRetryAt.set(retryKey, Date.now() + backoffMs);
          orca.log(`[web-auto-push] ${projectName}/${role} deferred (${reason}), retry in ${backoffMs / 1000}s`);
        } catch (err) {
          webAutoPushNextRetryAt.set(retryKey, Date.now() + 60_000);
          if (err?.message?.includes('操作结果不明')) {
            runImmediateTransaction(db, tx => recordDeliveryAttemptError(tx, bundle.ids, { errorMessage: 'receipt_unknown' }));
            return { woken: false, via: 'receipt_unknown', role };
          }
          orca.log(`[web-auto-push] ${projectName}/${role} error: ${err?.message || err}`);
        } finally {
          webAutoPushBusy = false;
        }
      }
    }

    const placeholders = bundle.ids.map(() => '?').join(', ');
    const unparkedIds = db
      .prepare(
        `SELECT id FROM pending_deliveries
         WHERE id IN (${placeholders})
           AND status = 'QUEUED'
           AND COALESCE(last_error, '') != 'web_ego_waiting_human_push'`
      )
      .all(...bundle.ids)
      .map((r) => r.id);

    if (unparkedIds.length > 0) {
      runImmediateTransaction(db, (tx) => {
        recordDeliveryAttemptError(tx, unparkedIds, {
          errorMessage: 'web_ego_waiting_human_push',
          nowIso,
        });
      });
      await notifyHumanOnce(orca, `web-ego-pending:${projectId}:${role}:${bundle.ids.join(',')}`, {
        title: `Team-Hub · ${projectName || projectId}（🌐 网页备用待推送）`,
        body: `【${label}】有 ${bundle.count} 条新汇报等待推送到网页对话：${String(bundle.subject || bundle.body || '').slice(0, 140)}`,
        cooldownMs: 30_000,
      });
    }
    return {
      woken: false,
      via: 'web_ego_waiting_human_push',
      newly_parked: unparkedIds.length > 0,
      role,
      label,
      queued_count: bundle.count,
    };
  }

  // HARD REDLINE: strictly NEVER auto-wake agy_seo or any manual_only role!
  if (isManual) {
    await notifyHumanOnce(orca, `manual:${projectId}:${role}:${bundle.ids.join(',')}`, {
      title: `Team-Hub · ${projectName || projectId}（需人工前台）`,
      body: `【${label}】有待处理事项：${bundle.body.slice(0, 180)}`,
      cooldownMs: 15_000,
    });
    runImmediateTransaction(db, (tx) => {
      markDeliveriesDelivered(tx, bundle.ids, { nowIso });
    });
    recordWakeEvent(
      db,
      projectId,
      {
        target_role: role,
        via: 'human_desktop_notify_only',
        bundled_count: bundle.count,
        trigger_event_id: bundle.trigger_event_id,
      },
      nowIso
    );
    return { woken: false, via: 'human_desktop_notify_only', role, label, bundled: bundle.count };
  }

  if (!resolved.path || !fs.existsSync(resolved.path)) {
    runImmediateTransaction(db, (tx) => {
      recordDeliveryAttemptError(tx, bundle.ids, { errorMessage: 'worktree_unprovisioned', nowIso });
    });
    return { woken: false, via: 'unprovisioned', role, label };
  }

  const boundSessionId = route?.id || member.orca_chat_session_id || null;
  // A fallback must prove the same things as the original recipient. Only
  // the exact original address is eligible for the monitoring exception.
  const allowMonitoring = checkOwner && address === boundSessionId;
  const observe = (chats, live, record, binding) => {
    if (autoPm && (!record || !binding.source || !pmTabExclusive(member,boundSessionId) ||
        [...chats,...live.agents]
          .some(a=>refersToPm(a,record) && !pmAgentScope(a,binding)))) return null;
    return ownerDeliveryEvidence({
      member, id: boundSessionId, record, chats, live, ...binding, started, allowMonitoring,
    });
  };
  const readBound = () => readOrcaChat(boundSessionId,{verifiedPm:autoPm})?.record;
  const original = verifyChat ? readBound() : null;
  const binding = verifyChat ? await ownerWorkspace(orca, projectId, member, resolved.workspaces, autoPm) : resolved;
  if (!binding || (autoPm && !binding.source)) return { woken: false, via: 'queued_for_inventory', role };
  const live = await inspectWorkspaceLiveSessions(orca, binding.workspaceId, boundSessionId);
  const first = verifyChat ? observe(initial, live, original, binding) : null;
  if (verifyChat && !first) return { woken: false, via: 'queued_for_inventory', role };
  if (!verifyChat && (route ? live.primaryBusy : live.busy)) {
    return { woken: false, via: 'queued_while_working', role, label, queued_count: bundle.count };
  }

  // Only the actual reports may cross the monitoring guard. Keep ordinary PM
  // work in the same address group queued until the workspace is idle.
  if (first?.monitoring) bundle = coalesceQueuedDeliveriesForRole(reportRows);
  const chats = initial || (boundSessionId ? await loadChats() : []);
  // A person may have rebound or paused this role while the host was answering.
  const latest = db.prepare('SELECT * FROM member_profiles WHERE role = ?').get(role);
  const verifiedRoute = route && pick(chats);
  if (!latest?.enabled || latest.manual_only || latest.chat_channel !== member.chat_channel ||
      canonPath(latest.worktree_path) !== canonPath(resolved.path) ||
      (route ? verifiedRoute?.id !== route.id || verifiedRoute.hold :
        canonicalChatId(latest.orca_chat_session_id) !== canonicalChatId(boundSessionId))) {
    return { woken: false, via: 'queued_after_rebind', role, label, queued_count: bundle.count };
  }
  const sessionRecord = boundSessionId ? lookupOrcaSessionRecord(boundSessionId) : null;
  const primary = findPrimaryLive(chats, boundSessionId, sessionRecord) || live.primaryAgent;
  const runtime = resolvePrimaryRuntime(route ? { ...member, orca_chat_session_id: route.id } : member, sessionRecord, primary);
  if (!route && sessionRecord?.tab_open) acknowledgeAppliedPreset(db, member, runtime);
  const hold = sessionDeliveryHold(runtime, first?.monitoring ? null : primary?.state) ||
    sessionDeliveryHold(runtime, first?.monitoring ? null : live.primaryAgent?.state);
  if (hold) return { woken: false, via: hold, role, label, queued_count: bundle.count };
  const latestMcpMtimeMs = getLatestMcpSourceMtimeMs();
  const drift = computeMemberConfigDrift(member, {
    latestMcpSourceMtimeMs: latestMcpMtimeMs,
    sessionRecord,
  });

  // =========================================================================
  // TIER 1 HARD LOCK: `lead` (总负责人) & `pm` (总控) — HUMAN-ONLY NEW SESSION
  // =========================================================================
  if (isGovernanceRole(role)) {
    if (!boundSessionId) {
      runImmediateTransaction(db, (tx) => {
        // Nothing was sent. Preserve the attempt count and never overwrite
        // an uncertain receipt or rewrite the same hint on every poll.
        const hint = role === 'pm'
          ? 'governance_session_unbound:请手动打开总控对话，多条对话请在面板选择主会话'
          : 'governance_session_unbound:请手动打开对话并点击「绑定主会话」';
        const mark = tx.prepare(`UPDATE pending_deliveries SET last_error=?,updated_at=?
          WHERE id=? AND target_role=? AND status='QUEUED'
            AND last_error IS NOT 'receipt_unknown' AND last_error IS NOT ?`);
        for (const id of bundle.ids) mark.run(hint,nowIso,id,role,hint);
      });
      await notifyHumanOnce(orca, `gov-unbound:${projectId}:${role}`, {
        title: `Team-Hub · ${projectName || projectId}（需绑定主会话）`,
        body: role === 'pm'
          ? `总控暂存 ${bundle.count} 条消息。请手动打开总控对话，唯一核实后会自动绑定。多条或无法核实时请在面板选择主会话。`
          : `【${label}】未绑定主会话，已阻止自动新开！队列中暂存 ${bundle.count} 条消息，请手动打开对话并在 Team-Hub 面板点击「绑定主会话」。`,
        cooldownMs: 90_000,
      });
      return {
        woken: false,
        via: 'governance_waiting_human_bind',
        role,
        label,
        queued_count: bundle.count,
      };
    }

    if (!route && drift.drifted) {
      await notifyHumanOnce(orca, `gov-drift:${projectId}:${role}:${boundSessionId}`, {
        title: `Team-Hub · ${projectName || projectId}（配置/MCP 已更新）`,
        body: `【${label}】主会话 #${shortSid(boundSessionId)}：${drift.reasons.join('；')}。${drift.mcp_drifted ? '请在原聊天核实 team_status 的运行版本，恢复方法见面板。' : '可在原对话中切换，无需重新绑定。'}`,
        cooldownMs: 5 * 60_000,
      });
    }

    if (verifyChat) {
      // After all waits (including drift alerts), read the host then the CLI
      // again. No asynchronous work between the final checks and dispatch.
      const currentTree = await ownerWorkspace(orca, projectId, member, null, autoPm);
      if (!currentTree || currentTree.workspaceId !== binding.workspaceId || currentTree.worktreeId !== binding.worktreeId ||
          currentTree.evidence !== binding.evidence) {
        return { woken: false, via: 'queued_for_inventory', role, label, queued_count: bundle.count };
      }
      const current = await inspectWorkspaceLiveSessions(orca, currentTree.workspaceId, boundSessionId);
      const fresh = await loadChats(inventoryOptions);
      // Rebuild only the selected IDs after the last asynchronous read. This
      // also removes expired finals before checking identity and freshness.
      bundle = currentBundle(db,role,bundle,first.monitoring);
      if (!bundle) return {woken:false,via:'superseded',role};
      const last = fresh && observe(fresh, current, readBound(), currentTree);
      const profile = db.prepare('SELECT * FROM member_profiles WHERE role=?').get(role);
      const selected = last && route ? pick(fresh) : null;
      if (!last || last.identity !== first.identity || !registrationCurrent(currentTree.source) ||
          (currentTree.workspaceId && !registeredOwnerTree(projectId, member)) ||
          !profile?.enabled || profile.manual_only || profile.chat_channel !== member.chat_channel ||
          (autoPm && (profile.preferred_surface !== 'chat' || profile.tier !== 'pm')) ||
          canonPath(profile.worktree_path) !== canonPath(resolved.path) ||
          profile.orca_workspace_id !== member.orca_workspace_id ||
          profile.orca_chat_session_id !== member.orca_chat_session_id ||
          (role === 'pm' && isMergedPmGovernance(db) !== Boolean(member.merged_governance)) ||
          (route && (selected?.id !== boundSessionId || selected.hold))) {
        return { woken: false, via: 'queued_for_inventory', role, label, queued_count: bundle.count };
      }
    } else {
      bundle = currentBundle(db,role,bundle);
      if (!bundle) return {woken:false,via:'superseded',role};
    }
    const fallback = Boolean(route && requested !== boundSessionId);
    const note = fallback ? '原发起对话不可用，交给同项目上次使用的总负责人。\n' + bundle.body : bundle.body;
    const handoffBody = buildRoleHandoffMessage(member, resolved.path, note, {
      isNewSession: false,
    });
    const sent = await sendMessageToOrcaChat({
      sessionId: boundSessionId,
      subject: bundle.subject || `Team-Hub · ${label}`,
      body: handoffBody,
      type: 'handoff',
    });

    if (sent.delivered) {
      runImmediateTransaction(db, (tx) => {
        touchPrimarySessionUsed(tx, role, { sessionId: boundSessionId, nowIso });
        markDeliveriesDelivered(tx, bundle.ids, { nowIso });
      });
      recordWakeEvent(
        db,
        projectId,
        {
          target_role: role,
          via: 'orchestration_send',
          session_id: boundSessionId,
          requested_session_id: requested || null, fallback, delivery_ids: bundle.ids,
          bundled_count: bundle.count,
          trigger_event_id: bundle.trigger_event_id,
        },
        nowIso
      );
      if (bundle.urgent) {
        await notifyHumanOnce(orca, `urgent:${projectId}:${role}:${bundle.trigger_event_id || nowIso}`, {
          title: `Team-Hub · ${projectName || projectId}`,
          body: `已投递给【${label}】主会话 #${shortSid(boundSessionId)}：${bundle.subject}`,
          cooldownMs: 10_000,
        });
      }
      return {
        woken: true,
        via: 'orchestration_send',
        role,
        label,
        sessionId: boundSessionId,
        bundled: bundle.count,
      };
    }

    const inventory = route && sent.unreachable && !sent.uncertain && readOrcaChat(boundSessionId);
    if (inventory && !inventory.record?.tab_open) {
      return deliverCoalescedBundleForRole(orca, {
        db, projectId, projectName, role, bundle, focus, loadChats, skip: [...skip, route.id],
      });
    }
    // Delivery failed for `lead`/`pm`: HARD LOCK — NEVER silently launch a new tab!
    // Retain messages in `pending_deliveries` and alert human loudly.
    runImmediateTransaction(db, (tx) => {
      recordDeliveryAttemptError(tx, bundle.ids, {
        errorMessage: sent.uncertain ? 'receipt_unknown' : `governance_session_unreachable:${sent.errorCode || sent.reason || 'unreachable'}`,
        nowIso,
      });
    });
    await notifyHumanOnce(orca, `gov-unreach:${projectId}:${role}:${boundSessionId}`, {
      title: `Team-Hub · ${projectName || projectId}（请核对收件状态）`,
      body: sent.uncertain ? '回执不明确，已暂停重复发送，请核对收件对话。' :
        `【${label}】对话 #${shortSid(boundSessionId)} 暂不可达，保留 ${bundle.count} 条消息。`,
      cooldownMs: 90_000,
    });
    return {
      woken: false,
      via: 'governance_unreachable_retained',
      role,
      label,
      sessionId: boundSessionId,
      queued_count: bundle.count,
      error: sent.reason,
    };
  }

  // =========================================================================
  // TIER 2 WORKERS: Long-term primary reuse; new session ONLY in safe gated scenarios
  // =========================================================================
  const rotationCheck = canRoleRotateSessionNow(db, role);

  let rotateBecause = null;
  let viaTag = 'orca_cli_cold_start';

  if (!boundSessionId) {
    rotateBecause = '首次冷启动：建立本角色唯一长期主会话。';
    viaTag = 'orca_cli_cold_start';
  } else if (bundle.rotate_requested && rotationCheck.allowed) {
    rotateBecause = '总控 pm 显式要求跨阶段轮换主会话（rotate_session=true）。';
    viaTag = 'orca_cli_pm_rotated';
  } else if (drift.model_drifted && rotationCheck.allowed) {
    rotateBecause = `技术自动衔接：${drift.reasons.join('；')}（当前空闲，平滑重建唯一主会话并保留持久记忆卡）。`;
    viaTag = 'orca_cli_model_change_handoff';
  } else if (bundle.rotate_requested && !rotationCheck.allowed) {
    orca.log(`Blocked worker session rotation for ${role}: ${rotationCheck.reason}`);
  } else if (drift.model_drifted && !rotationCheck.allowed) {
    orca.log(`Deferred drift handoff for ${role} until rework/release finishes: ${rotationCheck.reason}`);
  }

  if (rotateBecause) {
    const newSessionPrompt = buildRoleHandoffMessage(member, resolved.path, bundle.body, {
      isNewSession: true,
      rotationReason: rotateBecause,
    });
    const launched = await launchMemberSession(orca, {
      projectId,
      resolved,
      prompt: newSessionPrompt,
      focus,
      triggerSource: 'orca_worker',
    });
    if (role === 'retro' && !launched.sessionId) {
      runImmediateTransaction(db, tx => recordDeliveryAttemptError(tx, bundle.ids, { errorMessage: 'receipt_unknown' }));
      return { woken: false, via: 'receipt_unknown', role };
    }
    runImmediateTransaction(db, (tx) => {
      markDeliveriesDelivered(tx, bundle.ids, { nowIso });
    });
    recordWakeEvent(
      db,
      projectId,
      {
        target_role: role,
        via: viaTag,
        previous_session_id: boundSessionId,
        session_id: launched.sessionId || null,
        rotation_reason: rotateBecause,
        bundled_count: bundle.count,
        trigger_event_id: bundle.trigger_event_id,
      },
      nowIso
    );
    return {
      woken: true,
      via: viaTag,
      role,
      label,
      sessionId: launched.sessionId || null,
      bundled: bundle.count,
    };
  }

  // Default 95%+ path: deliver ONE coalesced message to the existing primary session!
  const reuseBody = buildRoleHandoffMessage(member, resolved.path, bundle.body, {
    isNewSession: false,
  });
  const sent = await sendMessageToOrcaChat({
    sessionId: boundSessionId,
    subject: bundle.subject || `Team-Hub · ${label}`,
    body: reuseBody,
    type: 'handoff',
  });

  if (sent.delivered) {
    runImmediateTransaction(db, (tx) => {
      touchPrimarySessionUsed(tx, role, { sessionId: boundSessionId, nowIso });
      markDeliveriesDelivered(tx, bundle.ids, { nowIso });
    });
    recordWakeEvent(
      db,
      projectId,
      {
        target_role: role,
        via: 'orchestration_send',
        session_id: boundSessionId,
        bundled_count: bundle.count,
        trigger_event_id: bundle.trigger_event_id,
      },
      nowIso
    );
    return {
      woken: true,
      via: 'orchestration_send',
      role,
      label,
      sessionId: boundSessionId,
      bundled: bundle.count,
    };
  }

  if (sent.uncertain) {
    runImmediateTransaction(db, tx => recordDeliveryAttemptError(tx, bundle.ids, { errorMessage: 'receipt_unknown' }));
    return { woken: false, via: 'receipt_unknown', role };
  }

  // Scenario 1 recovery for Workers: original primary session genuinely closed/unreachable -> rebuild ONE session
  // A provider handover can briefly reject mail even though the chat is still open.
  if (sent.unreachable && !lookupOrcaSessionRecord(boundSessionId)?.tab_open) {
    const recoveryReason = `原主会话 #${shortSid(boundSessionId)} 已关闭或不可达（${sent.errorCode || 'unreachable'}），自动重建唯一主会话并带入持久记忆卡。`;
    const recoveryPrompt = buildRoleHandoffMessage(member, resolved.path, bundle.body, {
      isNewSession: true,
      rotationReason: recoveryReason,
    });
    const launched = await launchMemberSession(orca, {
      projectId,
      resolved,
      prompt: recoveryPrompt,
      focus,
      triggerSource: 'orca_worker',
    });
    if (role === 'retro' && !launched.sessionId) {
      runImmediateTransaction(db, tx => recordDeliveryAttemptError(tx, bundle.ids, { errorMessage: 'receipt_unknown' }));
      return { woken: false, via: 'receipt_unknown', role };
    }
    runImmediateTransaction(db, (tx) => {
      markDeliveriesDelivered(tx, bundle.ids, { nowIso });
    });
    recordWakeEvent(
      db,
      projectId,
      {
        target_role: role,
        via: 'orca_cli_unreachable_recovery',
        previous_session_id: boundSessionId,
        session_id: launched.sessionId || null,
        rotation_reason: recoveryReason,
        bundled_count: bundle.count,
        trigger_event_id: bundle.trigger_event_id,
      },
      nowIso
    );
    return {
      woken: true,
      via: 'orca_cli_unreachable_recovery',
      role,
      label,
      sessionId: launched.sessionId || null,
      bundled: bundle.count,
    };
  }

  // Transient error: keep QUEUED and retry next tick without opening duplicate tabs
  runImmediateTransaction(db, (tx) => {
    recordDeliveryAttemptError(tx, bundle.ids, {
      errorMessage: sent.reason || 'transient_send_error',
      nowIso,
    });
  });
  return {
    woken: false,
    via: 'retry_queued',
    role,
    label,
    error: sent.reason,
  };
}

/**
 * Drains all `QUEUED` pending deliveries across projects (or one specific project),
 * coalescing multiple queued events per role into ONE delivery once the role is idle.
 */
async function drainPendingDeliveries(orca, { projectId = null, targetRole = null, focus = false } = {}) {
  if (drainingDeliveries || webAutoPushBusy) return { skipped: true, results: [] };
  drainingDeliveries = true;
  // Ordinary deliveries share a snapshot. Owner reports need independent reads.
  let chats;
  const loadChats = options => options?.forDelivery
    ? listLiveOrcaAgentsViaCli(options) : (chats ??= listLiveOrcaAgentsViaCli());
  const results = [];
  let anyChanged = false;

  try {
    const projects = projectId
      ? listRegisteredProjects().filter((p) => p.project_id === projectId)
      : listRegisteredProjects();

    for (const p of projects) {
      try {
        const entry = await getProjectDbById(p.project_id);
        if (!entry) continue;
        const queuedRows = listQueuedDeliveries(entry.db, targetRole || null);
        if (queuedRows.length === 0) continue;

        const byRole = new Map();
        for (const r of queuedRows) {
          if (!byRole.has(r.target_role)) byRole.set(r.target_role, []);
          byRole.get(r.target_role).push(r);
        }

        for (const [role] of byRole.entries()) {
          // Prune provably obsolete queued deliveries (e.g. already-merged task notices) BEFORE waking!
          const pruned = runImmediateTransaction(entry.db, (tx) =>
            pruneObsoleteQueuedDeliveries(tx, role)
          );
          if (pruned.pruned_ids.length > 0) {
            anyChanged = true;
          }
          const specialist = SPECIALISTS.includes(role);
          const scheduled = specialist || role === 'retro' || pruned.kept_rows.some(r => r.dedup_key?.startsWith('handoff:'));
          const auto = !scheduled || (await readPluginSettings(orca)).autoWakeOnHandoff;
          const eligible = pruned.kept_rows.filter(r => r.last_error !== 'receipt_unknown' &&
            (auto || !r.dedup_key?.startsWith('handoff:')));
          if (!eligible.length || (role === 'retro' && !auto)) continue;
          let retryLayout = false;
          if (role === 'retro' || specialist) {
            const member = entry.db.prepare(
              'SELECT enabled, manual_only, on_demand, orca_chat_session_id FROM member_profiles WHERE role = ?'
            ).get(role);
            if (!member) {
              if (!auto || !await ensureOnDemandMember(p.project_id, role)) continue;
              const initial = await applyLayoutAfterProvision(orca, p.project_id, [role], { beforeLaunch: true });
              retryLayout = layoutIncomplete(initial);
            } else if (auto && member.enabled && !member.manual_only && member.on_demand && !member.orca_chat_session_id) {
              // A previous worker may have stopped between Git provisioning and launch.
              retryLayout = true;
            }
          }
          for (const rows of groupDeliveries(eligible)) {
            const bundle = coalesceQueuedDeliveriesForRole(rows);
            if (!bundle) continue;
            try {
              const res = await deliverCoalescedBundleForRole(orca, {
                db: entry.db,
                loadChats,
                projectId: p.project_id,
                projectName: p.name,
                role,
                bundle,
                pmAlreadyPrompted: role === 'pm' && rows.every(r=>r.last_error?.startsWith('governance_session_unbound:')),
                focus,
              });
              results.push({ project_id: p.project_id, project_name: p.name, ...res });
              if (
                res.woken ||
                res.newly_parked ||
                res.via === 'human_desktop_notify_only' ||
                res.via === 'governance_waiting_human_bind' ||
                res.via === 'governance_unreachable_retained'
              ) {
                anyChanged = true;
              }
            } catch (err) {
              orca.log(`drain delivery for ${p.name}/${role} failed: ${err.message}`);
              results.push({
                project_id: p.project_id,
                project_name: p.name,
                role,
                woken: false,
                error: err.message,
              });
            }
          }
          // Launch can make a Git worktree visible to Orca. Retry only layout,
          // outside the send loop, so even an uncertain receipt is never replayed.
          if (retryLayout) await applyLayoutAfterProvision(orca, p.project_id, [role]);
        }
      } catch (err) {
        orca.log(`drainPendingDeliveries error (${p.project_id}): ${err.message}`);
      }
    }

    if (anyChanged) {
      orca.panels.post('team-hub.updated', {
        reason: 'deliveries_drained',
        projectId: projectId || null,
        utc_now: utcNow(),
      });
    }
  } finally {
    drainingDeliveries = false;
  }

  return {
    utc_now: utcNow(),
    woken_count: results.filter((r) => r.woken).length,
    results,
  };
}

/**
 * Enqueues a single wake request into `pending_deliveries` and immediately attempts a drain.
 */
async function wakeRoleInOrca(
  orca,
  {
    projectId,
    projectName,
    role,
    subject,
    note,
    taskId, epicId, purpose, reasonKey,
    focus = false,
  }
) {
  const entry = await getProjectDbById(projectId);
  if (!entry) {
    return { woken: false, via: 'project_not_found', role };
  }
  const nowIso = utcNow();
  const queued = runImmediateTransaction(entry.db, tx =>
    enqueuePanelNotice(tx,{role,note,subject,taskId,epicId,purpose,reasonKey,nowIso}));
  if (queued.recorded) return {woken:false, via:queued.id ? 'coalesced' : 'recorded', role};

  const drain = await drainPendingDeliveries(orca, {
    projectId,
    targetRole: role,
    focus,
  });
  const matched = (drain.results || []).find((r) => r.role === role);
  return (
    matched || {
      woken: false,
      via: 'queued',
      role,
      project_name: projectName,
    }
  );
}

export async function maybeAutoWakeOnNewEvents(orca, settings) {
  if (watchingEvents) return;
  watchingEvents = true;
  try {
    const unbound = [];
    const projects = listRegisteredProjects();
    for (const p of projects) {
      try {
        const entry = await getProjectDbById(p.project_id);
        if (!entry) continue;
        if (orca.host.has('workspace.list') && orca.host.has('agents.list')) {
          const member = entry.db.prepare(`SELECT * FROM member_profiles WHERE role='pm' AND tier='pm'
            AND enabled=1 AND manual_only=0 AND chat_channel='orca' AND preferred_surface='chat'
            AND worktree_path IS NOT NULL AND (orca_chat_session_id IS NULL OR orca_chat_session_id='')`).get();
          if (member) unbound.push({entry,member});
        }
        const latest = entry.db.prepare(`SELECT MAX(id) AS max_id FROM events`).get();
        const maxId = Number(latest?.max_id || 0);

        if (!lastSeenEventByProject.has(p.project_id)) {
          lastSeenEventByProject.set(p.project_id, maxId);
          continue;
        }

        const prevId = lastSeenEventByProject.get(p.project_id);
        if (maxId <= prevId) continue;

        const newEvents = entry.db
          .prepare(`SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 40`)
          .all(prevId);

        let boardChanged = false;
        const enqueueItems = [];
        const mergedPm = isMergedPmGovernance(entry.db);
        const topGovRole = mergedPm ? 'pm' : 'lead';
        const topGovLabel = mergedPm ? '总控 (pm · 兼负责人)' : '总负责人 (lead)';

        for (const ev of newEvents) {
          if (ev.event_type === 'ROLE_WAKE_DISPATCHED') continue;
          boardChanged = true;
          const payload = parseJsonSafe(ev.payload_json, {});
          if (ev.event_type === 'EPIC_READY_FOR_LEAD' && !entry.db.prepare(
            "SELECT 1 FROM epics WHERE id=? AND status='READY_FOR_LEAD' AND ?=(SELECT MAX(id) FROM events WHERE epic_id=? AND event_type='EPIC_READY_FOR_LEAD')"
          ).get(ev.epic_id,ev.id,ev.epic_id)) continue;

          // Desktop alerts for high-priority escalations & Epic ready
          if (
            (ev.event_type === 'TASK_AUTO_ESCALATED' ||
              ev.event_type === 'TASK_LEASE_EXPIRED_ESCALATED' ||
              ev.event_type === 'TASK_ESCALATED' ||
              ev.event_type === 'EPIC_READY_FOR_LEAD') &&
            orca.host.has('notifications.show')
          ) {
            await orca.host
              .call('notifications.show', {
                title: `Team-Hub · ${p.name}`,
                body:
                  ev.event_type === 'EPIC_READY_FOR_LEAD'
                    ? `Epic ${ev.epic_id} 已全部合并，待${topGovLabel}终审汇报。`
                    : `工单 ${ev.task_id} 已升级至 NEEDS_LEAD，请由${topGovLabel}裁决。`,
              })
              .catch(() => {});
          }

          // Current senders decide and persist delivery atomically. Only old
          // events without an outbox decision need reconstruction.
          if (ev.event_type === 'ROLE_NOTIFY_REQUESTED' && payload.target_role) {
            if (payload.queued || payload.recorded) continue;
            const effectiveTargetRole =
              mergedPm && payload.target_role === 'lead' ? 'pm' : payload.target_role;
            if (effectiveTargetRole === ev.actor_role && payload.target_role === 'lead' && mergedPm) {
              continue;
            }
            enqueueItems.push({
              role: effectiveTargetRole,
              dedupKey: `notify:${ev.id}`,
              subject: `来自 ${payload.from_role || ev.actor_role} 的唤醒通知`,
              note: `${payload.message || '请查看最新 Team-Hub 账本并推进下一步。'}（发起方：${payload.from_role || ev.actor_role}${ev.epic_id ? ` · ${ev.epic_id}` : ''}${ev.task_id ? ` · ${ev.task_id}` : ''}）`,
              triggerEventId: ev.id,
              urgent: Boolean(payload.urgent),
              rotateRequested: Boolean(payload.rotate_session),
            });
            continue;
          }

          // Pausing automatic delegation does not suspend an outstanding human gate.
          if (!settings.autoWakeOnHandoff && ev.event_type !== 'HUMAN_DECISION_REQUESTED') continue;

          if (ev.event_type === 'EPIC_CREATED') {
            // In 2-tier merged mode, `pm` created the Epic itself — never self-ping `pm` redundantly.
            if (ev.actor_role !== 'pm') {
              enqueueItems.push({
                role: 'pm',
                dedupKey: `epic:${ev.epic_id}:created`,
                subject: `新 Epic 立项：${ev.epic_id}`,
                note: `已立项 ${ev.epic_id}「${payload.title || ''}」（集成分支：${payload.integration_branch || ''}）。请调用 team_status 读取 arch_spec、决策和分工提醒。纯评审由负责人亲审，确认实施范围后按可验收结果拆单，代码任务再初始化集成分支。`,
                triggerEventId: ev.id,
              });
            }
          } else if (['TASK_CREATED','TASK_OWNER_APPROVED'].includes(ev.event_type) && ev.task_id) {
            const snap = await getProjectBoardById(p.project_id, { includeEvents: false, sweep: false });
            const createdTask = (snap.tasks || []).find((t) => t.id === ev.task_id);
            if (createdTask?.is_ready && (createdTask.auto_dispatch || createdTask.manual_only)) {
              enqueueItems.push({
                role: createdTask.assignee_role,
                dedupKey: `task:${createdTask.id}:ready`,
                subject: `新工单派发：${createdTask.id}`,
                note: `总控已为你分配就绪工单 ${createdTask.id}「${createdTask.title}」。请调用 task_claim 认领并读取约束。${createdTask.delivery_kind === 'artifact' ? '交付可核验成果和 artifact_refs。' : '独立分支实现、测试并提交。'}`,
                triggerEventId: ev.id,
                rotateRequested: Boolean(payload.rotate_session),
              });
            }
          } else if (ev.event_type === 'TASK_SUBMITTED') {
            enqueueItems.push({
              role: 'pm',
              dedupKey: `task:${ev.task_id}:submitted`,
              subject: `工单待验收：${ev.task_id}`,
              note: `执行者 ${ev.actor_role} 已提交工单 ${ev.task_id}。${payload.delivery_kind === 'artifact' ? '复核交付引用与证据，通过后用 merge_notes 记录验收。' : `检查分支 ${payload.branch_name || ''} @ ${payload.commit_sha || ''} 与测试，通过后合并。`}`,
              triggerEventId: ev.id,
            });
          } else if (ev.event_type === 'TASK_CHANGES_REQUESTED' && ev.task_id) {
            const snap = await getProjectBoardById(p.project_id, { includeEvents: false, sweep: false });
            const rejTask = (snap.tasks || []).find((t) => t.id === ev.task_id);
            if (rejTask) {
              enqueueItems.push({
                role: rejTask.assignee_role,
                dedupKey: `task:${rejTask.id}:rework`,
                subject: `工单退回重修：${rejTask.id}`,
                note: `总控退回了工单 ${rejTask.id}「${rejTask.title}」，意见：${payload.review_notes || rejTask.review_notes || '请查看 review_notes'}。请在当前主会话直接重新认领修复并提交（保留完整返工上下文）。`,
                triggerEventId: ev.id,
                rotateRequested: false,
              });
            }
          } else if (
            ev.event_type === 'TASK_FORCE_UNLOCKED' ||
            ev.event_type === 'HUMAN_TASK_FORCE_UNLOCKED' ||
            ev.event_type === 'TASK_ARBITRATED' ||
            ev.event_type === 'HUMAN_TASK_ARBITRATED'
          ) {
            if (ev.task_id) {
              const snap = await getProjectBoardById(p.project_id, { includeEvents: false, sweep: false });
              const t = (snap.tasks || []).find((x) => x.id === ev.task_id);
              if (t && t.is_ready) {
                enqueueItems.push({
                  role: t.assignee_role,
                  dedupKey: `task:${t.id}:unlocked`,
                  subject: `工单已解锁/裁决复工：${t.id}`,
                  note: `工单 ${t.id}「${t.title}」已解锁或完成裁决，请调用 team_status / task_claim 查看最新裁决意见并继续执行。`,
                  triggerEventId: ev.id,
                });
              }
            }
          } else if (ev.event_type === 'TASK_MERGED') {
            const snap = await getProjectBoardById(p.project_id, { includeEvents: false, sweep: false });
            // Only a real dependent can have become ready at this merge.
            const unlocked = new Set(entry.db.prepare(
              'SELECT task_id FROM task_dependencies WHERE depends_on_task_id=?'
            ).all(ev.task_id).map(row => row.task_id));
            for (const ready of snap.queues.autonomous_dispatchable) {
              if (unlocked.has(ready.id) && ready.assignee_role !== 'agy_seo') {
                enqueueItems.push({
                  role: ready.assignee_role,
                  dedupKey: `task:${ready.id}:ready`,
                  subject: `上游合并解锁工单：${ready.id}`,
                  note: `上游工单 ${ev.task_id} 已合并，你的工单 ${ready.id}「${ready.title}」现已就绪，请认领并按交付类型执行。`,
                  triggerEventId: ev.id,
                });
              }
            }
          } else if (ev.event_type === 'HUMAN_DECISION_REQUESTED') {
            if (!entry.db.prepare("SELECT 1 FROM human_decisions WHERE id=? AND status='PENDING'")
              .get(payload.human_decision_id)) continue;
            const roleLbl = payload.role === 'pm' ? '总控' : '总负责人';
            const qPreview = String(payload.question || '需要你拍板确认').slice(0, 140);
            await notifyHumanOnce(orca, `hdec:${p.project_id}:${payload.human_decision_id || ev.id}`, {
              title: `🔔【等你拍板】${p.name} · ${roleLbl}`,
              body: qPreview,
              cooldownMs: 30_000,
            });
            await refreshStatusBar(orca);
            orca.panels.post('team-hub.updated', {
              reason: 'human_decision_requested',
              projectId: p.project_id,
              utc_now: utcNow(),
            });
          } else if (
            ev.event_type === 'TASK_AUTO_ESCALATED' ||
              ev.event_type === 'TASK_LEASE_EXPIRED_ESCALATED' ||
            ev.event_type === 'TASK_ESCALATED' ||
            ev.event_type === 'EPIC_READY_FOR_LEAD'
          ) {
            // In 2-tier merged mode (`topGovRole === 'pm'`), skip self-waking `pm` for actions `pm` itself just triggered
            const skipSelfWake = mergedPm && ev.actor_role === 'pm' &&
              !['TASK_AUTO_ESCALATED','EPIC_READY_FOR_LEAD'].includes(ev.event_type);
            if (!skipSelfWake) {
              enqueueItems.push({
                role: topGovRole,
                dedupKey:
                  ev.event_type === 'EPIC_READY_FOR_LEAD'
                    ? `epic:${ev.epic_id}:ready_for_lead`
                    : `task:${ev.task_id}:escalated`,
                subject:
                  ev.event_type === 'EPIC_READY_FOR_LEAD'
                    ? `Epic 待终审：${ev.epic_id}`
                    : `死锁单待裁决：${ev.task_id}`,
                note:
                  ev.event_type === 'EPIC_READY_FOR_LEAD'
                    ? `Epic ${ev.epic_id} 工单已合并。请核对原件与独验证据，亲自终验。内容未变时复用已有验证，仅复核变化与风险。`
                    : `工单 ${ev.task_id} 触发升级（NEEDS_LEAD），请查看上下文并通过 task_arbitrate(action="resolve") 裁决${mergedPm ? '（如需用户拍板可调用 decision_record(action="ask_human")）' : ''}。`,
                triggerEventId: ev.id,
                // The desktop alert above already covers this exact event.
                urgent: false,
              });
            }
          }
        }

        if (enqueueItems.length > 0) {
          const nowIso = utcNow();
          runImmediateTransaction(entry.db, (tx) => {
            for (const item of enqueueItems) {
              enqueuePendingDelivery(tx, {
                targetRole: item.role,
                triggerEventId: item.triggerEventId,
                dedupKey: item.dedupKey,
                subject: item.subject,
                body: item.note,
                urgent: Boolean(item.urgent),
                rotateRequested: Boolean(item.rotateRequested),
                nowIso,
              });
            }
          });
        }

        lastSeenEventByProject.set(p.project_id, newEvents.at(-1)?.id ?? prevId);
        if (boardChanged) {
          orca.panels.post('team-hub.updated', {
            reason: 'events_changed',
            projectId: p.project_id,
            utc_now: utcNow(),
          });
        }
      } catch (err) {
        orca.log(`event watcher error (${p.project_id}): ${err.message}`);
      }
    }

    const pending = new Set(unbound.map(({entry})=>entry.dbPath));
    for (const key of pendingPmProbes.keys()) if (!pending.has(key)) pendingPmProbes.delete(key);
    if (unbound.length) {
      const tabs = openOrcaChatTabs();
      for (const {entry,member} of unbound) {
        try { await discoverPm(orca,entry,member,tabs); }
        catch { /* Incomplete or changing evidence: leave the binding empty and retry. */ }
      }
    }

    // Always attempt draining queued deliveries on every tick (coalesces while working, delivers once done!)
    await drainPendingDeliveries(orca);
  } finally {
    watchingEvents = false;
  }
}

const RECONCILE_COOLDOWN_MS = 10 * 60_000;

function wasRecentlyWokenForTag(
  db,
  role,
  dedupTag,
  { subject = '', cooldownMs = RECONCILE_COOLDOWN_MS } = {}
) {
  try {
    const cutoffIso = new Date(Date.now() - cooldownMs).toISOString();
    // 1) Check `pending_deliveries` first: if the exact reconcile dedup_key OR identical subject
    //    is already QUEUED or was already dispatched within the cooldown window (e.g. via live
    //    `TASK_SUBMITTED` right before a plugin restart), do NOT re-enqueue a duplicate reminder!
    const reconcileKey = `reconcile:${dedupTag}`;
    const existingDelivery = db
      .prepare(
        `SELECT id FROM pending_deliveries
         WHERE target_role = ?
           AND (dedup_key = ? OR (? != '' AND subject = ?))
           AND (status = 'QUEUED' OR created_at >= ? OR delivered_at >= ?)
         LIMIT 1`
      )
      .get(role, reconcileKey, subject || '', subject || '', cutoffIso, cutoffIso);
    if (existingDelivery) return true;

    // 2) Legacy check against ROLE_WAKE_DISPATCHED audit events
    const recent = db
      .prepare(
        `SELECT payload_json, created_at FROM events
         WHERE event_type = 'ROLE_WAKE_DISPATCHED' AND created_at >= ?
         ORDER BY id DESC LIMIT 40`
      )
      .all(cutoffIso);
    for (const row of recent) {
      const p = parseJsonSafe(row.payload_json, {});
      if (p.target_role !== role) continue;
      if (Array.isArray(p.dedup_tags) && p.dedup_tags.includes(dedupTag)) return true;
      if (p.dedup_tag && p.dedup_tag === dedupTag) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Idempotent startup dependency cache sync across all registered projects' existing worktrees.
 * Ensures pre-existing worktrees automatically pick up nested `node_modules` without overwriting real dirs.
 */
async function syncAllProjectsDependenciesOnStartup(orca) {
  const projects = listRegisteredProjects();
  for (const p of projects) {
    try {
      const res = await syncProjectDependencies({
        projectId: p.project_id,
        recordIfZero: false,
        actorSource: 'orca_worker',
      });
      if (res.total_linked > 0) {
        orca.log(
          `Startup dep sync (${p.name}): linked ${res.total_linked} shared dep(s) across ${res.worktree_count} worktree(s).`
        );
      }
    } catch (err) {
      orca.log(`Startup dep sync skipped (${p.project_id}): ${err.message}`);
    }
  }
}

let previousRuntimeSummary = '';

/**
 * Periodic check for:
 * 1) Runtime model anomalies (quota/capacity limit, auth expiry, context overflow, API errors)
 * 2) Governance (`lead` / `pm`) config/MCP drift
 * 3) Automatic detection of `lead` / `pm` waiting on a human decision in chat (even if the agent
 *    forgot to call `decision_record(action="ask_human")`), plus auto-clear once human replies!
 */
export async function monitorGovernanceDriftAndContext(orca) {
  const runtimeSummary = [];
  const projects = listRegisteredProjects();
  const latestMcpMtimeMs = getLatestMcpSourceMtimeMs();
  const allCliAgents = await listLiveOrcaAgentsViaCli().catch(() => []);
  const cliBySessionId = new Map(
    allCliAgents.filter((a) => a && a.orcaSessionId).map((a) => [a.orcaSessionId, a])
  );
  const nowMs = Date.now();
  const MAX_AUTO_DETECT_AGE_MS = 12 * 60 * 60_000;
  let anyHumanDecisionChanged = false;

  for (const p of projects) {
    try {
      const entry = await getProjectDbById(p.project_id);
      if (!entry) continue;
      const snap = await getProjectBoardById(p.project_id, { includeEvents: false, sweep: false });
      const members = snap.members || [];
      const sessionIds = members.map((m) => m.orca_chat_session_id).filter(Boolean);
      const recordMap = lookupOrcaSessionRecordsBatch(sessionIds);
      const tailStateMap = lookupOrcaSessionTailStateBatch(sessionIds);
      // Registration order cannot identify the subject of a conversation.
      const activeEpicId = snap.epics?.length === 1 ? snap.epics[0].id : null;

      for (const m of members) {
        if (!m.orca_chat_session_id) continue;
        const rec = recordMap.get(m.orca_chat_session_id) || null;
        const liveCli = cliBySessionId.get(m.orca_chat_session_id) || null;
        if (rec?.tab_open && m.chat_channel !== 'web_ego') {
          acknowledgeAppliedPreset(entry.db, m, resolvePrimaryRuntime(m, rec, liveCli));
        }
        const activity = currentSessionActivity(rec, liveCli, tailStateMap.get(m.orca_chat_session_id));
        runtimeSummary.push([p.project_id, m.role, rec?.session_id, rec?.provider, rec?.model,
          rec?.effort, rec?.tab_open, rec?.staged_target, liveCli?.agent, liveCli?.state]);

        // Runtime anomaly detection for ALL roles (quota/capacity limit, auth expiry, context overflow, API error)
        if (rec?.tab_open || liveCli) {
          const anomaly = detectSessionRuntimeAnomaly({
            state: liveCli?.state || 'done',
            ...activity,
            updatedAtMs: liveCli?.updatedAt || rec?.last_activity_at_ms || null,
          });
          if (
            anomaly.has_error &&
            (!anomaly.observed_at_ms || nowMs - anomaly.observed_at_ms <= MAX_AUTO_DETECT_AGE_MS)
          ) {
            const notified = await notifyHumanOnce(
              orca,
              `runtime-anomaly:${p.project_id}:${m.role}:${m.orca_chat_session_id}:${anomaly.observed_at_ms || anomaly.code}`,
              {
                title: `🚨【模型异常停摆】${p.name} · ${m.label || m.role}`,
                body: `${anomaly.title}：${anomaly.message.slice(0, 140)}（打开 Team-Hub 可改模型并一键重唤醒）`,
                cooldownMs: 5 * 60_000,
              }
            );
            if (notified) anyHumanDecisionChanged = true;
          }
        }

        // Governance (`lead`/`pm`) checks: drift + automatic human-decision detection (skip while paused on web_ego)
        if (isGovernanceRole(m.role) && m.chat_channel !== 'web_ego') {
          const drift = computeMemberConfigDrift(m, {
            latestMcpSourceMtimeMs: latestMcpMtimeMs,
            sessionRecord: rec,
          });
          if (drift.drifted) {
            await notifyHumanOnce(
              orca,
              `gov-periodic-drift:${p.project_id}:${m.role}:${m.orca_chat_session_id}:${latestMcpMtimeMs}`,
              {
                title: `Team-Hub · ${p.name}（${m.label || m.role} 预设或 MCP 更新）`,
                body: `【${m.label || m.role}】主会话 #${shortSid(m.orca_chat_session_id)}：${drift.reasons.join('；')}。${drift.mcp_drifted ? '请在原聊天核实 team_status 的运行版本，恢复方法见面板。' : '可在原对话中切换，无需重新绑定。'}`,
                cooldownMs: 15 * 60_000,
              }
            );
          }

          // Automatic human-decision detection & auto-clear for Lead (and PM waiting/blocked)
          if (liveCli) {
            const pendingForRole = (snap.pending_human_decisions || []).filter(
              (hd) => hd.role === m.role
            );
            const liveUpdMs = Number(liveCli.updatedAt || 0);
            const topGovForProject = snap.top_governance_role || 'lead';
            const mainState = liveCli.workingMode === 'monitoring' && liveCli.mainAgentState
              ? liveCli.mainAgentState : liveCli.state;
            const detected =
              m.role === topGovForProject || mainState === 'waiting' || mainState === 'blocked'
                ? detectHumanDecisionNeededInMessage(activity.lastAssistantMessage, {
                    state: mainState,
                    role: m.role,
                  })
                : { needed: false };

            // Auto-clear older `auto_chat_detect` alerts if user already replied in chat directly
            for (const hd of pendingForRole) {
              if (hd.source !== 'auto_chat_detect' || hd.session_id !== m.orca_chat_session_id) continue;
              const hdMs = Date.parse(hd.created_at || 0);
              const userAlreadyMovedOn =
                (liveCli.state === 'working' && liveCli.workingMode !== 'monitoring') ||
                (liveUpdMs > hdMs + 5000 && !detected.needed && liveCli.workingMode !== 'monitoring');
              if (userAlreadyMovedOn) {
                runImmediateTransaction(entry.db, (tx) => {
                  resolveHumanDecision(tx, {
                    decisionId: hd.id,
                    status: 'ANSWERED',
                    replyText: '（检测到你已在对话窗口直接回复处理）',
                    nowIso: utcNow(),
                  });
                });
                anyHumanDecisionChanged = true;
              }
            }

            if (
              detected.needed &&
              liveUpdMs > 0 &&
              nowMs - liveUpdMs <= MAX_AUTO_DETECT_AGE_MS
            ) {
              const sourceKey = `chat:${m.orca_chat_session_id}:${liveUpdMs}`;
              const createdRes = runImmediateTransaction(entry.db, (tx) =>
                createHumanDecision(tx, {
                  epicId: activeEpicId,
                  role: m.role,
                  source: 'auto_chat_detect',
                  state: mainState,
                  sessionId: m.orca_chat_session_id,
                  sourceKey,
                  question: detected.question,
                  options: detected.options || [],
                  context: activity.lastAssistantMessage,
                  nowIso: utcNow(),
                })
              );
              if (createdRes.created) {
                anyHumanDecisionChanged = true;
              }
              // HUMAN_DECISION_REQUESTED owns the desktop alert. A later
              // observation of the same card must not issue a second one.
            }
          }
        }
      }
    } catch {
      // ignore non-fatal monitor error
    }
  }

  // A model/agent selection can change without an agent.status.changed event.
  const summary = JSON.stringify(runtimeSummary);
  if (previousRuntimeSummary && summary !== previousRuntimeSummary) {
    orca.panels.post('team-hub.updated', { reason: 'session_runtime_changed', utc_now: utcNow() });
  }
  previousRuntimeSummary = summary;
  if (anyHumanDecisionChanged) {
    await refreshStatusBar(orca);
    orca.panels.post('team-hub.updated', {
      reason: 'human_decision_detected',
      utc_now: utcNow(),
    });
  }
}

/**
 * Idempotent backlog reconciliation: catches pre-existing OPEN Epics (no tasks yet),
 * IN_REVIEW tasks, NEEDS_LEAD / READY_FOR_LEAD items, and ready autonomous PENDING tasks
 * that existed before a plugin restart or upgrade. Enqueues into `pending_deliveries`
 * and drains cleanly under the single-primary-session + governance hard-lock rules.
 */
export async function reconcilePendingBacklog(orca, { projectId = null, force = false } = {}) {
  const projects = projectId
    ? listRegisteredProjects().filter((p) => p.project_id === projectId)
    : listRegisteredProjects();

  let enqueuedCount = 0;

  for (const p of projects) {
    try {
      const entry = await getProjectDbById(p.project_id);
      if (!entry) continue;
      const snap = await getProjectBoardById(p.project_id, { includeEvents: false, sweep: true });
      const tasks = snap.tasks || [];
      const epics = snap.epics || [];
      const targets = [];

      const topGovBacklogRole = snap.top_governance_role || 'lead';
      // 1) OPEN Epic with 0 active (non-cancelled) tasks -> enqueue `pm`
      for (const ep of epics) {
        if (ep.status === 'OPEN') {
          if (topGovBacklogRole === 'pm' && ep.created_by === 'pm') continue;
          const activeCount = tasks.filter(
            (t) => t.epic_id === ep.id && t.status !== 'CANCELLED'
          ).length;
          if (activeCount === 0) {
            targets.push({
              role: 'pm',
              dedupTag: `epic:${ep.id}:open`,
              subject: `存量 Epic 待拆单：${ep.id}`,
              note: `存量巡检发现 ${ep.id}「${ep.title}」已立项且无工单。请调用 team_status 读取 arch_spec 与决策清单。纯评审由负责人亲审，明确实施时按验收目标派单。`,
            });
          }
        } else if (ep.status === 'READY_FOR_LEAD') {
          targets.push({
            role: topGovBacklogRole, epicId: ep.id,
            dedupTag: `epic:${ep.id}:ready`,
            subject: `Epic 待终审：${ep.id}`,
            note: `Epic ${ep.id}「${ep.title}」工单已合并，请核对原件与独验证据，亲自终验。内容未变时复用已有验证，仅复核变化与风险。`,
          });
        }
      }

      // 2) IN_REVIEW tasks -> enqueue `pm`; NEEDS_LEAD -> enqueue top governance role (`lead` or merged `pm`)
      for (const t of tasks) {
        if (t.status === 'IN_REVIEW') {
          targets.push({
            role: 'pm',
            dedupTag: `review:${t.id}:v${t.version || 1}`,
            subject: `工单待验收：${t.id}`,
            note: `工单 ${t.id}「${t.title}」正处于 IN_REVIEW 待验收，请立即检查提交与证据，通过后合并。`,
          });
        } else if (t.status === 'NEEDS_LEAD') {
          targets.push({
            role: topGovBacklogRole, epicId: t.epic_id, taskId: t.id,
            dedupTag: `escalated:${t.id}:v${t.version || 1}`,
            subject: `死锁单待裁决：${t.id}`,
            note: `工单 ${t.id}「${t.title}」处于 NEEDS_LEAD 待裁决状态，请查看原因并仲裁。`,
          });
        }
      }

      // 3) Ready autonomous tasks (PENDING / CHANGES_REQUESTED, strictly excluding agy_seo / manual_only)
      for (const ready of snap.queues?.autonomous_dispatchable || []) {
        if (ready.assignee_role === 'agy_seo') continue;
        targets.push({
          role: ready.assignee_role,
          dedupTag: `ready:${ready.id}:${ready.status}`,
          subject: `就绪工单待认领：${ready.id}`,
          note: `你有就绪工单 ${ready.id}「${ready.title}」等待执行。请调用 team_status / task_claim 认领并按规范完成提交。`,
        });
      }

      // 4) Manual foreground queue -> desktop notification only (NEVER auto-launch)
      const manualReady = snap.queues?.manual_foreground_queue || [];
      if (manualReady.length > 0 && orca.host.has('notifications.show')) {
        const manualTag = `manual:${manualReady.map((t) => t.id).join(',')}`;
        if (force || !wasRecentlyWokenForTag(entry.db, 'agy_seo', manualTag)) {
          await orca.host
            .call('notifications.show', {
              title: `Team-Hub · ${p.name}（人工前台待办）`,
              body: `有 ${manualReady.length} 条仅人工前台工单就绪：${manualReady.map((t) => t.id).join(', ')}`,
            })
            .catch(() => {});
        }
      }

      const nowIso = utcNow();
      runImmediateTransaction(entry.db, (tx) => {
        for (const item of targets) {
          // The durable receipt identifies this round even after a restart.
          // Subject and cooldown alone would mask a new submission or rework.
          // Preserve the live event identity and original owner when recovery
          // is the first producer of the acceptance request.
          const ready = item.epicId && !item.taskId && tx.prepare(
            "SELECT id FROM events WHERE event_type='EPIC_READY_FOR_LEAD' AND epic_id=? ORDER BY id DESC LIMIT 1"
          ).get(item.epicId);
          const queued = enqueuePendingDelivery(tx, {
            targetRole: item.role,
            targetSessionId: item.role === 'lead' ? reportAddress(tx, item) : null,
            triggerEventId: ready?.id ?? null,
            dedupKey: ready ? `epic:${item.epicId}:ready_for_lead` : `reconcile:${item.dedupTag}`,
            subject: item.subject,
            body: item.note,
            urgent: false,
            rotateRequested: false,
            nowIso,
          });
          if (queued && !queued.coalesced) enqueuedCount += 1;
        }
      });
    } catch (err) {
      orca.log(`backlog reconcile error (${p.project_id}): ${err.message}`);
    }
  }

  const drain = await drainPendingDeliveries(orca, { projectId });
  return {
    utc_now: utcNow(),
    checked_projects: projects.length,
    enqueued_count: enqueuedCount,
    woken_count: drain.woken_count || 0,
    results: drain.results || [],
  };
}

async function refreshStatusBar(orca) {
  if (!orca.host.has('statusBar.update')) return null;
  const overview = await buildProjectsOverview(orca);
  let totalProgress = 0;
  let totalReview = 0;
  let totalNeedsLead = 0;
  let totalMerged = 0;
  const totalHumanDecisions = (overview.pending_human_decisions || []).length;
  const totalWebPushes = (overview.pending_web_pushes || []).length;
  const totalRuntimeAnomalies = (overview.runtime_anomalies || []).length;

  for (const p of overview.projects) {
    if (!p.counts) continue;
    totalProgress += p.counts.IN_PROGRESS || 0;
    totalReview += p.counts.IN_REVIEW || 0;
    totalNeedsLead += p.counts.NEEDS_LEAD || 0;
    totalMerged += p.counts.MERGED || 0;
  }

  let text = 'Team-Hub';
  let tone = 'neutral';
  let icon = 'layers';
  if (totalRuntimeAnomalies > 0 && totalHumanDecisions > 0) {
    text = `Team-Hub: 🚨 ${totalRuntimeAnomalies}异常 · 🙋 ${totalHumanDecisions}拍板`;
    tone = 'danger';
    icon = 'warning';
  } else if (totalRuntimeAnomalies > 0) {
    text = `Team-Hub: 🚨 ${totalRuntimeAnomalies} 角色模型异常`;
    tone = 'danger';
    icon = 'warning';
  } else if (totalHumanDecisions > 0) {
    text = `Team-Hub: 🙋 ${totalHumanDecisions} 项等你拍板`;
    tone = 'danger';
    icon = 'warning';
  } else if (totalWebPushes > 0) {
    text = `Team-Hub: 📨 ${totalWebPushes} 项待推网页`;
    tone = 'warning';
    icon = 'layers';
  } else if (totalNeedsLead > 0) {
    text = `Team-Hub: ${totalNeedsLead} 待裁决`;
    tone = 'danger';
    icon = 'warning';
  } else if (totalReview > 0) {
    text = `Team-Hub: ${totalReview} 待验 · ${totalProgress} 执行中`;
    tone = 'warning';
    icon = 'layers';
  } else if (totalProgress > 0) {
    text = `Team-Hub: ${totalProgress} 执行中`;
    tone = 'accent';
    icon = 'activity';
  } else if (overview.projects.length > 0) {
    text = `Team-Hub: ${totalMerged} 已合并`;
    tone = 'success';
    icon = 'layers';
  }

  const tooltip =
    `Team-Hub (${overview.projects.length} 项目) · ` +
    (totalRuntimeAnomalies > 0 ? `模型异常 ${totalRuntimeAnomalies} · ` : '') +
    (totalHumanDecisions > 0 ? `等你拍板 ${totalHumanDecisions} · ` : '') +
    `执行中 ${totalProgress} · 待验 ${totalReview} · 待裁决 ${totalNeedsLead} · 已合并 ${totalMerged}`;

  try {
    await orca.host.call('statusBar.update', {
      id: 'team-hub-summary',
      text,
      icon,
      tone,
      tooltip,
      visible: true,
    });
  } catch (err) {
    orca.log(`statusBar.update failed: ${err.message}`);
  }
  return { overview, totalProgress, totalReview, totalNeedsLead, totalMerged };
}

function wrapWorkerError(err) {
  const wrapped = new Error(err?.message || String(err));
  wrapped.code = err?.code === 'INVALID_INPUT' ? 'invalid_params' : 'action_failed';
  return wrapped;
}

function layoutIncomplete(result) {
  return !result || 'error' in result || result.skipped.length > 0 || result.failed.length > 0;
}

async function applyLayoutAfterProvision(orca, projectId, roles = null, { beforeLaunch = false } = {}) {
  const context = `[worktree-layout] ${projectId} ${roles?.join(',') || 'team'}`;
  // Do not hold a delivery waiting for a workspace that launch itself may register.
  const waits = beforeLaunch ? [0] : [0, 200, 800];
  const deadline = Date.now() + 2500;
  let result;
  for (const wait of waits) {
    if (wait && Date.now() + wait > deadline) break;
    if (wait) await delay(wait);
    try {
      // Re-read the setting and bindings on each attempt, including a switch to flat.
      result = await applyProjectWorktreeLayout(projectId, { roles });
    } catch (err) {
      result = { error: err.message || String(err) };
    }
    if (!layoutIncomplete(result)) {
      orca.log(`${context} ${result.layout} changed=${result.changed} unchanged=${result.unchanged}`);
      return result;
    }
    orca.log(`${context} ${JSON.stringify(result)}`);
  }
  if (!beforeLaunch) orca.log(`${context} retries exhausted`);
  return result;
}

// Repeated host callbacks must not register a second watcher or drain twice.
let activation;
export default function activate(orca) {
  return activation ??= startPlugin(orca).catch(async error => {
    await disposePlugin();
    activation = null;
    throw error;
  });
}

async function startPlugin(orca) {
  orca.log('Team-Hub worker activating');
  let changedRuntime = true;
  try {
    const boot = ensurePlugAndPlayBootstrap();
    changedRuntime = boot.mcp_entry_updated;
    if (changedRuntime) orca.log('MCP entry updated for the active plugin.');
  } catch (err) {
    orca.log(`Plug-and-play bootstrap warning: ${err.message}`);
  }

  disposables.push(
    orca.panels.handle('team-hub.openBoard', async () => {
      const server = await ensureEmbeddedWebBoard(await readPluginSettings(orca));
      return { url: server.issueBoardLink() };
    }),
    orca.panels.handle('team-hub.skillTargets', async () => listSkillTargets()),
    orca.panels.handle('team-hub.changeSkill', async input =>
      changeSkillFile(input?.id, input?.action)
    )
  );

  disposables.push(
    orca.panels.handle('team-hub.projects', async () => buildProjectsOverview(orca))
  );

  disposables.push(
    orca.panels.handle('team-hub.catalog', async (input) =>
      discoverRuntimeCatalog({ forceRefresh: Boolean(input?.forceRefresh) })
    )
  );

  disposables.push(
    orca.panels.handle('team-hub.board', async (input) => {
      const projectId = input && typeof input.projectId === 'string' ? input.projectId : '';
      if (!projectId) {
        const err = new Error('projectId is required');
        err.code = 'invalid_params';
        throw err;
      }
      const epicId = input && typeof input.epicId === 'string' && input.epicId ? input.epicId : null;
      const sweep = input?.sweep !== false;
      const board = await getProjectBoardById(projectId, {
        epicId,
        sweep,
        includeEvents: false,
        inspectTrees: true,
      });

      // Enrich members with live Orca workspace, open tabs with human previews, primary session info, read-only context K, and config/MCP drift
      if (Array.isArray(board.members) && board.members.length > 0) {
        const latestMcpMtimeMs = getLatestMcpSourceMtimeMs();
        const sessionIds = board.members.map((m) => m.orca_chat_session_id).filter(Boolean);
        const sessionRecordMap = lookupOrcaSessionRecordsBatch(sessionIds);
        const tailStateMap = lookupOrcaSessionTailStateBatch(sessionIds);

        let wsById = new Map();
        let wsByPath = new Map();
        const canListAgents = orca.host.has('agents.list');
        const [workspacesRes, allCliAgents] = await Promise.all([
          orca.host.has('workspace.list') ? listOrcaWorkspaces(orca).catch(() => []) : Promise.resolve([]),
          listLiveOrcaAgentsViaCli().catch(() => []),
        ]);
        wsById = new Map(workspacesRes.map((w) => [w.id, w]));
        wsByPath = new Map(workspacesRes.map((w) => [canonPath(w.path), w]));

        // Group live CLI open chat sessions by canonical worktree path (gives human-readable previews!)
        const cliOpenByWt = new Map();
        for (const a of allCliAgents) {
          if (!a?.orcaSessionId) continue;
          const wt =
            typeof a.worktreeId === 'string' && a.worktreeId.includes('::')
              ? a.worktreeId.slice(a.worktreeId.indexOf('::') + 2)
              : '';
          if (!wt) continue;
          const key = canonPath(wt);
          if (!cliOpenByWt.has(key)) cliOpenByWt.set(key, []);
          cliOpenByWt.get(key).push(a);
        }

        await Promise.all(
          board.members.map(async (m) => {
            const matchedWs =
              (m.orca_workspace_id && wsById.get(m.orca_workspace_id)) ||
              (m.worktree_path && wsByPath.get(canonPath(m.worktree_path))) ||
              null;
            if (matchedWs) {
              m.orca_workspace_id = matchedWs.id;
              m.orca_display_name = matchedWs.name || m.label;
            }

            const wtCanon = m.worktree_path ? canonPath(m.worktree_path) : '';
            const cliOpenList = wtCanon ? cliOpenByWt.get(wtCanon) || [] : [];
            const cliOpenById = new Map(cliOpenList.map((a) => [a.orcaSessionId, a]));

            // Also inspect DB open tabs for this worktree (in case an open idle tab hasn't sent a message yet)
            const dbOpenRecs = m.worktree_path
              ? listOrcaWorkspaceSessionRecords(m.worktree_path, { limit: 15 }).filter((r) => r.tab_open)
              : [];
            const openTabMap = new Map();
            for (const r of dbOpenRecs) {
              const cli = cliOpenById.get(r.session_id) || null;
              openTabMap.set(r.session_id, {
                session_id: r.session_id,
                short_id: shortSid(r.session_id),
                title: cli?.title || r.title || m.label || m.role,
                preview: currentSessionActivity(r, cli, tailStateMap.get(r.session_id)).lastAssistantMessage.replace(/\s+/g, ' ').slice(0, 72),
                provider: r.provider || cli?.agent || m.preferred_agent,
                state: cli?.state || 'done',
                updated_at: cli?.updatedAt
                  ? new Date(cli.updatedAt).toISOString()
                  : r.last_activity_at || r.updated_at || null,
              });
            }
            for (const cli of cliOpenList) {
              if (!openTabMap.has(cli.orcaSessionId)) {
                openTabMap.set(cli.orcaSessionId, {
                  session_id: cli.orcaSessionId,
                  short_id: shortSid(cli.orcaSessionId),
                  title: cli.title || m.label || m.role,
                  preview: cli.lastAssistantMessage ? String(cli.lastAssistantMessage).replace(/\s+/g, ' ').slice(0, 72) : '',
                  provider: cli.agent || m.preferred_agent,
                  state: cli.state || 'done',
                  updated_at: cli.updatedAt ? new Date(cli.updatedAt).toISOString() : null,
                });
              }
            }
            m.open_workspace_sessions = [...openTabMap.values()].sort(
              (a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0)
            );

            let liveAgents = [];
            if (matchedWs && canListAgents) {
              try {
                const res = await orca.host.call('agents.list', { workspaceId: matchedWs.id });
                liveAgents = Array.isArray(res?.agents) ? res.agents : [];
              } catch {
                liveAgents = [];
              }
            }

            const sessionRecord = m.orca_chat_session_id
              ? sessionRecordMap.get(m.orca_chat_session_id) || null
              : null;
            const sid = m.orca_chat_session_id;
            const primaryCli = cliOpenById.get(sid) || null;
            const primaryLive = findPrimaryLive(liveAgents, sid, sessionRecord);
            const primary = primaryCli || primaryLive;
            const isTabOpen = Boolean(sessionRecord?.tab_open || primary || openTabMap.has(sid));
            const runtime = resolvePrimaryRuntime(m, sessionRecord, primary);
            const activity = currentSessionActivity(sessionRecord, primaryCli, tailStateMap.get(sid));
            m.live_agents_count = Math.max(liveAgents.length, m.open_workspace_sessions.length);
            m.primary_live_state = primary?.state || null;
            m.primary_live_found = isTabOpen;
            m.live_agent = isTabOpen ? runtime?.agent || null : null;
            m.live_state = m.primary_live_state;
            m.live_title = primary?.title || null;
            m.primary_session_info = m.orca_chat_session_id
              ? {
                  session_id: m.orca_chat_session_id,
                  short_id: shortSid(m.orca_chat_session_id),
                  native_id: sessionRecord?.adopted_native_id || null,
                  title: primaryCli?.title || sessionRecord?.title || m.live_title || m.label || m.role,
                  preview: activity.lastAssistantMessage.replace(/\s+/g, ' ').slice(0, 72),
                  provider: runtime.agent,
                  model: runtime.model,
                  effort: runtime.effort,
                  source: runtime.source,
                  staged_target: runtime.staged_target || null,
                  last_used_at:
                    m.orca_chat_last_used_at ||
                    sessionRecord?.last_activity_at ||
                    sessionRecord?.updated_at ||
                    null,
                  exists_in_orca: Boolean(sessionRecord || m.primary_live_found),
                  tab_open: isTabOpen,
                  tab_closed: !isTabOpen,
                }
              : null;

            m.config_drift = computeMemberConfigDrift(m, {
              latestMcpSourceMtimeMs: latestMcpMtimeMs,
              sessionRecord,
            });

            m.current_k = readReadOnlyCurrentK(sessionRecord, m.preferred_agent);

            m.runtime_anomaly =
              m.orca_chat_session_id && isTabOpen
                ? detectSessionRuntimeAnomaly({
                    state: primaryCli?.state || m.primary_live_state || m.live_state || 'done',
                    ...activity,
                    updatedAtMs: primaryCli?.updatedAt || sessionRecord?.last_activity_at_ms || null,
                  })
                : { has_error: false };

            m.needs_human_session_bind = Boolean(
              isGovernanceRole(m.role) &&
                m.chat_channel !== 'web_ego' &&
                m.pending_delivery_count > 0 &&
                (m.role !== 'lead' || !m.open_workspace_sessions.length) &&
                (!m.orca_chat_session_id || String(m.pending_delivery_last_error || '').startsWith('governance_session_'))
            );
            m.needs_web_ego_push = Boolean(
              m.web_pending_count > 0
            );
          })
        );
      }

      return compactBoardForPanelIpc(board);
    })
  );

  // 1-Click Project Provisioning directly from Orca Panel (Template + Agent/Model/Effort/Chat mode)
  disposables.push(
    orca.panels.handle('team-hub.provisionProject', async (input) => {
      try {
        const templateId = input?.templateId || 'web_site';
        const tpl = getTemplate(templateId);
        const tplRoleMap = new Map(tpl.roles.map((r) => [r.role, r]));

        const defaultAgent = input?.defaultAgent || 'antigravity';
        const defaultModel = input?.defaultModel ?? '';
        const defaultEffort = input?.defaultEffort ?? '';
        const defaultSurface = input?.defaultSurface === 'terminal' ? 'terminal' : 'chat';
        const baseBranch = input?.baseBranch ? String(input.baseBranch).trim() : null;

        const rawRoles = Array.isArray(input?.roles) && input.roles.length ? input.roles : tpl.roles;
        const roleSpecs = rawRoles
          .map((item) => {
            if (typeof item === 'string') {
              const norm = normalizeRole(item);
              if (!norm) return null;
              return tplRoleMap.get(norm) || { role: norm };
            }
            if (item && typeof item === 'object') {
              const norm = normalizeRole(item.role);
              if (!norm) return null;
              return { ...(tplRoleMap.get(norm) || {}), ...item, role: norm };
            }
            return null;
          })
          .filter(Boolean);

        if (roleSpecs.length === 0) {
          throw new Error('请至少勾选 1 个有效角色。');
        }

        const selected = input?.orcaProjectId
          ? await selectedProject(orca, input.orcaProjectId, input.orcaSelectionKey)
          : null;
        let result;
        if (selected?.kind === 'git' && orca.host.has('workspace.create')) {
          const members = [];
          let projectId = null;
          let projectName = null;
          for (const spec of roleSpecs) {
            const bound = await provisionRoleInOrcaProject(orca, {
              project: selected,
              role: spec.role,
              tier: spec.tier || null,
              label: spec.label || null,
              description: spec.description ?? null,
              manualOnly: spec.manual_only ?? null,
              requiresScreenshot: spec.requires_screenshot ?? null,
              preferredAgent: spec.preferred_agent || defaultAgent,
              preferredModel: spec.preferred_model ?? defaultModel,
              preferredEffort: spec.preferred_effort ?? defaultEffort,
              preferredSurface: spec.preferred_surface || defaultSurface,
              templateId: tpl.id,
              baseBranch,
            });
            projectId = bound.project_id;
            projectName = bound.project_name;
            members.push(bound.member);
          }
          result = {
            project_id: projectId,
            name: projectName,
            template_id: tpl.id,
            mode: 'orca_native',
            ...await finishTeamProvision(projectId, tpl, roleSpecs),
            members,
          };
        } else {
          result = await provisionGitTeamProject({
            repoPath: selected?.path || input?.repoPath,
            folderSelection: selected?.kind === 'folder'
              ? { id: selected.id, selectionKey: selected.selectionKey } : null,
            baseBranch,
            templateId: tpl.id,
            roles: roleSpecs,
            defaultAgent,
            defaultModel,
            defaultEffort,
            defaultSurface,
            actorSource: 'orca_panel',
          });
        }

        result.worktree_layout = await applyLayoutAfterProvision(orca, result.project_id);
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'provision_project',
          projectId: result.project_id,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // 1-Click Add Template OR Custom Role directly from Orca Panel
  disposables.push(
    orca.panels.handle('team-hub.addMember', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = input?.role;
        if (!projectId || !role) throw new Error('projectId and role are required.');

        const reg = readRegistry();
        const proj = reg.projects?.[projectId];
        if (!proj) throw new Error(`Project "${projectId}" not found.`);

        const matchedOrca = await memberProject(orca, projectId, proj);

        const commonOpts = {
          role,
          label: input?.label || null,
          description: input?.description ?? null,
          manualOnly: input?.manualOnly ?? null,
          requiresScreenshot: input?.requiresScreenshot ?? null,
          preferredAgent: input?.preferredAgent || 'antigravity',
          preferredModel: input?.preferredModel ?? '',
          preferredEffort: input?.preferredEffort ?? '',
          preferredSurface: input?.preferredSurface === 'terminal' ? 'terminal' : 'chat',
          notes: input?.notes ?? null,
        };

        let result;
        if (matchedOrca?.kind === 'git' && orca.host.has('workspace.create')) {
          result = await provisionRoleInOrcaProject(orca, {
            project: matchedOrca,
            ...commonOpts,
          });
        } else {
          result = await addGitMemberToProject({
            projectId,
            ...commonOpts,
            actorSource: 'orca_panel',
          });
        }

        const boundRole = result.member.role;
        result.worktree_layout = await applyLayoutAfterProvision(
          orca, projectId, boundRole === 'pm' ? null : [boundRole]
        );
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'add_member',
          projectId,
          role,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  disposables.push(
    orca.panels.handle('team-hub.setWorktreeLayout', async (input) => {
      const layout = input?.layout;
      if (!['grouped', 'flat'].includes(layout)) throw wrapWorkerError(new Error('请选择工作区层级。'));
      if (updatingWorktreeLayouts) throw wrapWorkerError(new Error('正在更新团队工作区层级。'));
      updatingWorktreeLayouts = true;
      try {
        const localProjects = await listOrcaLocalGitProjects(orca);
        const projects = [];
        for (const project of localProjects) {
          if (!project.team_project_id) continue;
          try {
            const result = await applyProjectWorktreeLayout(project.team_project_id, { layout });
            if (result) projects.push({ name: project.name, ...result });
          } catch (err) {
            projects.push({ name: project.name, error: err.message });
          }
        }
        if (projects.length === 0) throw new Error('当前没有可整理的团队成员工作区。');
        return { layout, projects };
      } catch (err) {
        throw wrapWorkerError(err);
      } finally {
        updatingWorktreeLayouts = false;
      }
    })
  );

  // Save durable member config: label, description, agent, model, effort, surface, manual_only, notes
  disposables.push(
    orca.panels.handle('team-hub.saveMemberProfile', async (input) => {
      try {
        const incomingWebUrl =
          input?.webChatUrl !== null && input?.webChatUrl !== undefined
            ? String(input.webChatUrl).trim()
            : '';
        if (incomingWebUrl) {
          const normIncoming = normalizeWebChatUrl(incomingWebUrl);
          if (normIncoming) {
            const bindings = await collectAllWebChatBindings();
            const collision = bindings.find(
              (b) =>
                b.norm_url === normIncoming &&
                !(b.project_id === input?.projectId && b.role === normalizeRole(input?.role))
            );
            if (collision) {
              throw new Error(
                `防串台保护：该网页对话链接已绑定给「${collision.project_name} · ${collision.label}」，请为当前项目另开一条独立 Gemini 对话并重新选取。`
              );
            }
          }
        }
        const result = await updateMemberProfile({
          projectId: input?.projectId,
          role: input?.role,
          label: input?.label ?? null,
          description: input?.description ?? null,
          preferredAgent: input?.preferredAgent || null,
          preferredModel: input?.preferredModel ?? null,
          preferredEffort: input?.preferredEffort ?? null,
          preferredSurface: input?.preferredSurface || null,
          manualOnly: input?.manualOnly ?? null,
          requiresScreenshot: input?.requiresScreenshot ?? null,
          chatChannel: input?.chatChannel ?? null,
          webChatUrl: input?.webChatUrl ?? null,
          notes: input?.notes ?? null,
          enabled: input?.enabled ?? null,
          actorRole: 'human',
          actorSource: 'orca_panel',
        });
        if (input?.label && result?.member?.worktree_path) {
          const resolved = await resolveMemberOrcaWorkspaceId(orca, input?.projectId, input?.role).catch(() => null);
          await applyChineseWorktreeDisplayName(orca, {
            workspaceId: resolved?.workspaceId || result.member.orca_workspace_id,
            worktreePath: resolved?.path || result.member.worktree_path,
            displayName: String(input.label).trim(),
          });
        }

        // Governance (`lead`/`pm`) drift notice: NEVER auto-reopen; alert human immediately!
        let governanceDriftNotice = null;
        if (
          isGovernanceRole(result?.member?.role) &&
          result?.model_config_changed &&
          result?.member?.orca_chat_session_id &&
          computeMemberConfigDrift(result.member, {
            sessionRecord: lookupOrcaSessionRecord(result.member.orca_chat_session_id),
          }).model_drifted
        ) {
          const lbl = result.member.label || result.member.role;
          governanceDriftNotice = `【${lbl}】新建对话的预设已更新。可在主会话 #${shortSid(result.member.orca_chat_session_id)} 内切换 Agent 或模型，原绑定保留。`;
          await notifyHumanOnce(
            orca,
            `gov-save-drift:${input?.projectId}:${result.member.role}:${Date.now()}`,
            {
              title: `Team-Hub · ${lbl} 配置已更新`,
              body: governanceDriftNotice,
              cooldownMs: 1000,
            }
          );
        }

        orca.panels.post('team-hub.updated', {
          reason: 'member_updated',
          projectId: input?.projectId,
          utc_now: utcNow(),
        });
        return {
          ...result,
          governance_drift_notice: governanceDriftNotice,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Remove a member role from Team-Hub (and optionally remove its Orca worktree)
  disposables.push(
    orca.panels.handle('team-hub.deleteMember', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = input?.role;
        const deleteWorktree = input?.deleteWorktree !== false;
        if (!projectId || !role) throw new Error('projectId and role are required.');

        const resolved = await resolveMemberOrcaWorkspaceId(orca, projectId, role).catch(() => null);
        if (deleteWorktree && resolved?.path && fs.existsSync(resolved.path)) {
          await removeOrcaWorktree({ worktreePath: resolved.path }).catch(() => {});
        }
        const result = await removeMemberFromProject({
          projectId,
          role,
          deleteWorktree,
          actorSource: 'orca_panel',
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'delete_member',
          projectId,
          role,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Remove a project from Team-Hub registry + SQLite DB (NEVER deletes source repo!)
  disposables.push(
    orca.panels.handle('team-hub.deleteProject', async (input) => {
      try {
        const projectId = input?.projectId;
        const deleteWorktrees = Boolean(input?.deleteWorktrees);
        if (!projectId) throw new Error('projectId is required.');

        if (deleteWorktrees) {
          const reg = readRegistry();
          const proj = reg.projects?.[projectId];
          if (proj?.worktrees) {
            for (const wtPath of Object.values(proj.worktrees)) {
              if (wtPath && canonPath(wtPath) !== canonPath(proj.repo_root) && fs.existsSync(wtPath)) {
                await removeOrcaWorktree({ worktreePath: wtPath }).catch(() => {});
              }
            }
          }
        }
        const result = await deleteTeamProject({
          projectId,
          deleteWorktrees,
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'delete_project',
          projectId,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Jump straight to a member's Orca workspace (NEVER silently spawns new tabs!)
  disposables.push(
    orca.panels.handle('team-hub.openMember', async (input) => {
      try {
        const resolved = await resolveMemberOrcaWorkspaceId(orca, input?.projectId, input?.role);
        if (!resolved.workspaceId) {
          throw new Error(
            `成员 ${input?.role} 的工作区未在 Orca 中托管（路径：${resolved.path || '无'}）。请用面板内「+ 建项目」或「+ 创建工作区」创建 Orca 托管工作区。`
          );
        }
        if (!orca.host.has('workspace.open')) {
          throw new Error('This Orca version does not support workspace.open.');
        }
        await orca.host.call('workspace.open', { workspaceId: resolved.workspaceId });
        return { opened: true, workspaceId: resolved.workspaceId };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // 1-Click focus/locate a role's unique bound primary session
  disposables.push(
    orca.panels.handle('team-hub.focusPrimarySession', async (input) => {
      try {
        const resolved = await resolveMemberOrcaWorkspaceId(orca, input?.projectId, input?.role);
        const sessionId = resolved.member.orca_chat_session_id || null;
        if (!sessionId) {
          throw new Error(
            `成员「${resolved.member.label || resolved.member.role}」尚未绑定主会话，请先点击「绑定主会话」或手动启动对话。`
          );
        }
        if (resolved.workspaceId && orca.host.has('workspace.open')) {
          await orca.host.call('workspace.open', { workspaceId: resolved.workspaceId });
        }
        // If Orca exposes a terminalId for the bound session, also focus its pane directly
        const rec = lookupOrcaSessionRecord(sessionId);
        let terminalFocused = false;
        if (resolved.workspaceId && orca.host.has('agents.list') && orca.host.has('terminal.focus')) {
          try {
            const list = await orca.host.call('agents.list', { workspaceId: resolved.workspaceId });
            const match = findPrimaryLive(list?.agents || [], sessionId, rec);
            if (match?.terminalId) {
              const foc = await orca.host.call('terminal.focus', { terminalId: match.terminalId });
              terminalFocused = Boolean(foc?.focused);
            }
          } catch {
            // workspace.open already focused the worktree
          }
        }
        return {
          focused: true,
          terminal_focused: terminalFocused,
          workspaceId: resolved.workspaceId,
          session_id: sessionId,
          short_id: shortSid(sessionId),
          title: rec?.title || resolved.member.label || resolved.member.role,
          last_used_at: resolved.member.orca_chat_last_used_at || rec?.last_activity_at || null,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // List candidate Chat sessions in a role's worktree for the "绑定主会话" picker
  disposables.push(
    orca.panels.handle('team-hub.listWorkspaceSessions', async (input) => {
      try {
        const resolved = await resolveMemberOrcaWorkspaceId(orca, input?.projectId, input?.role);
        const protectedIds = resolved.member.role === 'lead'
          ? protectedLeads((await getProjectDbById(input.projectId)).db) : new Set();
        const currentBoundId = resolved.member.orca_chat_session_id || null;
        const dbRecords = resolved.path ? listOrcaWorkspaceSessionRecords(resolved.path, { limit: 25 }) : [];
        const dbById = new Map(dbRecords.map((r) => [r.session_id, r]));
        const nativeToOrcaId = new Map();
        for (const r of dbRecords) {
          if (r.adopted_native_id) nativeToOrcaId.set(r.adopted_native_id, r.session_id);
        }

        let liveAgents = [];
        if (resolved.workspaceId && orca.host.has('agents.list')) {
          try {
            const res = await orca.host.call('agents.list', { workspaceId: resolved.workspaceId });
            liveAgents = Array.isArray(res?.agents) ? res.agents : [];
          } catch {
            liveAgents = [];
          }
        }
        // IMPORTANT: `agents.list` returns provider `adopted_native_id` in `.sessionId`.
        // Map every entry back to its canonical `orca_session_id` so the same conversation NEVER appears twice!
        const liveByOrcaId = new Map();
        for (const a of liveAgents) {
          const rawId = canonicalChatId(a.orcaSessionId || a.sessionId);
          if (a.kind === 'terminal' || !rawId) continue;
          let canonicalOrcaId = dbById.has(rawId) ? rawId : nativeToOrcaId.get(rawId) || null;
          if (!canonicalOrcaId) {
            const resolvedRec = lookupOrcaSessionByIdOrNativeId(rawId);
            if (resolvedRec?.session_id && (!resolvedRec.workspace_path ||
              canonPath(resolvedRec.workspace_path) === canonPath(resolved.path))) {
              canonicalOrcaId = resolvedRec.session_id;
              if (!dbById.has(canonicalOrcaId)) dbById.set(canonicalOrcaId, resolvedRec);
            }
          }
          if (canonicalOrcaId) {
            liveByOrcaId.set(canonicalOrcaId, a);
          }
        }

        // Also cross-check CLI `orca agent list` for exact `orcaSessionId` & human-readable `lastAssistantMessage` previews
        let cliAgents = [];
        if (resolved.path) {
          const allCli = await listLiveOrcaAgentsViaCli().catch(() => []);
          const targetCanon = canonPath(resolved.path);
          cliAgents = allCli.filter((a) => {
            const wt = typeof a.worktreeId === 'string' && a.worktreeId.includes('::')
              ? a.worktreeId.slice(a.worktreeId.indexOf('::') + 2)
              : '';
            return wt && canonPath(wt) === targetCanon;
          });
        }
        const cliById = new Map(
          cliAgents.filter((a) => a.orcaSessionId).map((a) => [a.orcaSessionId, a])
        );

        const allIds = new Set([
          ...liveByOrcaId.keys(),
          ...cliById.keys(),
          ...dbById.keys(),
        ]);

        const tails = lookupOrcaSessionTailStateBatch([...allIds]);
        const sessions = [];
        for (const sid of allIds) {
          const dbRec = dbById.get(sid) || null;
          const live = liveByOrcaId.get(sid) || null;
          const cli = cliById.get(sid) || null;
          const updatedAtMs = Math.max(
            Number(cli?.updatedAt || 0),
            Number(dbRec?.last_activity_at_ms || 0),
            Number(live?.stateStartedAt || 0)
          );
          const isTabOpen = Boolean(dbRec?.tab_open || live || cli);
          const provider = (dbRec?.provider || live?.agent || cli?.agent || 'unknown').toLowerCase();
          const nativeId = dbRec?.adopted_native_id || null;
          const backing = resolveSessionDiskBacking({
            provider,
            nativeId,
            accountHome: dbRec?.account_home || null,
          });
          const canResumeNative = Boolean(
            !isTabOpen &&
              nativeId &&
              orca.host.has('agent.resume') &&
              ['claude', 'codex', 'opencode', 'opencode2', 'pi', 'grok', 'droid'].includes(provider)
          );
          const canDeleteNative = Boolean(
            !isTabOpen &&
              sid !== currentBoundId && !protectedIds.has(sid) &&
              backing.exists &&
              ['antigravity', 'claude', 'codex'].includes(provider) &&
              nativeId
          );
          sessions.push({
            session_id: sid,
            short_id: shortSid(sid),
            native_id: nativeId,
            is_primary: sid === currentBoundId,
            is_live: isTabOpen,
            tab_open: isTabOpen,
            tab_closed: !isTabOpen,
            disk_exists: backing.exists,
            disk_bytes: backing.bytes,
            can_resume_native: canResumeNative,
            can_delete_native: canDeleteNative,
            state: isTabOpen ? (live?.state || cli?.state || 'done') : 'closed',
            provider,
            model: dbRec?.model || '',
            effort: dbRec?.effort || '',
            staged_target: dbRec?.staged_target || null,
            title: cli?.title || live?.title || dbRec?.title || resolved.member.label || sid.slice(0, 8),
            preview: currentSessionActivity(dbRec, cli, tails.get(sid)).lastAssistantMessage.slice(0, 120),
            current_k: readReadOnlyCurrentK(dbRec, provider),
            updated_at_ms: updatedAtMs,
            updated_at: updatedAtMs ? new Date(updatedAtMs).toISOString() : dbRec?.updated_at || null,
          });
        }

        sessions.sort((a, b) => {
          if (a.is_primary !== b.is_primary) return a.is_primary ? -1 : 1;
          if (a.is_live !== b.is_live) return a.is_live ? -1 : 1;
          return (b.updated_at_ms || 0) - (a.updated_at_ms || 0);
        });

        return {
          project_id: input?.projectId,
          role: resolved.member.role,
          label: resolved.member.label || resolved.member.role,
          current_primary_session_id: currentBoundId,
          sessions,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Bind a chosen (or latest live) Orca Chat session as the role's unique canonical primary session
  // and immediately drain any queued `pending_deliveries` waiting for this role!
  disposables.push(
    orca.panels.handle('team-hub.bindPrimarySession', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = input?.role;
        if (!projectId || !role) throw new Error('projectId and role are required.');

        let sessionId = canonicalChatId(input?.sessionId);
        if (normalizeRole(role) === 'pm' && !sessionId) {
          throw new Error('请在总控工作区的对话列表中选择主会话。');
        }
        const resolved = await resolveMemberOrcaWorkspaceId(orca, projectId, role);

        if (!sessionId) {
          // Auto-pick the newest live session in this role's worktree
          const live = await inspectWorkspaceLiveSessions(orca, resolved.workspaceId);
          if (live.sessionId) {
            sessionId = live.sessionId;
          } else if (resolved.path) {
            const recs = listOrcaWorkspaceSessionRecords(resolved.path, { limit: 1 });
            if (recs[0]?.tab_open) sessionId = recs[0].session_id;
          }
        }
        if (!sessionId) {
          throw new Error(
            `在「${resolved.member.label || role}」工作区未检测到可绑定的对话会话，请先在该工作区打开一条对话后再点击绑定。`
          );
        }

        // Normalize in case a provider nativeId was passed instead of canonical orca_session_id
        const rec = lookupOrcaSessionByIdOrNativeId(sessionId);
        let verifiedChat = null;
        if (!rec) {
          verifiedChat = findPrimaryLive(await listLiveOrcaAgentsViaCli(), sessionId);
          const wt = verifiedChat?.worktreeId;
          if (!wt?.includes('::') || canonPath(wt.slice(wt.indexOf('::') + 2)) !== canonPath(resolved.path)) {
            throw new Error('无法确认此 ID 属于当前工作区的聊天，请刷新列表后重新选择。');
          }
        }
        if (rec?.workspace_path && resolved.path && canonPath(rec.workspace_path) !== canonPath(resolved.path)) {
          throw new Error('该对话属于其他工作区，请在当前角色的对话列表中选择主会话。');
        }
        if (rec?.session_id) sessionId = rec.session_id;
        const latestMcpMtimeMs = getLatestMcpSourceMtimeMs();
        // Record actual MCP freshness based on when this session started (or current mtime if freshly opened)
        const boundMcpMtime =
          rec?.created_at_ms && rec.created_at_ms + 2000 < latestMcpMtimeMs
            ? rec.created_at_ms
            : latestMcpMtimeMs;

        const bound = await bindPrimaryChatSession({
          projectId,
          role: resolved.member.role,
          sessionId,
          boundAgent: rec?.provider || verifiedChat?.agent || resolved.member.preferred_agent,
          boundModel: rec?.model ?? '',
          boundEffort: rec?.effort ?? '',
          boundMcpMtime,
          actorRole: 'human',
          actorSource: 'orca_panel',
        });

        // Immediately drain any queued deliveries waiting for this role (e.g. lead/pm backlog!)
        const drain = await drainPendingDeliveries(orca, {
          projectId,
          targetRole: resolved.member.role,
          focus: false,
        });

        orca.panels.post('team-hub.updated', {
          reason: 'primary_session_bound',
          projectId,
          role: resolved.member.role,
          sessionId,
          utc_now: utcNow(),
        });

        return {
          ...bound,
          short_id: shortSid(sessionId),
          drained_count: drain.woken_count || 0,
          drain,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Read conversation history turns for ANY open or closed Orca session (strictly read-only!)
  disposables.push(
    orca.panels.handle('team-hub.readSessionHistory', async (input) => {
      try {
        const sessionId = String(input?.sessionId || '').trim();
        if (!sessionId) throw new Error('sessionId is required.');
        const limit = Number(input?.limit || 8);
        const rec = lookupOrcaSessionRecord(sessionId);
        const history = await readOrcaSessionHistoryViaCli({ sessionId, limit });
        return {
          ...history,
          short_id: shortSid(sessionId),
          title: rec?.title || shortSid(sessionId),
          provider: rec?.provider || history.agent || 'unknown',
          tab_open: Boolean(rec?.tab_open),
          native_id: rec?.adopted_native_id || null,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Explicit human-triggered recovery for an accidentally closed conversation:
  // - mode="resume": native `agent.resume` for Claude/Codex/resumable agents
  // - mode="continue_chat": extracts last turns from closed session + member_notes + opens ONE fresh primary Chat tab
  disposables.push(
    orca.panels.handle('team-hub.recoverClosedSession', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = input?.role;
        const sessionId = String(input?.sessionId || '').trim();
        const mode = input?.mode === 'resume' ? 'resume' : 'continue_chat';
        if (!projectId || !role || !sessionId) {
          throw new Error('projectId, role, and sessionId are required.');
        }
        const resolved = await resolveMemberOrcaWorkspaceId(orca, projectId, role);
        const rec = lookupOrcaSessionRecord(sessionId);
        if (rec?.workspace_path && resolved.path && canonPath(rec.workspace_path) !== canonPath(resolved.path)) {
          throw new Error('请在对话所属工作区内恢复。');
        }
        if (rec?.tab_open) throw new Error('此对话已在 Orca 中打开，请直接使用原对话。');

        if (mode === 'resume' && rec?.adopted_native_id && resolved.workspaceId && orca.host.has('agent.resume')) {
          const provider = rec.provider || resolved.member.preferred_agent || 'claude';
          const resumed = await orca.host.call('agent.resume', {
            workspaceId: resolved.workspaceId,
            agent: provider,
            sessionId: rec.adopted_native_id,
          });
          if (orca.host.has('workspace.open')) {
            await orca.host.call('workspace.open', { workspaceId: resolved.workspaceId }).catch(() => {});
          }
          orca.panels.post('team-hub.updated', {
            reason: 'session_resumed',
            projectId,
            role: resolved.member.role,
            utc_now: utcNow(),
          });
          return {
            recovered: true,
            mode: 'resume',
            terminalId: resumed?.terminalId || null,
            started: Boolean(resumed?.started),
            short_id: shortSid(sessionId),
          };
        }

        // Zero-amnesia continuation into ONE fresh primary Chat tab (works for Antigravity, Claude, Codex, etc.)
        const history = await readOrcaSessionHistoryViaCli({ sessionId, limit: 6 });
        const snippetLines = (history.entries || []).map((e, idx) => {
          const who = e.role === 'user' ? '用户/指令' : '助手回复';
          return `${idx + 1}. [${who}] ${String(e.text || '').replace(/\s+/g, ' ').slice(0, 420)}`;
        });
        const recoveryNote = [
          `这是从已关闭会话 #${shortSid(sessionId)}（${rec?.title || resolved.member.label || role}）无损续接的新主会话。`,
          snippetLines.length > 0
            ? `【已关闭会话最近 ${snippetLines.length} 轮记录摘要】\n${snippetLines.join('\n')}`
            : '（未能读取到文本摘要，请调用 team_status 对齐 SQLite 账本与最新提交。）',
          '请基于以上上下文与 team_status 账本直接承接后续工作，无需重复已完成步骤。',
        ].join('\n\n');

        const prompt = buildRoleHandoffMessage(resolved.member, resolved.path, recoveryNote, {
          isNewSession: true,
          rotationReason: `人工触发误关会话 #${shortSid(sessionId)} 无损续接`,
        });

        const launched = await launchMemberSession(orca, {
          projectId,
          resolved,
          prompt,
          focus: true,
          triggerSource: 'human_explicit_click',
        });

        // Drain any queued deliveries waiting for this role
        await drainPendingDeliveries(orca, {
          projectId,
          targetRole: resolved.member.role,
          focus: false,
        }).catch(() => {});

        orca.panels.post('team-hub.updated', {
          reason: 'session_recovered_continue_chat',
          projectId,
          role: resolved.member.role,
          utc_now: utcNow(),
        });

        return {
          recovered: true,
          mode: 'continue_chat',
          from_short_id: shortSid(sessionId),
          new_session_id: launched.sessionId || null,
          new_short_id: shortSid(launched.sessionId || ''),
          turns_carried: snippetLines.length,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Explicit human-only permanent deletion of ONE closed non-primary conversation (Antigravity / Claude / Codex)
  disposables.push(
    orca.panels.handle('team-hub.deleteClosedConversation', async (input) => {
      try {
        const sessionId = String(input?.sessionId || '').trim();
        if (!sessionId) throw new Error('sessionId is required.');
        const res = await permanentlyDeleteClosedSession({ sessionId });
        orca.panels.post('team-hub.updated', {
          reason: 'closed_conversation_deleted',
          projectId: input?.projectId || null,
          role: input?.role || null,
          sessionId,
          utc_now: utcNow(),
        });
        return res;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Permanent Session Manager list (ALL open + closed sessions for current project or entire host, with exact disk bytes)
  disposables.push(
    orca.panels.handle('team-hub.listSessions', async (input) => {
      try {
        return await listManagedOrcaSessions({
          projectId: input?.projectId || null,
          scope: input?.scope === 'all' ? 'all' : 'project',
          includeEmpty: Boolean(input?.includeEmpty),
        });
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Safe bulk cleanup of closed, non-primary conversations in chosen scope (`project` | `all`)
  disposables.push(
    orca.panels.handle('team-hub.bulkCleanSessions', async (input) => {
      try {
        const res = await bulkCleanClosedSessions({
          projectId: input?.projectId || null,
          scope: input?.scope === 'all' ? 'all' : 'project',
        });
        orca.panels.post('team-hub.updated', {
          reason: 'bulk_sessions_cleaned',
          projectId: input?.projectId || null,
          utc_now: utcNow(),
        });
        return res;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Jump to any workspace by filesystem path (for Session Manager "定位窗口")
  disposables.push(
    orca.panels.handle('team-hub.openWorkspaceByPath', async (input) => {
      try {
        const targetPath = String(input?.workspacePath || '').trim();
        if (!targetPath) throw new Error('workspacePath is required.');
        const workspaces = await listOrcaWorkspaces(orca);
        const targetCanon = canonPath(targetPath);
        const match = workspaces.find((w) => canonPath(w.path) === targetCanon);
        if (!match) {
          throw new Error(`未在 Orca 中找到对应工作区：${targetPath}`);
        }
        if (orca.host.has('workspace.open')) {
          await orca.host.call('workspace.open', { workspaceId: match.id });
        }
        return { opened: true, workspaceId: match.id, name: match.name };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Explicit human-clicked 1-click launch of a member in Orca native Chat mode
  disposables.push(
    orca.panels.handle('team-hub.launchMember', async (input) => {
      try {
        const resolved = await resolveMemberOrcaWorkspaceId(orca, input?.projectId, input?.role);
        const prompt = buildRoleStartupPrompt(
          resolved.member,
          resolved.path,
          input?.prompt ? String(input.prompt).trim() : ''
        );
        const launched = await launchMemberSession(orca, {
          projectId: input?.projectId || null,
          resolved,
          agent: input?.agent || undefined,
          model: input?.model,
          effort: input?.effort,
          surface: input?.surface,
          prompt,
          focus: true,
          triggerSource: 'human_explicit_click',
        });
        orca.panels.post('team-hub.updated', {
          reason: 'member_launched',
          projectId: input?.projectId || null,
          role: resolved.member.role,
          utc_now: utcNow(),
        });
        return launched;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Toggle automatic downstream handoff wake right from the Orca panel
  disposables.push(
    orca.panels.handle('team-hub.setAutoWake', async (input) => {
      try {
        const enabled = Boolean(input?.enabled);
        if (orca.host.has('settings.set')) {
          await orca.host.call('settings.set', { key: 'autoWakeOnHandoff', value: enabled });
        }
        orca.panels.post('team-hub.updated', {
          reason: 'auto_wake_toggled',
          enabled,
          utc_now: utcNow(),
        });
        return { enabled };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // 1-click sync shared dependency caches (node_modules, custom paths) across all worktrees of a project
  disposables.push(
    orca.panels.handle('team-hub.syncDeps', async (input) => {
      try {
        const result = await syncProjectDependencies({
          projectId: input?.projectId,
          mode: input?.mode ?? null,
          paths: Array.isArray(input?.paths) ? input.paths : null,
          saveConfig: Boolean(input?.saveConfig),
          actorSource: 'orca_panel',
        });
        orca.panels.post('team-hub.updated', {
          reason: 'deps_synced',
          projectId: input?.projectId,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Actively wake/ping a role from the panel (reuses existing Chat session when possible)
  disposables.push(
    orca.panels.handle('team-hub.wakeRole', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = input?.role;
        const note = String(input?.message || '请立即调用 team_status 查看最新账本与待办，推进下一步。').trim();
        if (!projectId || !role) throw new Error('projectId and role are required.');
        const reg = readRegistry();
        const projectName = reg.projects?.[projectId]?.name || projectId;
        const res = await wakeRoleInOrca(orca, {
          projectId,
          projectName,
          role,
          subject: `Team-Hub 唤醒：${role}`,
          taskId:input.taskId, epicId:input.epicId, purpose:input.purpose, reasonKey:input.reasonKey,
          note,
          focus: Boolean(input?.focus),
        });
        return res;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // On-demand backlog reconciliation: manually wake any idle roles with pending OPEN Epics / ready tasks
  disposables.push(
    orca.panels.handle('team-hub.reconcileBacklog', async (input) => {
      try {
        const projectId = input?.projectId || null;
        if (projectId) {
          await syncProjectDependencies({
            projectId,
            recordIfZero: false,
            actorSource: 'orca_panel',
          }).catch(() => {});
        }
        const res = await reconcilePendingBacklog(orca, {
          projectId,
          force: input?.force !== false,
        });
        orca.panels.post('team-hub.updated', {
          reason: 'backlog_reconciled',
          projectId,
          utc_now: utcNow(),
        });
        return res;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Compatibility handler for older panels. Inspection only.
  disposables.push(
    orca.panels.handle('team-hub.restartStaleMcp', async () => {
      try {
        const res = await restartStaleMcpProcesses();
        orca.panels.post('team-hub.updated', {
          reason: 'mcp_checked',
          utc_now: utcNow(),
        });
        return res;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  disposables.push(
    orca.panels.handle('team-hub.sweep', async (input) => {
      const projectId = input && typeof input.projectId === 'string' ? input.projectId : '';
      const targetIds = projectId
        ? [projectId]
        : listRegisteredProjects().map((p) => p.project_id);

      const results = [];
      for (const id of targetIds) {
        try {
          results.push(await sweepProjectLeasesById(id));
        } catch (err) {
          orca.log(`sweep failed for ${id}: ${err.message}`);
        }
      }
      await refreshStatusBar(orca);
      orca.panels.post('team-hub.updated', {
        reason: 'sweep',
        projectId: projectId || null,
        utc_now: utcNow(),
      });
      return { utc_now: utcNow(), results };
    })
  );

  disposables.push(
    orca.panels.handle('team-hub.addComment', async (input) => {
      try {
        const result = await humanAddTaskComment({
          projectId: input?.projectId,
          taskId: input?.taskId,
          body: input?.body,
          expectedVersion: input?.expectedVersion ?? null,
          actorSource: 'orca_panel',
        });
        orca.panels.post('team-hub.updated', {
          reason: 'comment',
          projectId: input?.projectId,
          taskId: input?.taskId,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  disposables.push(
    orca.panels.handle('team-hub.forceUnlock', async (input) => {
      try {
        const result = await humanForceUnlockTask({
          projectId: input?.projectId,
          taskId: input?.taskId,
          reason: input?.reason || 'Orca panel manual force unlock',
          reassignRole: input?.reassignRole || null,
          resetRetries: input?.resetRetries !== false,
          actorSource: 'orca_panel',
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'force_unlock',
          projectId: input?.projectId,
          taskId: input?.taskId,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  disposables.push(
    orca.panels.handle('team-hub.arbitrate', async (input) => {
      try {
        const result = await humanArbitrateTask({
          projectId: input?.projectId,
          taskId: input?.taskId,
          decision: input?.decision,
          ruling: input?.ruling,
          reassignRole: input?.reassignRole || null,
          resetRetries: input?.resetRetries !== false,
          actorSource: 'orca_panel',
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'arbitrate',
          projectId: input?.projectId,
          taskId: input?.taskId,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  disposables.push(
    orca.panels.handle('team-hub.reviewEpic', async (input) => {
      try {
        const result = await humanReviewEpic({
          projectId: input?.projectId,
          epicId: input?.epicId,
          verdict: input?.verdict,
          note: input?.note || '',
          finalCommitSha: input?.finalCommitSha || null,
          actorSource: 'orca_panel',
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'epic_review',
          projectId: input?.projectId,
          epicId: input?.epicId,
          utc_now: utcNow(),
        });
        return result;
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  disposables.push(
    orca.commands.register('team-hub.status', async () => {
      const summary = await refreshStatusBar(orca);
      if (!summary) return 'Team-Hub is active.';
      return (
        `Team-Hub: ${summary.overview.projects.length} 个项目 | ` +
        `执行中 ${summary.totalProgress} | 待验收 ${summary.totalReview} | ` +
        `死锁待裁决 ${summary.totalNeedsLead} | 已合并 ${summary.totalMerged}`
      );
    })
  );

  disposables.push(
    orca.commands.register('team-hub.sweep', async () => {
      const projects = listRegisteredProjects();
      let totalReclaimed = 0;
      for (const p of projects) {
        try {
          const res = await sweepProjectLeasesById(p.project_id);
          totalReclaimed += res.reclaimed.length;
        } catch (err) {
          orca.log(`sweep command error (${p.project_id}): ${err.message}`);
        }
      }
      await refreshStatusBar(orca);
      orca.panels.post('team-hub.updated', { reason: 'command_sweep', utc_now: utcNow() });

      const message =
        totalReclaimed > 0
          ? `已回收 ${totalReclaimed} 个超时任务租约。`
          : '检查完成：当前无超时任务租约。';

      if (totalReclaimed > 0 && orca.host.has('notifications.show')) {
        try {
          await orca.host.call('notifications.show', {
            title: 'Team-Hub 租约回收',
            body: message,
          });
        } catch {
          // ignore notification failure
        }
      }
      return message;
    })
  );

  disposables.push(
    orca.events.on('workspace.changed', async () => {
      await refreshStatusBar(orca);
      orca.panels.post('team-hub.updated', {
        reason: 'workspace.changed',
        utc_now: utcNow(),
      });
    })
  );

  // Direct inline reply to a pending human decision (sends straight into Lead/PM's primary chat!)
  disposables.push(
    orca.panels.handle('team-hub.replyHumanDecision', async (input) => {
      try {
        const projectId = input?.projectId;
        const decisionId = input?.decisionId;
        const chosenOption = input?.chosenOption ? String(input.chosenOption).trim() : '';
        const replyText = input?.replyText ? String(input.replyText).trim() : '';
        if (!projectId || !decisionId) throw new Error('projectId and decisionId are required.');
        const finalReply = [chosenOption ? `我选择：${chosenOption}` : '', replyText]
          .filter(Boolean)
          .join('\n');
        if (!finalReply) throw new Error('请填写回复内容或点击一个选项。');

        const entry = await getProjectDbById(projectId);
        if (!entry) throw new Error(`Project "${projectId}" not found.`);
        const existing = entry.db
          .prepare(`SELECT * FROM human_decisions WHERE id = ?`)
          .get(decisionId);
        if (!existing) throw new Error(`未找到待拍板记录 ${decisionId}。`);

        if (isGate(existing)) {
          const decision = runImmediateTransaction(entry.db, tx =>
            resolveHumanDecision(tx,{decisionId, chosenOption, status:'ANSWERED'}));
          orca.panels.post('team-hub.updated',{reason:'gate_decided',projectId,decisionId});
          return {decision, via:'project_ledger', delivered:false};
        }
        const resolved = await resolveMemberOrcaWorkspaceId(orca, projectId, existing.role);
        const nowIso = utcNow();
        if (existing.status !== 'PENDING') throw new Error('该决定已处理。');
        const targetSid = existing.session_id || resolved.member.orca_chat_session_id || null;
        const webDecision = existing.session_id
          ? existing.session_id.startsWith('web:') : resolved.member.chat_channel === 'web_ego';
        if (webDecision) {
          if (existing.session_id && existing.session_id !== webAddress(resolved.member.web_chat_url)) {
            throw new Error('原网页对话已变更，请直接在原对话中回复。');
          }
          const targetUrl = String(resolved.member.web_chat_url || '').trim();
          const allBindings = await collectAllWebChatBindings();
          const otherBindings = allBindings.filter(
            (b) => !(b.project_id === projectId && b.role === existing.role)
          );
          const otherWebActive = otherBindings.filter((b) => b.chat_channel === 'web_ego');
          if (!targetUrl && otherWebActive.length > 0) {
            throw new Error(
              `多项目防串台保护：该角色当前在网页备用模式，请先点「🔗 绑定网页」绑定本项目专属 Gemini 对话链接后再发送拍板决定。`
            );
          }
          const webBody = [
            `【业主明确拍板回复 · 针对 ${decisionId}】`,
            `原问题：${existing.question}`,
            `业主决定：${finalReply}`,
            resolved.member.worktree_path
              ? `请按业主决定立即推进下一步工作（调用 team-hub 工具时请传 worktree_path="${resolved.member.worktree_path}", claimed_role="${existing.role}"）。`
              : '请按业主决定立即推进下一步工作。',
          ].join('\n');
          const pushRes = await pushMessageToEgoWebChat({
            targetUrl,
            message: webBody,
            excludeUrls: otherBindings.map((b) => b.web_chat_url).filter(Boolean),
          });
          if (!pushRes.sent) {
            throw new Error(pushRes.error || '未能把拍板决定推送到 Ego 网页对话。');
          }
          const updated = runImmediateTransaction(entry.db, (tx) =>
            resolveHumanDecision(tx, {
              decisionId,
              status: 'ANSWERED',
              chosenOption: chosenOption || null,
              replyText: finalReply,
              nowIso,
            })
          );
          await refreshStatusBar(orca);
          orca.panels.post('team-hub.updated', {
            reason: 'human_decision_answered',
            projectId,
            decisionId,
            utc_now: nowIso,
          });
          return { decision: updated, delivered: true, via: 'ego_web_chat', url: pushRes.url || targetUrl };
        }

        if (!targetSid) {
          throw new Error(`角色 ${existing.role} 尚未绑定主会话，请先打开对话后直接回复。`);
        }

        if (existing.role === 'lead') {
          const rec = lookupOrcaSessionRecord(targetSid);
          if (!rec?.tab_open || !rec.workspace_path || canonPath(rec.workspace_path) !== canonPath(resolved.path)) {
            throw new Error('原提问对话暂不可用，拍板回复不会转给其他对话。');
          }
        }
        const sent = await sendMessageToOrcaChat({
          sessionId: targetSid,
          subject: `业主拍板回复（${decisionId}）`,
          body: [
            `【业主明确拍板回复 · 针对 ${decisionId}】`,
            `原问题：${existing.question}`,
            `业主决定：${finalReply}`,
            '请按业主决定立即推进下一步工作。（注：本消息为 Team-Hub 单向投递，无需也严禁使用 orca orchestration reply 回复 team_hub，直接通过 team-hub MCP 推进即可。）',
          ].join('\n'),
          type: 'handoff',
        });
        if (!sent.delivered) {
          throw new Error(
            `未能直达主会话 #${shortSid(targetSid)}（${sent.reason || '不可达'}），请点「跳去对话」手动回复。`
          );
        }

        const updated = runImmediateTransaction(entry.db, (tx) => {
          touchPrimarySessionUsed(tx, existing.role, { sessionId: targetSid, nowIso });
          return resolveHumanDecision(tx, {
            decisionId,
            status: 'ANSWERED',
            chosenOption: chosenOption || null,
            replyText: finalReply,
            nowIso,
          });
        });

        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'human_decision_answered',
          projectId,
          decisionId,
          utc_now: nowIso,
        });
        return { sent: true, session_id: targetSid, short_id: shortSid(targetSid), decision: updated };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // 1-Click re-wake a role (e.g. right after switching models following a quota/capacity halt!)
  disposables.push(
    orca.panels.handle('team-hub.rewakeRole', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = normalizeRole(input?.role);
        if (!projectId || !role) throw new Error('projectId and role are required.');
        // A note alone describes the operator's explicit recovery click.
        // Scoped messages and explicit progress still follow notification policy.
        if (input.purpose || input.taskId || input.epicId) {
          return await wakeRoleInOrca(orca, {projectId,role,subject:`手动恢复唤醒：${role}`,
            note:String(input.note || '请核对原单并继续执行。').trim(),taskId:input.taskId,
            epicId:input.epicId,purpose:input.purpose,reasonKey:input.reasonKey});
        }
        const entry = await getProjectDbById(projectId);
        if (!entry) throw new Error(`Project "${projectId}" not found.`);
        const nowIso = utcNow();
        const customNote =
          String(input?.note || '').trim() ||
          '用户已处理完模型额度/异常状态，请立即调用 team_status 查看当前待认领或进行中的工单并继续执行。';
        runImmediateTransaction(entry.db, (tx) => {
          enqueuePendingDelivery(tx, {
            targetRole: role,
            dedupKey: `manual_rewake:${role}:${Date.now()}`,
            subject: `手动恢复唤醒：${role}`,
            body: customNote,
            urgent: true,
            rotateRequested: false,
            nowIso,
          });
        });
        const drain = await drainPendingDeliveries(orca, {
          projectId,
          targetRole: role,
          focus: false,
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'manual_rewake_role',
          projectId,
          role,
          utc_now: utcNow(),
        });
        return {
          woken: Boolean(drain.woken_count > 0),
          drain,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // 1-Click switch between Orca primary chat (`orca`) and optional Backup Web Chat (`web_ego`)
  // NEVER clears or overwrites `orca_chat_session_id` so switching back is instant & lossless!
  disposables.push(
    orca.panels.handle('team-hub.setRoleChatChannel', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = normalizeRole(input?.role);
        const chatChannel = input?.chatChannel === 'web_ego' ? 'web_ego' : 'orca';
        const webChatUrl = input?.webChatUrl !== undefined ? input.webChatUrl : null;
        if (!projectId || !role) throw new Error('projectId and role are required.');

        if (webChatUrl && String(webChatUrl).trim()) {
          const normIncoming = normalizeWebChatUrl(String(webChatUrl).trim());
          if (normIncoming) {
            const bindings = await collectAllWebChatBindings();
            const collision = bindings.find(
              (b) =>
                b.norm_url === normIncoming &&
                !(b.project_id === projectId && b.role === role)
            );
            if (collision) {
              throw new Error(
                `防串台保护：该网页对话链接已绑定给「${collision.project_name} · ${collision.label}」，请为当前项目另开一条独立 Gemini 对话并重新选取。`
              );
            }
          }
        }

        const result = await updateMemberProfile({
          projectId,
          role,
          chatChannel,
          webChatUrl,
          actorRole: 'human',
          actorSource: 'orca_panel',
        });

        let drained = null;
        if (chatChannel === 'orca') {
          drained = await drainPendingDeliveries(orca, {
            projectId,
            targetRole: role,
            focus: false,
          }).catch(() => null);
        }

        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'role_chat_channel_switched',
          projectId,
          role,
          chatChannel,
          utc_now: utcNow(),
        });
        return {
          ...result,
          chat_channel: chatChannel,
          drained,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // User-initiated read-only listing of open AI web chat tabs in Ego Browser (never closes tabs!)
  disposables.push(
    orca.panels.handle('team-hub.listEgoWebChats', async () => {
      try {
        const [tabs, bindings] = await Promise.all([
          listOpenEgoWebChatTabs(),
          collectAllWebChatBindings(),
        ]);
        const byNorm = new Map();
        for (const b of bindings) {
          if (b.norm_url) byNorm.set(b.norm_url, b);
        }
        const annotated = (tabs || []).map((t) => {
          const hit = byNorm.get(normalizeWebChatUrl(t.url)) || null;
          return {
            ...t,
            bound_to: hit
              ? {
                  project_id: hit.project_id,
                  project_name: hit.project_name,
                  role: hit.role,
                  label: hit.label,
                }
              : null,
          };
        });
        return { tabs: annotated };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // User-initiated 1-click safe push of coalesced reports (or fresh board snapshot) to Ego web chat
  // STRICTLY human-click-only; checks generating state & unsent draft before typing, never touches clipboard!
  disposables.push(
    orca.panels.handle('team-hub.pushToWebChat', async (input) => {
      if (webAutoPushBusy || drainingDeliveries) throw new Error('正在处理队列，请稍后重试。');
      webAutoPushBusy = true;
      try {
        const projectId = input?.projectId;
        const role = normalizeRole(input?.role);
        const customNote = input?.customNote ? String(input.customNote).trim() : '';
        if (!projectId || !role) throw new Error('projectId and role are required.');

        const entry = await getProjectDbById(projectId);
        if (!entry) throw new Error(`Project "${projectId}" not found.`);
        const board = await getProjectBoardById(projectId, { includeEvents: false, sweep: false });
        const member = (board.members || []).find((m) => m.role === role);
        if (!member) throw new Error(`角色 "${role}" 未找到。`);

        const nowIso = utcNow();
        runImmediateTransaction(entry.db, (tx) => {
          pruneObsoleteQueuedDeliveries(tx, role, { nowIso });
        });
        const queuedRows = webQueue(listQueuedDeliveries(entry.db, role), member);
        let bundle = coalesceQueuedDeliveriesForRole(groupDeliveries(queuedRows)[0]);

        const targetUrl =
          input?.webChatUrl !== undefined && String(input.webChatUrl).trim()
            ? String(input.webChatUrl).trim()
            : member.web_chat_url || '';

        if (bundle && webAddress(member.web_chat_url) !== webAddress(targetUrl)) {
          throw new Error('不能将待投递汇报改发到其他网页。');
        }
        const projectName = entry.location?.name || board.project?.name || projectId;
        const allBindings = await collectAllWebChatBindings();
        const otherBindings = allBindings.filter(
          (b) => !(b.project_id === projectId && b.role === role)
        );
        const otherWebEgoActive = otherBindings.filter((b) => b.chat_channel === 'web_ego');
        const otherBoundUrls = otherBindings.map((b) => b.web_chat_url).filter(Boolean);

        if (targetUrl) {
          const normTarget = normalizeWebChatUrl(targetUrl);
          const collision = otherBindings.find((b) => b.norm_url && b.norm_url === normTarget);
          if (collision) {
            return {
              sent: false,
              reason: 'web_url_collision',
              error: `防串台保护：该网页链接已绑定给「${collision.project_name} · ${collision.label}」，请为「${projectName}」另开独立 Gemini 对话并重新绑定。`,
              url: targetUrl,
              queued_count: bundle ? bundle.count : 0,
            };
          }
        } else if (otherWebEgoActive.length > 0) {
          return {
            sent: false,
            reason: 'web_url_required_multi_project',
            error: `多项目防串台保护：当前共有 ${otherWebEgoActive.length + 1} 个角色启用了网页备用对话，请先点「🔗 绑定本项目网页」选中「${projectName}」专属的 Gemini 对话链接后再推送。`,
            url: '',
            queued_count: bundle ? bundle.count : 0,
          };
        }

        if (bundle) {
          bundle = currentBundle(entry.db,role,bundle);
          if (!bundle) return {sent:false,reason:'superseded'};
        }
        const message = buildWebChatPushMessage({
          projectName,
          role: member.role,
          label: member.label || member.role,
          worktreePath: member.worktree_path || '',
          bundle,
          board,
          customNote,
        });

        const current = entry.db.prepare('SELECT * FROM member_profiles WHERE role=?').get(role);
        if (!current?.enabled || current.web_chat_url !== member.web_chat_url) {
          throw new Error('网页登记已变化，请刷新后重试。');
        }
        const pushRes = await pushMessageToEgoWebChat({
          targetUrl, message, excludeUrls: otherBoundUrls,
        }).catch(err => {
          if (!err.message.includes('操作结果不明')) throw err;
          return { sent: false, reason: 'receipt_unknown', error: err.message };
        });
        if (bundle && pushRes.reason === 'receipt_unknown') {
          runImmediateTransaction(entry.db, tx => recordDeliveryAttemptError(tx, bundle.ids, {
            errorMessage: 'receipt_unknown',
          }));
        }

        if (!pushRes.sent) {
          return {
            sent: false,
            reason: pushRes.reason || 'push_failed',
            error: pushRes.error || '未能发送到网页对话。',
            url: pushRes.url || targetUrl || '',
            title: pushRes.title || '',
            queued_count: bundle ? bundle.count : 0,
          };
        }

        // Persist matched URL if member didn't have one pinned yet, and mark coalesced deliveries DELIVERED
        if (!member.web_chat_url && pushRes.url) {
          await updateMemberProfile({
            projectId,
            role,
            webChatUrl: pushRes.url,
            actorRole: 'human',
            actorSource: 'orca_panel',
          }).catch(() => {});
        }
        if (bundle && bundle.ids.length > 0) {
          runImmediateTransaction(entry.db, (tx) => {
            markDeliveriesDelivered(tx, bundle.ids, { nowIso });
          });
        }
        recordWakeEvent(
          entry.db,
          projectId,
          {
            target_role: role,
            via: 'ego_web_chat_manual_push',
            web_url: pushRes.url || targetUrl || null,
            web_title: pushRes.title || null,
            bundled_count: bundle ? bundle.count : 0,
            trigger_event_id: bundle?.trigger_event_id || null,
          },
          nowIso
        );

        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'pushed_to_web_chat',
          projectId,
          role,
          utc_now: utcNow(),
        });
        return {
          sent: true,
          url: pushRes.url || targetUrl || '',
          title: pushRes.title || '',
          platform: detectWebChatPlatform(pushRes.url || targetUrl || ''),
          bundled_count: bundle ? bundle.count : 0,
          chars_sent: pushRes.chars_sent || message.length,
        };
      } catch (err) {
        throw wrapWorkerError(err);
      } finally {
        webAutoPushBusy = false;
      }
    })
  );

  // Toggle automatic background push to dedicated Ego web-lead TaskSpace (`team-hub-gemini-leads`)
  disposables.push(
    orca.panels.handle('team-hub.setAutoPushToWeb', async (input) => {
      try {
        const enabled = Boolean(input?.enabled);
        const prefs = writeWebBridgePrefs({ auto_push_to_web: enabled });
        if (enabled) {
          webAutoPushNextRetryAt.clear();
          void drainPendingDeliveries(orca).catch(() => {});
        }
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'auto_push_to_web_changed',
          enabled: prefs.auto_push_to_web,
          utc_now: utcNow(),
        });
        return { ok: true, auto_push_to_web: prefs.auto_push_to_web };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Dismiss/clear stale queued deliveries for a web_ego role (human explicitly confirms already handled)
  disposables.push(
    orca.panels.handle('team-hub.dismissWebQueue', async (input) => {
      try {
        const projectId = input?.projectId;
        const role = normalizeRole(input?.role);
        if (!projectId || !role) throw new Error('projectId and role are required.');
        const entry = await getProjectDbById(projectId);
        if (!entry) throw new Error(`Project "${projectId}" not found.`);
        const nowIso = utcNow();
        const cleared = runImmediateTransaction(entry.db, (tx) => {
          const member = tx.prepare('SELECT chat_channel, web_chat_url FROM member_profiles WHERE role=?').get(role);
          const rows = webQueue(listQueuedDeliveries(tx, role), member);
          if (rows.length === 0) return 0;
          const placeholders = rows.map(() => '?').join(', ');
          tx.prepare(
            `UPDATE pending_deliveries
             SET status = 'CANCELLED', last_error = 'human_dismissed_web_queue', updated_at = ?
             WHERE id IN (${placeholders}) AND status = 'QUEUED'`
          ).run(nowIso, ...rows.map((r) => r.id));
          return rows.length;
        });
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'web_queue_dismissed',
          projectId,
          role,
          cleared,
          utc_now: nowIso,
        });
        return { ok: true, cleared };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Dismiss / mark handled a pending human decision alert
  disposables.push(
    orca.panels.handle('team-hub.dismissHumanDecision', async (input) => {
      try {
        const projectId = input?.projectId;
        const decisionId = input?.decisionId;
        if (!projectId || !decisionId) throw new Error('projectId and decisionId are required.');
        const entry = await getProjectDbById(projectId);
        if (!entry) throw new Error(`Project "${projectId}" not found.`);
        const nowIso = utcNow();
        const updated = runImmediateTransaction(entry.db, (tx) =>
          resolveHumanDecision(tx, {
            decisionId,
            status: 'DISMISSED',
            nowIso,
          })
        );
        await refreshStatusBar(orca);
        orca.panels.post('team-hub.updated', {
          reason: 'human_decision_dismissed',
          projectId,
          decisionId,
          utc_now: nowIso,
        });
        return { dismissed: true, decision: updated };
      } catch (err) {
        throw wrapWorkerError(err);
      }
    })
  );

  // Instant queue drain & human-decision detection when any session finishes or waits
  disposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      try {
        if (payload?.state === 'done') {
          await drainPendingDeliveries(orca);
          await monitorGovernanceDriftAndContext(orca);
          orca.panels.post('team-hub.updated', {
            reason: 'agent_done',
            utc_now: utcNow(),
          });
        } else if (payload?.state === 'waiting' || payload?.state === 'blocked') {
          await monitorGovernanceDriftAndContext(orca);
          orca.panels.post('team-hub.updated', {
            reason: 'agent_waiting',
            utc_now: utcNow(),
          });
        }
      } catch (err) {
        orca.log(`agent.status.changed drain error: ${err.message}`);
      }
    })
  );

  const settings = await readPluginSettings(orca);
  if (settings.autoStartWebBoard) {
    try { await ensureEmbeddedWebBoard(settings); }
    catch (err) { orca.log(`Web Board unavailable: ${err.code || 'invalid configuration'}`); }
  }
  await refreshStatusBar(orca);
  void discoverRuntimeCatalog()
    .then(() => {
      orca.panels.post('team-hub.updated', { reason: 'catalog_ready', utc_now: utcNow() });
    })
    .catch(() => {});
  await maybeAutoWakeOnNewEvents(orca, settings);

  // Idempotent startup maintenance:
  // 1) Sync shared dependency caches (`node_modules`, nested monorepo deps) into pre-existing worktrees
  // 2) Reconcile pre-existing backlog under single-primary-session + governance hard-lock rules
  void (async () => {
    try {
      // Activating a different runtime must not alter existing worktrees or
      // replay old tasks. Explicit queued messages and new events still work.
      if (changedRuntime) {
        orca.log('Runtime changed. Skipped startup dependency sync and backlog replay.');
        return;
      }
      await syncAllProjectsDependenciesOnStartup(orca);
      if (settings.autoWakeOnHandoff) {
        const rec = await reconcilePendingBacklog(orca, { force: false });
        if (rec.woken_count > 0) {
          orca.log(`Startup backlog reconcile delivered to ${rec.woken_count} pending role(s).`);
        }
      }
      await monitorGovernanceDriftAndContext(orca);
      orca.panels.post('team-hub.updated', { reason: 'startup_reconcile_done', utc_now: utcNow() });
    } catch (err) {
      orca.log(`startup maintenance error: ${err.message}`);
    }
  })();

  // Fast 2.5s lightweight SQLite event watcher + coalesced delivery queue drainer
  eventWatchTimer = setInterval(async () => {
    try {
      const latestSettings = await readPluginSettings(orca);
      await maybeAutoWakeOnNewEvents(orca, latestSettings);
    } catch (err) {
      orca.log(`event watch tick error: ${err.message}`);
    }
  }, 2500);

  pollTimer = setInterval(async () => {
    try {
      await refreshStatusBar(orca);
      await monitorGovernanceDriftAndContext(orca);
    } catch (err) {
      orca.log(`poll error: ${err.message}`);
    }
  }, settings.refreshIntervalSec * 1000);
}

export async function deactivate() {
  if (!activation) return;
  await activation;
  try { await disposePlugin(); }
  finally { activation = null; }
}

async function disposePlugin() {
  if (eventWatchTimer) {
    clearInterval(eventWatchTimer);
    eventWatchTimer = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (embeddedWebServer) {
    const srv = embeddedWebServer;
    embeddedWebServer = null;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  while (disposables.length > 0) {
    const d = disposables.pop();
    try {
      d?.dispose?.();
    } catch {
      // ignore dispose errors
    }
  }
  pendingPmProbes.clear();
  closeAllDbs();
}
