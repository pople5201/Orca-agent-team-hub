import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Panel requests select a known destination, never a caller-supplied path.
const roots = new Map([
  ['agents', '.agents/skills'],
  ['claude', '.claude/skills'],
  ['codex', '.codex/skills'],
  ['antigravity', '.gemini/antigravity-cli/skills'],
  ['gemini', '.gemini/config/skills'],
]);

// Older builds wrote these exact originals without an install receipt.
const previousSkills = new Set([
  'd571b2f6ebabe587a380a018dba72484c143be7370dd5aaac9dd58a9cde212b6', // v1.1.0
  'd53a618d7e3beae58d3ee49ebeee38773b562520c3fafb8d8f5a0d169abbb0c0', // v1.0.3
  '4ed0ae01cdf6d93c083da1448ecdcb1e7647dff69b6d06fdfb4b3655a591ae31', // 1.1.0-rc.1
]);

function inspect(root, home, bundled) {
  let dir = home;
  for (const part of [...root.split('/'), 'team-hub']) {
    dir = path.join(dir, part);
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return 'absent';
    if (!info.isDirectory()) return 'protected';
  }
  const file = path.join(dir, 'SKILL.md');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return 'absent';
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) return 'protected';
  const bytes = fs.readFileSync(file);
  if (bundled.equals(bytes)) return 'installed';
  const digest = createHash('sha256').update(bytes).digest('hex');
  return previousSkills.has(digest) ? 'previous' : 'protected';
}

function bundledSkill() {
  return fs.readFileSync(new URL('../../skills/team-hub/SKILL.md', import.meta.url));
}

export function listSkillTargets(home = os.homedir()) {
  const bundled = bundledSkill();
  return Array.from(roots, ([id, root]) => {
    let status = 'protected';
    try { status = inspect(root, home, bundled); } catch { /* unreadable files stay untouched */ }
    return { id, file: `~/${root}/team-hub/SKILL.md`, status };
  });
}

// One explicit action per file. Never auto-update, overwrite, or delete a directory.
export function changeSkillFile(id, action, home = os.homedir()) {
  const root = roots.get(id);
  if (!root || !['install', 'remove'].includes(action)) throw new Error('无效的技能操作');
  const file = path.join(home, root, 'team-hub', 'SKILL.md');
  const bundled = bundledSkill();
  const status = inspect(root, home, bundled);
  if (action === 'install' && status === 'absent') {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bundled, { flag: 'wx', mode: 0o600 });
  } else if (action === 'remove' && (status === 'installed' || status === 'previous')) {
    fs.unlinkSync(file);
  } else {
    throw new Error('文件已有改动或路径不安全，已保留原文件。请刷新后再检查。');
  }
  return listSkillTargets(home);
}
