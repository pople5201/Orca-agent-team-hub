import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { roleGuide } from './playbooks.js';

const execFileAsync = promisify(execFile);

// A continuing Web Lead session owns its dedicated TaskSpace. A push never
// claims, closes or takes over a user's Space, even on the manual path.
export const SUPPORTED_WEB_CHAT_HOSTS = Object.freeze([
  'gemini.google.com',
  'aistudio.google.com',
  'chatgpt.com',
  'claude.ai',
  'grok.com',
  'chat.deepseek.com',
]);

export const DEDICATED_WEB_LEAD_SPACE_NAME = 'team-hub-gemini-leads';

export function findEgoBrowserBin(env = process.env) {
  if (env?.EGO_BROWSER_COMMAND && String(env.EGO_BROWSER_COMMAND).trim()) {
    return String(env.EGO_BROWSER_COMMAND).trim();
  }
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'ego-browser'),
    '/opt/homebrew/bin/ego-browser',
    '/usr/local/bin/ego-browser',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'ego-browser';
}

export function normalizeWebChatUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return trimmed.replace(/[?#].*$/, '').replace(/\/+$/, '');
  }
}

export function detectWebChatPlatform(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    if (host.includes('gemini.google.com')) return 'Gemini';
    if (host.includes('aistudio.google.com')) return 'AI Studio';
    if (host.includes('chatgpt.com')) return 'ChatGPT';
    if (host.includes('claude.ai')) return 'Claude';
    if (host.includes('grok.com')) return 'Grok';
    if (host.includes('deepseek.com')) return 'DeepSeek';
    return host || 'Web';
  } catch {
    return 'Web';
  }
}

export function isSupportedWebChatUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      SUPPORTED_WEB_CHAT_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Selects the best matching open Ego tab for a role's optional `targetUrl`.
 * Exported for pure unit testing.
 */
export function selectBestMatchingWebTab(tabs, targetUrl = '', { excludeUrls = [] } = {}) {
  const list = Array.isArray(tabs) ? tabs.filter((t) => t && t.url) : [];
  if (list.length === 0) return null;

  const cleanTarget = String(targetUrl || '').trim();
  if (cleanTarget) {
    const exact = list.find((t) => t.url === cleanTarget);
    if (exact) return exact;
    const normTarget = normalizeWebChatUrl(cleanTarget);
    if (normTarget) {
      const byNorm = list.find((t) => normalizeWebChatUrl(t.url) === normTarget);
      if (byNorm) return byNorm;
    }
    return null;
  }

  // No URL pinned: exclude URLs already bound to other projects/roles so projects never crosstalk.
  const excludedSet = new Set(
    (Array.isArray(excludeUrls) ? excludeUrls : [])
      .map((u) => normalizeWebChatUrl(u))
      .filter(Boolean)
  );
  const candidates = excludedSet.size > 0
    ? list.filter((t) => !excludedSet.has(normalizeWebChatUrl(t.url)))
    : list;
  if (candidates.length === 0) return null;

  // Prefer an active Gemini conversation tab (`/app/<id>`).
  // If multiple distinct unpinned Gemini conversations are open, refuse to guess!
  const geminiConv = candidates.filter(
    (t) =>
      /gemini\.google\.com\/(u\/\d+\/)?app\/[a-z0-9]+/i.test(t.url)
  );
  if (geminiConv.length === 1) return geminiConv[0];
  if (geminiConv.length > 1) return null;
  const anyGemini = candidates.filter((t) => /gemini\.google\.com/i.test(t.url));
  if (anyGemini.length === 1) return anyGemini[0];
  if (anyGemini.length > 1) return null;
  const anySupported = candidates.filter((t) => isSupportedWebChatUrl(t.url));
  if (anySupported.length === 1) return anySupported[0];
  return null;
}

function summarizeBoard(board) {
  const c = board.counts || {};
  const ep = Array.isArray(board.epics) && board.epics.length > 0 ? board.epics[0] : null;
  const summaryLines = [
    `当前看板统计：进行中 ${c.IN_PROGRESS || 0} · 待验收 ${c.IN_REVIEW || 0} · 已合并 ${c.MERGED || 0} · 待裁决 ${c.NEEDS_LEAD || 0}`,
  ];
  if (ep) {
    summaryLines.push(`最新 Epic：${ep.id}（${ep.status}）${ep.title || ''}`);
  }
  const escalations = (board.tasks || []).filter((t) => t.status === 'NEEDS_LEAD');
  if (escalations.length > 0) {
    summaryLines.push(
      `待裁决工单：${escalations.map((t) => `${t.id} ${t.title || ''}`).join('；')}`
    );
  }
  return summaryLines.join('\n');
}

