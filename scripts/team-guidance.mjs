import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { workspaceGuidance } from '../src/core/workspace-guidance.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries(['root', 'hub', 'worktrees', 'backup', 'projects', 'merged'].map(key => [key, { type: 'string' }])),
});
const [action = 'preview'] = positionals;
if (positionals.length > 1 || !['preview','apply','rollback'].includes(action) ||
    !values.root || !values.hub || !values.worktrees || !values.backup) {
  throw new Error('team-guidance.mjs preview|apply|rollback --root DIR --hub DIR --worktrees DIR --backup DIR [--projects N --merged N]');
}

const root = fs.realpathSync(values.root);
function checked(dir, allowNew = false) {
  const full = path.resolve(dir);
  const target = allowNew && !fs.existsSync(full) ? path.dirname(full) : full;
  if (!full.startsWith(root + path.sep) || fs.realpathSync(target) !== target) {
    throw new Error('目标越界或路径含链接');
  }
  return full;
}
const hub = checked(values.hub);
const allowedRoot = checked(values.worktrees);
const backup = checked(values.backup, action !== 'rollback');
if (backup === allowedRoot || backup.startsWith(allowedRoot + path.sep)) throw new Error('备份应位于岗位树之外');
const registry = checked(path.join(hub, 'registry.json'));
const projects = Object.entries(JSON.parse(fs.readFileSync(registry, 'utf8')).projects);
if (!projects.length || (values.projects && projects.length !== Number(values.projects))) {
  throw new Error('登记项目数量与预期不符');
}

function run(mode) {
  return projects.flatMap(([id, project]) => {
    let db;
    try {
      const expected = path.join(hub, 'projects', id, 'team-hub.db');
      if (!/^[a-z0-9-]+$/.test(id) || id !== project.project_id ||
          fs.realpathSync(project.db_path) !== checked(expected)) throw new Error('账本登记不一致');
      db = new DatabaseSync(expected, { readOnly: true });
      const meta = Object.fromEntries(db.prepare("SELECT key,value FROM meta WHERE key IN ('project_id','repo_root')").all()
        .map(row => [row.key, row.value]));
      if (meta.project_id !== id || meta.repo_root !== checked(project.repo_root)) throw new Error('账本身份不符');
      return workspaceGuidance(db, project, { action: mode, backup, allowedRoot });
    } catch (err) {
      return [{ project_id: id, status: 'skipped', reason: err.code || err.message }];
    } finally {
      db?.close();
    }
  });
}

const plan = run('preview');
const targets = plan.filter(entry => entry.name === 'AGENTS.md');
const count = role => targets.filter(entry => entry.role === role).length;
const merged = targets.filter(entry => entry.merged).length;
if (values.merged !== undefined && (merged !== Number(values.merged) ||
    count('pm') !== projects.length || count('lead') + merged !== projects.length)) {
  process.stderr.write(JSON.stringify(plan) + '\n');
  throw new Error('登记岗位数量或兼任模式与预期不符');
}
const results = action === 'preview' ? plan : run(action);
process.stdout.write(JSON.stringify({ action, projects: projects.length, lead: count('lead'), pm: count('pm'), merged, results }) + '\n');
if (results.some(item => item.status === 'skipped')) process.exitCode = 2;
