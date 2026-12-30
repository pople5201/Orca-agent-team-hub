import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { getProjectDbById, readRegistry, resolveProjectLocation } from '../src/core/db.js';
import { provisionGitTeamProject } from '../src/core/provision.js';
import activate, { deactivate } from '../src/plugin/worker.js';

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { encoding: 'utf8', stdio: 'pipe' }).trim();
}

async function hostFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-picker-')));
  const projects = path.join(root, 'projects');
  const trees = path.join(root, 'worktrees');
  fs.mkdirSync(projects);
  fs.mkdirSync(trees);
  const cli = path.join(root, 'mock.cjs');
  fs.writeFileSync(cli, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs'), path = require('node:path');",
    'const args = process.argv.slice(2);',
    "if (args[0] !== 'worktree' || args[1] !== 'list') process.exit(1);",
    "const repo = path.basename(args[args.indexOf('--repo') + 1]);",
    "const dir = path.join(__dirname, 'worktrees', repo);",
    "const worktrees = fs.readdirSync(dir).map(id => ({id, path:path.join(dir,id), identity:{key:id},",
    "  parentWorktreeId: ['pm','lead'].includes(id) ? null : 'pm' }));",
    'process.stdout.write(JSON.stringify({ok:true,result:{worktrees}}));',
  ].join('\n'), { mode: 0o700 });
  const env = { TEAM_HUB_HOME: path.join(root, '.team-hub'), ORCA_USER_DATA_PATH: root, ORCA_CLI_COMMAND: cli };
  const old = { ...process.env };
  const handlers = new Map();
  const writes = [];
  const spaces = [];
  const listing = { projects: [], truncated: false };
  Object.assign(process.env, env);
  t.after(async () => {
    await deactivate();
    for (const name of Object.keys(env)) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await activate({
    host: {
      has: method => ['workspace.list','workspace.create','workspace.rename','project.list','settings.get'].includes(method),
      async call(method, input) {
        if (method === 'settings.get') return { settings: { autoWakeOnHandoff:false } };
        if (method === 'project.list') return listing;
        if (method === 'workspace.list') return { workspaces:spaces };
        writes.push({ method, ...input });
        if (method === 'workspace.rename') return {};
        assert.equal(method, 'workspace.create');
        const project = listing.projects.find(p => p.id === input.projectId);
        assert.equal(project.kind, 'git');
        const role = input.name.replace(/^team-/, '');
        const dest = path.join(trees, path.basename(project.path), role);
        git(project.path, 'worktree', 'add', '-qb', 'team/' + role, dest);
        spaces.push({ id:role, kind:'worktree', name:input.name, path:dest, projectId:project.id, hostId:'local' });
        return { workspaceId:role };
      },
    },
    events: { on() {} }, commands: { register() {} }, log() {},
    panels: { post() {}, handle(key, handler) { handlers.set(key, handler); } },
  });

  function repo(name, withCommit = true) {
    const dir = path.join(projects, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-qb', 'main');
    if (withCommit) git(dir, 'commit', '--allow-empty', '-qm', 'initial');
    return dir;
  }
  function register(id, dir, kind = 'folder', hostId = 'local') {
    const item = { id, name:id, path:dir, kind, hostId };
    listing.projects.push(item);
    return item;
  }
  const request = (name, args) => handlers.get('team-hub.' + name)(args);
  const choices = async () => (await request('projects', {})).orca_projects;
  const create = (choice, extra = {}) => request('provisionProject', {
    templateId:'core_team', roles:['pm','general_dev'], defaultSurface:'terminal',
    orcaProjectId:choice.id, orcaSelectionKey:choice.selectionKey, ...extra,
  });
  const add = (projectId, role = 'qa_review') => request('addMember', { projectId, role, preferredSurface:'terminal' });
  return { root, projects, trees, env, repo, register, choices, create, add, request, writes, listing, spaces };
}

function link(target, alias) {
  fs.symlinkSync(path.relative(path.dirname(alias), target), alias);
}

test('picker lists committed physical roots once, favors native Git and never initializes folders', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('sample with space');
  const alias = path.join(f.root, 'previous');
  link(repo, alias);
  const child = path.join(repo, 'child');
  fs.mkdirSync(child);
  const nonrepo = path.join(f.projects, 'plain');
  fs.mkdirSync(nonrepo);
  const unborn = f.repo('empty', false);
  const linked = path.join(f.projects, 'linked');
  git(repo, 'worktree', 'add', '-qb', 'linked', linked);
  const outside = path.join(f.root, 'external');
  fs.mkdirSync(outside);
  git(outside, 'init', '-qb', 'main');
  git(outside, 'commit', '--allow-empty', '-qm', 'outside');
  const escaped = path.join(f.projects, 'redirect');
  link(outside, escaped);
  f.register('alias', alias);
  f.register('duplicate', repo);
  f.register('child', child);
  f.register('plain', nonrepo);
  f.register('empty', unborn);
  f.register('linked', linked);
  f.register('dead', path.join(f.projects, 'gone'));
  f.register('remote', f.repo('remote'), 'git', 'ssh:remote');
  f.register('paired', f.repo('paired'), 'folder', 'runtime:paired');
  f.register('escaped', escaped);
  const entries = () => fs.readdirSync(repo, {recursive:true}).sort().map(name => {
    const s = fs.lstatSync(path.join(repo, name));
    return [name, s.size, s.mtimeMs];
  });
  const before = entries();
  const [choice] = await f.choices();
  assert.equal(choice.id, 'alias');
  assert.equal(choice.path, repo);
  assert.equal(choice.kind, 'folder');
  assert.equal(choice.initialized, false);
  assert.equal((await f.choices()).length, 1);
  f.register('native', repo, 'git');
  assert.deepEqual((await f.choices()).map(p => p.id), ['native']);
  f.listing.projects.reverse();
  assert.deepEqual((await f.choices()).map(p => p.id), ['native']);
  assert.deepEqual(entries(), before);
  assert.ok(!fs.existsSync(path.join(nonrepo, '.git')));
  assert.throws(() => git(unborn, 'rev-parse', '--verify', 'HEAD'));
  assert.deepEqual(readRegistry(f.env).projects, {});
  assert.deepEqual(f.writes, []);
  assert.deepEqual(fs.readdirSync(f.trees), []);
});

test('picker routes a former folder and added roles through physical Git with the managed layout', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('converted');
  const alias = path.join(f.root, 'converted');
  link(repo, alias);
  f.register('old', alias);
  const [choice] = await f.choices();
  const project = await f.create(choice);
  assert.equal(project.repo_root, repo);
  assert.equal(project.worktrees_base, path.join(f.trees, 'converted'));
  assert.equal(project.project_id, resolveProjectLocation(repo).projectId);
  assert.equal(project.worktree_layout.failed.length, 0);
  assert.equal((await f.choices())[0].team_project_id, project.project_id);
  await f.add(project.project_id);
  const bound = readRegistry(f.env).projects[project.project_id];
  assert.equal(bound.repo_root, repo);
  assert.equal(bound.git_common_dir, path.join(repo,'.git'));
  const { db } = await getProjectDbById(project.project_id, { env:f.env });
  for (const role of ['pm','general_dev','qa_review']) {
    const target = path.join(f.trees, 'converted', role);
    assert.equal(bound.worktrees[role], target);
    assert.equal(db.prepare('SELECT worktree_path FROM member_profiles WHERE role=?').get(role).worktree_path, target);
    assert.equal(fs.realpathSync(target), target);
    assert.equal(resolveProjectLocation(target).projectId, project.project_id);
    assert.equal(fs.readFileSync(path.join(target, '.agent-role'), 'utf8').trim(), role);
    assert.equal(git(target, 'branch', '--show-current'), 'team/' + role);
  }
  assert.match(fs.readFileSync(path.join(bound.worktrees.pm,'AGENTS.md'),'utf8'), /负责人亲审/);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(fs.readdirSync(f.projects), ['converted']);
  assert.equal(fs.readlinkSync(alias), 'projects/converted');
  assert.ok(!fs.existsSync(path.join(f.root, 'converted-team-wt')));
  const other = f.repo('other');
  fs.unlinkSync(alias);
  link(other, alias);
  await assert.rejects(f.add(project.project_id, 'late_role'));
  assert.ok(!fs.existsSync(path.join(project.worktrees_base, 'late_role')));
  assert.equal(git(other,'worktree','list','--porcelain').match(/^worktree /gm).length, 1);
  assert.deepEqual(f.writes, []);
});

