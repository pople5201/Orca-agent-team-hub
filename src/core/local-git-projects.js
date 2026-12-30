import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalizePath, getTeamHubHome, resolveProjectLocation } from './db.js';
import { TeamHubError } from './engine.js';

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function reject(message) {
  throw new TeamHubError('INVALID_INPUT', message);
}

// A host worker may itself have been launched inside a different Git checkout.
export function repoGit(root, args) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[key];
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: args[0] === 'worktree' ? 0 : 5000,
  }).trimEnd();
}

function managedRoot(env) {
  const home = canonicalizePath(getTeamHubHome(env));
  const root = path.dirname(home);
  return path.basename(home) === '.team-hub' && stat(path.join(root, 'projects')) &&
    stat(path.join(root, 'worktrees')) ? root : null;
}

export function localGitRoot(input, env = process.env) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || /[\r\n]/.test(input)) {
    reject('请选择本地 Git 仓库的绝对路径。');
  }
  const root = fs.realpathSync(input);
  const gitDir = path.join(root, '.git');
  const gitStat = stat(gitDir);
  if (!gitStat?.isDirectory()) reject('请选择独立 Git 仓库根目录。');
  const storage = managedRoot(env);
  if (storage && (path.dirname(root) !== path.join(storage, 'projects') ||
      fs.statSync(root).dev !== fs.statSync(storage).dev)) reject('仓库不在登记的项目根目录。');
  let info;
  try {
    info = repoGit(root, ['rev-parse', '--show-toplevel', '--absolute-git-dir',
      '--path-format=absolute', '--git-common-dir', '--verify', 'HEAD^{commit}']).split(/\r?\n/);
  } catch {
    throw new TeamHubError('INVALID_STATE', '仓库不可用或尚无有效提交，请核对后刷新列表。');
  }
  const [top, dir, common, commit] = info;
  if (!commit || top !== root || dir !== gitDir || common !== gitDir) reject('仓库根目录或 Git 目录不匹配。');
  return { root, identity: [gitStat.dev, gitStat.ino].join(':') };
}

export function localGitProjects(projects, registry, env = process.env) {
  const byRoot = new Map();
  const registered = new Map(Object.values(registry.projects).map(p => [p.repo_root, p.project_id]));
  for (const p of projects) {
    if (!p?.id || !['git', 'folder'].includes(p.kind) || (p.hostId != null && p.hostId !== 'local')) continue;
    let repo;
    try { repo = localGitRoot(p.path, env); } catch { continue; }
    const prior = byRoot.get(repo.root);
    if (prior && (prior.kind === 'git' || p.kind !== 'git')) continue;
    const teamId = registered.get(repo.root) || null;
    byRoot.set(repo.root, {
      id: p.id, name: p.name || path.basename(repo.root), kind: p.kind, hostId: 'local',
      path: repo.root, selectionKey: JSON.stringify([p.id, p.kind, p.path, repo.root, repo.identity]),
      team_project_id: teamId, initialized: Boolean(teamId),
    });
  }
  return [...byRoot.values()];
}

export function selectedGitProject(projects, id, key) {
  const matches = projects.filter(p => p.id === id);
  if (matches.length !== 1 || !key || matches[0].selectionKey !== key) {
    reject('项目登记或仓库已变更，请刷新并重新选择。');
  }
  return matches[0];
}

function checkDirectory(dir, device, required = false) {
  const info = stat(dir);
  if (!info && !required) return;
  if (!info?.isDirectory() || fs.realpathSync(dir) !== dir || info.dev !== device) {
    reject('工作树目录缺失、经过链接或跨卷。');
  }
}

// Keep the managed projects/<repo> and worktrees/<repo> under one physical root.
export function gitWorktreesBase(root, requested = null, env = process.env) {
  const parent = path.dirname(root);
  const storage = path.dirname(parent);
  const name = path.basename(root);
  const trees = path.join(storage, 'worktrees');
  const device = fs.statSync(root).dev;
  if (path.basename(parent) === 'projects' && (stat(trees) ||
      path.dirname(canonicalizePath(getTeamHubHome(env))) === storage)) {
    checkDirectory(storage, device, true);
    checkDirectory(trees, device, true);
    const base = path.join(trees, name);
    if (requested && path.resolve(requested) !== base) reject('工作树目录与项目布局不符。');
    checkDirectory(base, device);
    return base;
  }
  const base = requested ? path.resolve(requested) : path.join(parent, name + '-team-wt');
  let ancestor = base;
  while (!stat(ancestor)) ancestor = path.dirname(ancestor);
  checkDirectory(ancestor, device, true);
  return base;
}

export function verifyRegisteredRoot(project, projectId, env = process.env) {
  const { root } = localGitRoot(project.repo_root, env);
  const loc = resolveProjectLocation(root);
  const dbPath = path.join(canonicalizePath(getTeamHubHome(env)), 'projects', projectId, 'team-hub.db');
  if (project.repo_root !== root || project.project_id !== projectId || loc.projectId !== projectId ||
      project.git_common_dir !== loc.gitCommonDir || fs.realpathSync(project.db_path) !== dbPath) {
    reject('项目登记与当前物理仓库不一致。');
  }
  return root;
}

export function verifyRoleWorktree(root, dir, role, { native = false, allowMissing = false } = {}) {
  const device = fs.statSync(root).dev;
  const parent = path.dirname(dir);
  checkDirectory(parent, device);
  if (stat(path.join(parent, '.git'))) reject('工作树父目录已被其他仓库占用。');
  if (!stat(dir) && allowMissing) return false;
  checkDirectory(dir, device, true);
  const marker = path.join(dir, '.git');
  if (!stat(marker)?.isFile()) reject('目标已占用或不是独立工作树。');
  const loc = resolveProjectLocation(dir);
  if (loc.worktreeRoot !== dir || loc.repoRoot !== root || loc.gitCommonDir !== path.join(root, '.git')) {
    reject('工作树属于其他仓库。');
  }
  const gitdir = repoGit(dir, ['rev-parse', '--absolute-git-dir']);
  if (path.dirname(gitdir) !== path.join(root, '.git', 'worktrees') ||
      fs.realpathSync(gitdir) !== gitdir ||
      path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'gitdir'), 'utf8').trim()) !== marker) {
    reject('工作树反向登记不一致。');
  }
  const roleFile = path.join(dir, '.agent-role');
  const bound = stat(roleFile);
  if (bound) {
    if (!bound.isFile() || bound.nlink !== 1 || fs.readFileSync(roleFile, 'utf8').trim() !== role) {
      reject('工作树岗位不匹配或身份文件不安全。');
    }
  } else if (!native && loc.branch !== 'team/' + role) {
    reject('目标工作树与请求的岗位不一致。');
  }
  return true;
}
