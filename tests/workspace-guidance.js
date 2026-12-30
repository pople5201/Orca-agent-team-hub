import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeAllDbs, getProjectDbById } from '../src/core/db.js';
import { getProjectBoardById, getTeamStatus } from '../src/core/engine.js';
import { addGitMemberToProject, provisionGitTeamProject, removeMemberFromProject, updateMemberProfile } from '../src/core/provision.js';
import { listTemplates } from '../src/core/templates.js';
import { changeSkillFile, listSkillTargets } from '../src/core/skill-files.js';
import activate, { deactivate, buildRoleHandoffMessage, buildRoleStartupPrompt } from '../src/plugin/worker.js';

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guidance-')));
  const worktrees = path.join(root, 'worktrees');
  const env = { TEAM_HUB_HOME: path.join(root, 'hub'), ORCA_USER_DATA_PATH: root };
  t.after(() => {
    closeAllDbs();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function repo(id) {
    const dir = path.join(root, id);
    execFileSync('git', ['init', '-qb', 'main', dir]);
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '原始项目指引\n');
    execFileSync('git', ['-C', dir, 'add', 'AGENTS.md']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      'commit', '-qm', 'start']);
    return dir;
  }
  const create = (id, templateId, roles) => provisionGitTeamProject({
    repoPath: repo(id), worktreesBase: path.join(worktrees, id), env, roles, templateId,
  });
  return { root, env, worktrees, repo, create };
}

const read = file => fs.readFileSync(file, 'utf8');
const templates = listTemplates();

async function verifyTeam(project, env, merged) {
  const status = await getProjectBoardById(project.project_id, { env, sweep: false });
  assert.equal(status.governance_mode, merged ? 'merged_pm' : 'three_tier');
  assert.ok(!project.guidance.some(item => item.status === 'skipped'), JSON.stringify(project.guidance));
  assert.equal(read(path.join(project.repo_root || status.project.repo_root, 'AGENTS.md')), '原始项目指引\n');
  for (const member of status.members.filter(m => m.provisioned)) {
    const { role, worktree_path: wt } = member;
    const guide = read(path.join(wt, 'AGENTS.md'));
    const { role_guide } = await getTeamStatus({ worktreePath: wt, env });
    const texts = [guide, role_guide, buildRoleStartupPrompt(member, wt),
      buildRoleHandoffMessage(member, wt, 'resume'), buildRoleHandoffMessage(member, wt, 'start', { isNewSession: true })];
    for (const text of texts) {
      assert.equal(text.includes('负责人亲审'), role === 'lead' || (merged && role === 'pm'), role);
      assert.equal(text.includes('总控负责拆单'), role === 'pm', role);
      assert.equal(text.includes('门禁照常'), ['lead','pm'].includes(role), role);
      if (role === 'pm' || role === 'lead') assert.match(text, /最新业主决定.*暂停冲突写入.*保留成果.*正式派工/);
    }
    if (role !== 'pm' && role !== 'lead') assert.equal(guide, '原始项目指引\n');
    else assert.equal(read(path.join(wt, 'CLAUDE.md')), '@AGENTS.md\n');
  }
}

test('role guidance follows every Git template, explicit subsets, disabling, restoring and adding a lead', async t => {
  const { create, env } = sandbox(t);
  assert.equal(templates.length, 8);
  for (const template of templates) {
    const project = await create(template.id, template.id);
    await verifyTeam(project, env, template.id === 'lite_tool');
    if (template.id === 'lite_tool') {
      await addGitMemberToProject({ projectId: project.project_id, role: 'lead', env });
      await verifyTeam(project, env, false);
    }
  }
  const project = await create('subset', 'web_site', ['pm','custom_role']);
  await verifyTeam(project, env, true);
  const opts = { projectId: project.project_id, role: 'lead', env };
  await addGitMemberToProject(opts);
  await verifyTeam(project, env, false);
  await updateMemberProfile({ ...opts, enabled: false });
  const pm = project.members.find(m => m.role === 'pm').worktree_path;
  assert.match(read(path.join(pm, 'AGENTS.md')), /负责人亲审/);
  await updateMemberProfile({ ...opts, enabled: true });
  await verifyTeam(project, env, false);
  await removeMemberFromProject(opts);
  await verifyTeam(project, env, true);
  const workers = await create('workers', 'core_team', ['general_dev']);
  const status = await getTeamStatus({ env, worktreePath: workers.members[0].worktree_path });
  assert.equal(status.members.some(m => m.merged_governance), false);
  assert.doesNotMatch(status.role_guide, /负责人亲审/);
});