/**
 * Builds a concise, actionable Chinese report message to push into the web backup chat.
 */
export function buildWebChatPushMessage({
  projectName,
  role,
  label,
  worktreePath,
  bundle = null,
  board = null,
  customNote = '',
} = {}) {
  const parts = [];
  const roleLabel = label || role || '总负责人';
  parts.push(`【Team-Hub 汇报同步 · ${projectName || '当前项目'} · ${roleLabel}】`);

  if (customNote && String(customNote).trim()) {
    parts.push(`业主附言：${String(customNote).trim()}`);
  }

  if (bundle && bundle.body && String(bundle.body).trim()) {
    const cleanBody = String(bundle.body).trim();
    parts.push(`本次待处理事件（共 ${bundle.count || 1} 条）：\n${cleanBody}`);
  } else if (board) {
    parts.push(summarizeBoard(board));
  }

  if (role === 'lead') parts.push(roleGuide(role));
  if (worktreePath) {
    parts.push(
      `请先调用 team-hub.team_status(worktree_path="${worktreePath}", claimed_role="${role}") 核对最新账本状态后，按职责给出汇报、裁决或终审意见。`
    );
  } else {
    parts.push('请先调用 team-hub.team_status 核对最新账本状态后处理。');
  }

  return parts.join('\n\n');
}

async function runEgoNodeScript(script, { env = process.env, timeoutMs = 25_000 } = {}) {
  const bin = findEgoBrowserBin(env);
  const guide = await execFileAsync(bin, ['skill'], { env, timeout: 10_000 });
  if (!guide.stdout.includes('end of guide')) throw new Error('无法确认 ego-browser 版本指南。');
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    const proc = execFile(bin, ['nodejs'], { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => err ? reject(new Error('Ego 操作结果不明，请核实对话。')) : resolve({ stdout, stderr }));
    proc.stdin.on('error', reject);
    proc.stdin.end(script);
  });
  const marker = '__TEAM_HUB_EGO_JSON__';
  const combined = `${String(stdout || '')}\n${String(stderr || '')}`;
  const lines = combined.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(marker);
    if (idx !== -1) {
      try { return JSON.parse(lines[i].slice(idx + marker.length)); }
      catch { break; }
    }
  }
  throw new Error('Ego 操作结果不明，请核实对话。');
}