test('picker rejects a stale or missing registration even with a separate repoPath in the request', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('first'), second = f.repo('second');
  const alias = path.join(f.root, 'alias');
  link(repo, alias);
  const entry = f.register('same',alias);
  const [choice] = await f.choices();
  const submit = () => f.create(choice, { repoPath:second });
  fs.unlinkSync(alias);
  link(second, alias);
  await assert.rejects(submit());
  fs.unlinkSync(alias);
  link(repo, alias);
  entry.hostId = 'ssh:another';
  await assert.rejects(submit());
  entry.hostId = 'local';
  entry.kind = 'git';
  await assert.rejects(submit());
  entry.kind = 'folder';
  f.listing.truncated = true;
  await assert.rejects(submit());
  f.listing.truncated = false;
  git(repo, 'update-ref', '-d', 'refs/heads/main');
  await assert.rejects(submit());
  f.listing.projects.length = 0;
  await assert.rejects(submit());
  assert.deepEqual(fs.readdirSync(f.trees), []);
  assert.deepEqual(readRegistry(f.env).projects, {});
  assert.deepEqual(f.writes, []);
});

test('picker preserves native workspace creation and manual physical repo paths', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('native');
  f.register('alias', repo);
  f.register('preferred', repo, 'git');
  const [choice] = await f.choices();
  const created = await f.create(choice);
  assert.equal(created.mode, 'orca_native');
  await f.add(created.project_id);
  assert.deepEqual(f.writes.filter(w => w.method === 'workspace.create').map(w => w.projectId),
    ['preferred','preferred','preferred']);
  const count = f.writes.length;
  const manual = f.repo('manual');
  const result = await f.request('provisionProject', { repoPath:manual, roles:['pm'] });
  await f.add(result.project_id, 'general_dev');
  assert.equal(result.worktrees_base, path.join(f.trees, 'manual'));
  assert.equal(fs.realpathSync(path.join(result.worktrees_base, 'general_dev')), path.join(f.trees,'manual','general_dev'));
  assert.equal(f.writes.length, count);
});