test('native panel provisions every template and omits unchecked roles before startup and board delivery', async t => {
  const { repo, root, env, worktrees } = sandbox(t);
  const cli = path.join(root, 'mock.cjs');
  fs.writeFileSync(cli, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs'), path = require('node:path');",
    "const args = process.argv.slice(2);",
    "if (args[0] !== 'worktree' || args[1] !== 'list') process.exit(1);",
    "const project = path.basename(args[args.indexOf('--repo') + 1]);",
    "const dir = path.join(__dirname, 'worktrees', project);",
    "const worktrees = fs.readdirSync(dir).map(role => ({id:project+'-'+role,path:path.join(dir,role),identity:{key:role},",
    "  parentWorktreeId: ['pm','lead'].includes(role) ? null : project+'-pm' }));",
    'process.stdout.write(JSON.stringify({ok:true,result:{worktrees}}));',
  ].join('\n'), { mode: 0o700 });
  const methods = new Map();
  const workspaces = [];
  let currentProject;
  const prior = { ...process.env };
  env.ORCA_CLI_COMMAND = cli;
  Object.assign(process.env, env);
  try {
    await activate({
      host: {
        has: name => ['project.list','workspace.create','workspace.list','workspace.rename','settings.get'].includes(name),
        async call(name, input) {
          if (name === 'settings.get') return { settings: { autoWakeOnHandoff: false } };
          if (name === 'project.list') return { projects: [currentProject] };
          if (name === 'workspace.list') return { workspaces };
          if (name === 'workspace.rename') return {};
          assert.equal(name, 'workspace.create');
          const role = input.name.replace(/^team-/, '');
          const wt = path.join(worktrees, input.projectId, role);
          execFileSync('git', ['-C', path.join(root, input.projectId), 'worktree', 'add', '-qb', 'team/' + role, wt]);
          workspaces.push({ name: input.name, path: wt, projectId: input.projectId, id: input.projectId + '-' + role });
          return { workspaceId: workspaces.at(-1).id };
        },
      },
      log() {}, events: { on() {} }, commands: { register() {} },
      panels: { post() {}, handle(name, fn) { methods.set(name, fn); } },
    });
    for (const template of [...templates, { id: 'web_site', subset: true }]) {
      const id = template.subset ? 'subset' : template.id;
      currentProject = { id, name:id, kind:'git', path:repo(id), hostId:'local' };
      const [choice] = (await methods.get('team-hub.projects')()).orca_projects;
      const result = await methods.get('team-hub.provisionProject')({
        orcaSelectionKey: choice.selectionKey,
        templateId: template.id, orcaProjectId: id, defaultSurface: 'terminal',
        roles: template.subset ? ['pm','general_dev'] : undefined,
      });
      assert.equal(result.mode, 'orca_native');
      assert.deepEqual(result.worktree_layout.skipped, []);
      assert.deepEqual(result.worktree_layout.failed, []);
      const merged = id === 'lite_tool' || id === 'subset';
      await verifyTeam(result, env, merged);
      const panel = await methods.get('team-hub.board')({ projectId: result.project_id, sweep: false });
      assert.equal(panel.governance_mode, merged ? 'merged_pm' : 'three_tier');
      if (template.subset) assert.deepEqual(panel.members.map(m => m.role).sort(), ['general_dev','pm']);
    }
  } finally {
    await deactivate();
    for (const key of Object.keys(env)) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
});

