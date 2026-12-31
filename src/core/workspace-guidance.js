import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectLocation } from './db.js';
import { isMergedPmGovernance } from './engine.js';
import { governanceGuide, legacyGovernanceGuide } from './playbooks.js';

const begin = '<!-- TEAM-HUB-DELEGATION -->';
const end = '<!-- /TEAM-HUB-DELEGATION -->';
const checksum = data => data === null ? null : createHash('sha256').update(data).digest('hex');

function renderBlock(guide, role, merged) {
  const mode = merged ? 'merged_pm' : 'three_tier';
  const condition = role === 'pm' ? ' 且治理模式为 ' + mode : '';
  return [
    begin, '## Team-Hub 分工',
    '仅适用于本团队已启用的 .agent-role 为 ' + role + condition + ' 的工作区。启动、接续、压缩或切换后先按项目约定查询 team_status，以当前治理模式和 role_guide 为准。岗位或模式已变时忽略此段。',
    guide, end,
  ].join('\n');
}

function block(role, merged, previous = false) {
  return renderBlock(governanceGuide(role, merged, { previous }), role, merged);
}

function knownBlocks(role, merged) {
  return [false, true].flatMap(previous => [
    block(role, merged, previous),
    renderBlock(legacyGovernanceGuide(role, merged, { previous }), role, merged),
  ]);
}

function nextGuide(original, role, merged) {
  const desired = block(role, merged);
  const text = original ?? '';
  if (!text.includes('TEAM-HUB-DELEGATION')) {
    return text + (text && !text.endsWith('\n') ? '\n' : '') + (text ? '\n' : '') + desired + '\n';
  }
  const start = text.indexOf(begin);
  const finish = text.indexOf(end);
  const prior = text.slice(start, finish + end.length);
  if (text.split('TEAM-HUB-DELEGATION').length !== 3 || start < 0 || finish <= start ||
      ![true,false].some(mode => knownBlocks(role, mode).includes(prior))) {
    throw new Error('分工段有修改、重复或缺失，保留原件');
  }
  return text.replace(prior, desired);
}

function read(file, maxBytes = 1024 * 1024) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { text: null, mode: null };
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) {
    throw new Error('非普通单链接小文件，保留原件');
  }
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || text.includes('\0')) throw new Error('文件编码异常，保留原件');
  return { text, mode: stat.mode & 0o777 };
}

function verifyTarget(project, member, allowedRoot) {
  const root = member.worktree_path;
  if (!root || project.worktrees?.[member.role] !== root || fs.realpathSync(root) !== root ||
      (allowedRoot && !root.startsWith(allowedRoot + path.sep))) throw new Error('工作区越界或登记不一致');
  const loc = resolveProjectLocation(root);
  if (loc.projectId !== project.project_id || loc.worktreeRoot !== root || loc.repoRoot !== project.repo_root ||
      loc.gitCommonDir !== project.git_common_dir || root === loc.repoRoot ||
      read(path.join(root, '.agent-role')).text?.trim() !== member.role) throw new Error('项目或岗位绑定不一致');
  const marker = path.join(root, '.git');
  const gitdir = read(marker).text?.match(/^gitdir:\s*(.+)$/m)?.[1];
  if (!gitdir) throw new Error('仅限独立 Git 工作区');
  const dir = fs.realpathSync(path.resolve(root, gitdir));
  if (path.dirname(dir) !== path.join(loc.gitCommonDir, 'worktrees') ||
      path.resolve(dir, read(path.join(dir, 'gitdir')).text?.trim() || '') !== marker) {
    throw new Error('工作区反向绑定不一致');
  }
  return root;
}