test('wizard submits the displayed selection even when the background list changes', async t => {
  const f = await hostFixture(t);
  const entry = f.register('stable-id', f.repo('before'));
  const ui = { showWizard:true, wizardCheckedRolesByTpl:{}, orcaProjects:await f.choices() };
  const originalKey = ui.orcaProjects[0].selectionKey;
  const fields = new Map();
  function field(id) {
    if (!fields.has(id)) fields.set(id, {
      value:'', querySelectorAll:() => [],
      addEventListener(event, handler) { this[event] = handler; },
    });
    return fields.get(id);
  }
  const notices = [];
  const requests = [];
  const html = fs.readFileSync(new URL('../src/plugin/panel.html', import.meta.url), 'utf8');
  const code = html.slice(html.indexOf('function renderWizard()'), html.indexOf('function isActivelyEditingInside('));
  const render = runInNewContext(code + '\nrenderWizard', {
    ui, getTemplates: () => [], esc: String,
    buildModelOptions: () => '', buildEffortOptions: () => '', buildAgentOptions: () => '',
    document: { getElementById:field, querySelectorAll:() => [{ value:'pm' }] },
    orca: { plugin: { async request(name, payload) {
      requests.push(payload);
      return f.request(name.slice('team-hub.'.length), payload);
    } } },
    showNotice(message) { notices.push(message); },
  });
  render();
  assert.match(field('setupWizard').innerHTML, /value="stable-id" selected/);
  field('wizOrcaProj').value = entry.id;
  field('wizOrcaProj').change();
  entry.path = f.repo('after');
  ui.orcaProjects = await f.choices();
  await field('wizCreateBtn').click();
  assert.equal(requests[0].orcaSelectionKey, originalKey);
  assert.match(notices[0], /重新选择/);
  assert.match(field('setupWizard').innerHTML, /selected disabled/);
  assert.deepEqual(fs.readdirSync(f.trees), []);
  assert.deepEqual(f.writes, []);
});