test('six-team migration is scoped, repeatable and reversible with user edits and stale bindings protected', async t => {
  const { env, root, worktrees, create } = sandbox(t);
  const script = fileURLToPath(new URL('../scripts/team-guidance.mjs', import.meta.url));
  const backup = path.join(root, 'receipts');
  const files = [];
  const snapshots = [];
  const original = '自定义指引\r\n<!-- TEAM-HUB-LEAD-ALIGNMENT -->\ngrilling\n<!-- /TEAM-HUB-LEAD-ALIGNMENT -->\n';
  for (let i = 0; i < 6; i++) {
    const project = await create('team-' + i, i ? 'core_team' : 'lite_tool', i ? ['lead','pm'] : ['pm']);
    const { db } = await getProjectDbById(project.project_id, { env });
    const snapshot = () => JSON.stringify(['member_profiles','events','pending_deliveries','tasks','heartbeats']
      .map(table => db.prepare('SELECT * FROM ' + table).all()));
    snapshots.push([snapshot, snapshot()]);
    for (const member of project.members) {
      const file = path.join(member.worktree_path, 'AGENTS.md');
      files.push(file);
      fs.writeFileSync(file, original);
      fs.chmodSync(file, 0o640);
      fs.unlinkSync(path.join(member.worktree_path, 'CLAUDE.md'));
    }
  }
  const run = (action, expected = 0, count = '6') => {
    const result = spawnSync(process.execPath, ['--no-warnings', script, action, '--root', root, '--hub', env.TEAM_HUB_HOME,
      '--worktrees', worktrees, '--backup', backup, '--projects', count, '--merged', '1'], { encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr + result.stdout);
    return result.stdout && JSON.parse(result.stdout);
  };
  run('preview', 1, '7');
  const preview = run('preview');
  assert.deepEqual([preview.lead, preview.pm, preview.merged], [5,6,1]);
  assert.equal(preview.results.filter(row => row.status === 'update').length, 11);
  assert.ok(files.every(file => read(file) === original));
  assert.ok(!fs.existsSync(backup));
  assert.ok(run('apply').results.every(row => row.status === 'updated'));
  assert.ok(files.every(file => read(file).startsWith(original) && (fs.statSync(file).mode & 0o777) === 0o640));
  const hashes = files.map(read);
  assert.equal(hashes.filter(text => text.includes('负责人亲审')).length, 6);
  assert.equal(hashes.filter(text => text.includes('总控负责拆单')).length, 6);
  assert.ok(run('apply').results.every(row => row.status === 'current'));
  assert.deepEqual(files.map(read), hashes);
  fs.appendFileSync(files[0], '新内容');
  assert.equal(run('rollback', 2).results.filter(r => r.status === 'skipped').length, 1);
  assert.ok(read(files[0]).endsWith('新内容'));
  fs.writeFileSync(files[0], hashes[0]);
  assert.ok(run('rollback').results.every(r => r.status === 'restored'));
  assert.ok(files.every(file => read(file) === original && !fs.existsSync(path.join(path.dirname(file), 'CLAUDE.md'))));
  fs.appendFileSync(files[1], '<!-- TEAM-HUB-DELEGATION -->');
  fs.unlinkSync(files[2]);
  fs.symlinkSync(files[3], files[2]);
  fs.writeFileSync(path.join(path.dirname(files[4]), '.agent-role'), 'general_dev\n');
  const custom = path.join(path.dirname(files[5]), 'CLAUDE.md');
  fs.writeFileSync(custom, 'custom');
  assert.equal(run('apply', 2).results.filter(item => item.status === 'skipped').length, 4);
  assert.ok(read(files[1]).endsWith('<!-- TEAM-HUB-DELEGATION -->'));
  assert.ok(fs.lstatSync(files[2]).isSymbolicLink());
  assert.equal(read(files[4]), original);
  assert.equal(read(custom), 'custom');
  for (const [snapshot, baseline] of snapshots) assert.equal(snapshot(), baseline);
});

test('bundled guidance and each opt-in skill target stay independent of workspace provisioning', async t => {
  const { root, create } = sandbox(t);
  const targets = listSkillTargets(root);
  assert.equal(targets.length, 5);
  for (const target of targets) {
    assert.equal(target.status, 'absent');
    changeSkillFile(target.id, 'install', root);
    assert.match(read(path.join(root, target.file.slice(2))), /负责人亲审/);
  }
  const file = path.join(root, targets[0].file.slice(2));
  fs.appendFileSync(file, '\ncustom');
  const link = path.join(root, targets[1].file.slice(2));
  fs.unlinkSync(link);
  fs.symlinkSync(file, link);
  changeSkillFile(targets[2].id, 'remove', root);
  await create('team', 'core_team');
  assert.deepEqual(listSkillTargets(root).map(t => t.status), ['protected','protected','absent','installed','installed']);
  assert.ok(read(file).endsWith('custom'));
  assert.throws(() => changeSkillFile(targets[1].id, 'remove', root));
});