function replaceIfCurrent(file, before, after) {
  const check = () => {
    const current = read(file);
    if (current.text !== before.text || current.mode !== before.mode) throw new Error('检测到并发修改，保留现场');
  };
  if (after.text === null) {
    check();
    fs.unlinkSync(file);
    return;
  }
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, after.text, { flag: 'wx', mode: 0o600 });
  try {
    fs.chmodSync(tmp, after.mode);
    check();
    if (before.text === null) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function proposed(name, original, role, merged) {
  if (name === 'AGENTS.md') return nextGuide(original, role, merged);
  if (original === null) return '@AGENTS.md\n';
  if (!/^\s*@(?:\.\/)?AGENTS\.md\s*$/m.test(original)) throw new Error('自定义 Claude 指引未引用 AGENTS.md，保留原件');
  return original;
}

function updateFile({ project, member, merged, allowedRoot, name, action, backup }) {
  const root = verifyTarget(project, member, allowedRoot);
  const file = path.join(root, name);
  const before = read(file);
  const receipt = path.join(backup, project.project_id + '-' + member.role + '-' + name + '.json');
  const readReceipt = () => read(receipt, 8 * 1024 * 1024).text;
  if (action === 'rollback') {
    const data = readReceipt();
    if (!data) return 'no_backup';
    const record = JSON.parse(data);
    if (record.file !== file || checksum(record.original.text) !== record.before ||
        checksum(proposed(name, record.original.text, member.role, record.merged)) !== record.after) {
      throw new Error('备份记录与目标不符');
    }
    if (before.text === record.original.text && before.mode === record.original.mode) return 'restored';
    if (checksum(before.text) !== record.after || before.mode !== record.mode) throw new Error('迁移后有修改，保留现场');
    replaceIfCurrent(file, before, record.original);
    return 'restored';
  }

  const text = proposed(name, before.text, member.role, merged);
  if (text === before.text) return 'current';
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('追加后超过大小限制，保留原件');
  if (action === 'preview') return before.text === null ? 'create' : 'update';
  if (action !== 'apply') throw new Error('未知操作');
  const mode = before.mode ?? 0o600;
  const record = { file, merged, mode, original: before, before: checksum(before.text), after: checksum(text) };
  const parent = path.dirname(backup);
  if (!fs.existsSync(parent)) {
    if (fs.realpathSync(path.dirname(parent)) !== path.dirname(parent)) throw new Error('备份父目录含链接');
    fs.mkdirSync(parent, { mode: 0o700 });
  }
  if (fs.realpathSync(parent) !== parent) throw new Error('备份父目录含链接');
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(backup) !== backup) throw new Error('备份路径含链接');
  // One private receipt per target, complete before the first replacement.
  if (fs.existsSync(receipt)) {
    if (readReceipt() !== JSON.stringify(record)) throw new Error('备份已存在且不匹配');
  } else {
    fs.writeFileSync(receipt, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
  }
  verifyTarget(project, member, allowedRoot);
  replaceIfCurrent(file, before, { text, mode });
  return 'updated';
}

// This path never opens a writable ledger, sends mail or edits user skills.
export function workspaceGuidance(db, project, { action = 'preview', backup, allowedRoot } = {}) {
  const results = [];
  const merged = isMergedPmGovernance(db);
  const profiles = db.prepare("SELECT role,enabled,worktree_path FROM member_profiles WHERE role IN ('lead','pm')").all();
  for (const role of ['lead', 'pm']) {
    const member = profiles.find(m => m.role === role);
    const target = { project_id: project.project_id, role, merged: role === 'pm' && merged };
    if (!member && !project.worktrees?.[role]) continue;
    if (!member?.enabled) {
      results.push({ ...target, status: 'skipped', reason: member ? '岗位已停用' : '缺少岗位档案' });
      continue;
    }
    // Roll back the import before the text it references.
    const names = action === 'rollback' ? ['CLAUDE.md','AGENTS.md'] : ['AGENTS.md','CLAUDE.md'];
    for (const name of names) {
      try {
        const status = updateFile({ project, member, merged: target.merged, allowedRoot, name, action, backup });
        results.push({ ...target, name, status });
      } catch (err) {
        results.push({ ...target, name, status: 'skipped', reason: err.code || err.message });
        if (name === 'AGENTS.md') break;
      }
    }
  }
  return results;
}