test('picker refuses a native workspace from another repository or outside its managed layout', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('native'), foreign = f.repo('foreign');
  f.register('native',repo,'git');
  const [choice] = await f.choices();
  const ws = { id:'existing', name:'team-pm', kind:'worktree', projectId:'native', hostId:'local' };
  f.spaces.push(ws);
  for (const [source, dir] of [[foreign, path.join(f.trees,'native','pm')], [repo, path.join(f.root,'misplaced')]]) {
    git(source, 'worktree','add','-qb','team/pm',dir);
    ws.path = dir;
    await assert.rejects(f.create(choice, { roles:['pm'] }));
    assert.equal(fs.existsSync(path.join(dir, '.agent-role')), false);
  }
  assert.deepEqual(f.writes, []);
  assert.deepEqual(readRegistry(f.env).projects, {});
});

test('picker refuses a worktrees root link and an existing linked target on addMember', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('app');
  f.register('folder', repo);
  const [choice] = await f.choices();
  const outside = path.join(f.root, 'keep');
  fs.mkdirSync(outside);
  fs.rmdirSync(f.trees);
  link(outside, f.trees);
  await assert.rejects(f.create(choice));
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(f.trees);
  fs.mkdirSync(f.trees);
  const project = await f.create(choice);
  const target = path.join(project.worktrees_base, 'qa_review');
  link(outside, target);
  await assert.rejects(f.add(project.project_id));
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(readRegistry(f.env).projects[project.project_id].worktrees.qa_review, undefined);
  assert.deepEqual(f.writes, []);
});

test('picker refuses redirected worktree parents, foreign checkouts and conflicting role markers before binding', async t => {
  const f = await hostFixture(t);
  const repo = f.repo('valid');
  const other = f.repo('other');
  f.register('converted',repo);
  const [choice] = await f.choices();
  const base = path.join(f.trees, 'valid');
  const dir = path.join(base, 'general_dev');
  await assert.rejects(provisionGitTeamProject({ repoPath:repo, env:f.env, worktreesBase:other, roles:['pm'] }));
  link(other, base);
  await assert.rejects(f.create(choice));
  fs.unlinkSync(base);
  fs.mkdirSync(base);
  link(other,dir);
  await assert.rejects(f.create(choice));
  fs.unlinkSync(dir);
  git(other,'worktree','add','-qb','team/general_dev',dir);
  await assert.rejects(f.create(choice));
  assert.ok(!fs.existsSync(path.join(dir,'.agent-role')));
  git(other, 'worktree','remove',dir);
  git(repo, 'worktree','add','-qb','team/general_dev',dir);
  const victim = path.join(other,'safe');
  fs.writeFileSync(victim,'preserve');
  link(victim,path.join(dir,'.agent-role'));
  await assert.rejects(f.create(choice));
  assert.equal(fs.readFileSync(victim, 'utf8'), 'preserve');
  fs.unlinkSync(path.join(dir,'.agent-role'));
  fs.writeFileSync(path.join(dir,'.agent-role'),'qa_review');
  await assert.rejects(f.create(choice));
  assert.equal(fs.readFileSync(path.join(dir,'.agent-role'),'utf8'),'qa_review');
  assert.ok(!fs.existsSync(path.join(base, 'pm')));
  assert.deepEqual(readRegistry(f.env).projects, {});
  assert.deepEqual(f.writes, []);
});