// Runs in ego-browser nodejs. Serialized as source to keep the implementation
// syntax-checked and testable with the exact same interface as production.
export async function webChatRound(api, { spaceName, hosts, target, message, list }) {
  const spaces = await api.listTaskSpaces();
  const space = spaces.find(s => s.id !== 0 && s.name === spaceName);
  if (!space) return { sent: false, tabs: [], reason: 'confirmed_chat_missing', error: '网页专用空间未打开。' };
  if (space.ownership !== 'agent') {
    return { sent: false, tabs: [], reason: 'space_unavailable', error: '专用空间未就绪或正在由用户操作。' };
  }
  const task = await api.useTaskSpace(spaceName);
  const normalize = raw => {
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && hosts.includes(u.hostname) && !u.username && !u.password && !u.port
        ? u.origin + u.pathname.replace(/\/+$/, '') : '';
    } catch { return ''; }
  };
  const all = await task.tabs();
  const tabs = all.filter(t => normalize(t.url));
  if (list) return { tabs: tabs.map(t => ({
    space_id: space.id, space_name: spaceName, title: t.title || t.url, url: t.url,
  })) };
  const exact = tabs.filter(t => normalize(t.url) === target);
  if (!exact.length && all.length && all.every(t => t.url && t.url !== 'about:blank')) {
    return { sent: false, reason: 'confirmed_chat_missing', error: '专用空间已没有这条对话。' };
  }
  if (exact.length !== 1 || !exact[0].label || exact[0].openedBy === 'unknown') {
    return { sent: false, reason: 'ambiguous_web_tab', error: '无法唯一核实专用空间中的对话。' };
  }
  const page = task.page(exact[0].label);
  await page.snapshot();
  const inspect = () => {
    const visible = el => Boolean(el.offsetWidth && el.offsetHeight && getComputedStyle(el).visibility !== 'hidden');
    const selector = ['rich-textarea .ql-editor[contenteditable="true"]', '#prompt-textarea',
      '[contenteditable="true"][role="textbox"]', 'textarea'].find(s =>
      document.querySelectorAll(s).length === 1 && visible(document.querySelector(s)));
    const el = selector && document.querySelector(selector);
    return {
      selector, url: location.href,
      busy: [...document.querySelectorAll('button[aria-label*="停止"],button[aria-label*="Stop"],[data-testid="stop-button"],.function-block.running')].some(visible),
      text: el ? String(el.value ?? el.innerText ?? '').trim() : '',
    };
  };
  async function submit() {
    await page.keyboard.press('Enter');
    const confirmed = await page.waitForFunction(({ sel, url }) => {
      const el = document.querySelector(sel);
      return location.href === url && el && !String(el.value ?? el.innerText ?? '').trim() &&
        [...document.querySelectorAll('button[aria-label*="停止"],button[aria-label*="Stop"],[data-testid="stop-button"],.function-block.running')]
          .some(b => b.offsetWidth && b.offsetHeight);
    }, { sel: first.selector, url: first.url }, { timeout: 5000 }).catch(() => false);
    await page.snapshot();
    return confirmed ? { sent: true, space_id: space.id, url: first.url, method: 'enter_key' }
      : { sent: false, reason: 'receipt_unknown', error: '已尝试发送，请核实网页对话，暂不重发。' };
  }

  const first = await page.evaluate(inspect);
  const invalidComposer = state => state.busy || state.text ||
    state.selector !== first.selector || normalize(state.url) !== target;
  if (!first.selector || normalize(first.url) !== target) return { sent: false, reason: 'composer_not_found' };
  if (invalidComposer(first)) return { sent: false, reason: first.busy ? 'busy_generating' : 'draft_present' };
  await page.focus(first.selector);
  if (invalidComposer(await page.evaluate(inspect))) return { sent: false, reason: 'composer_changed' };
  return fillCheckedDraft();

  async function fillCheckedDraft() {
    await page.keyboard.insertText(message);
    const filled = await page.evaluate(inspect);
    const flat = s => s.replace(/\s+/g, ' ').trim();
    if (filled.busy || flat(filled.text) !== flat(message) || normalize(filled.url) !== target ||
        !await page.evaluate(sel => document.activeElement === document.querySelector(sel), first.selector)) {
      return { sent: false, reason: 'draft_present' };
    }
    return submit();
  }
}

function runBridge(options, env) {
  const input = { spaceName: DEDICATED_WEB_LEAD_SPACE_NAME, hosts: SUPPORTED_WEB_CHAT_HOSTS, ...options };
  const script = `const run = (${webChatRound.toString()});
const result = await run({ listTaskSpaces, useTaskSpace }, ${JSON.stringify(input)});
process.stdout.write('__TEAM_HUB_EGO_JSON__' + JSON.stringify(result) + '\\n');`;
  return runEgoNodeScript(script, { env, timeoutMs: 30_000 });
}

export async function listOpenEgoWebChatTabs({ env = process.env } = {}) {
  const res = await runBridge({ list: true }, env);
  return (res.tabs || []).map(t => ({
    ...t, platform: detectWebChatPlatform(t.url), normalized_url: normalizeWebChatUrl(t.url),
  }));
}

export async function pushMessageToEgoWebChat({
  targetUrl = '', message, excludeUrls = [], backgroundAuto = false, env = process.env,
} = {}) {
  if (!String(message || '').trim()) throw new Error('推送消息内容不能为空。');
  const target = normalizeWebChatUrl(targetUrl);
  if (!isSupportedWebChatUrl(targetUrl) || !/\/(?:app|c|chat|prompts|s)\/[\w-]+$/.test(target)) {
    return { sent: false, reason: backgroundAuto ? 'auto_push_requires_pinned_url' : 'pinned_url_required',
      error: '请先登记专属网页对话链接。' };
  }
  if (excludeUrls.some(url => normalizeWebChatUrl(url) === target)) {
    return { sent: false, reason: 'web_url_collision', error: '该网页对话已经属于其他项目或岗位。' };
  }
  return runBridge({ target, message: String(message).trim() }, env);
}
