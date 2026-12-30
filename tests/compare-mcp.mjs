// Standalone upgrade test. Pass the trusted pre-upgrade commit from this repository.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensurePlugAndPlayBootstrap } from '../src/core/catalog.js';
import { closeAllDbs } from '../src/core/db.js';
import { provisionGitTeamProject } from '../src/core/provision.js';

const base = process.argv[2];
assert.match(base || '', /^[0-9a-f]{8,40}$/);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-upgrade-')));
const env = { PATH: process.env.PATH, TMPDIR: root, TEAM_HUB_HOME: path.join(root,'hub'), ORCA_USER_DATA_PATH: root };
if (process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = '1';
const source = fileURLToPath(new URL('..', import.meta.url));
const previous = path.join(root, 'previous');
// An old release must install its own static launcher for the legacy control.
let legacy;
const pointTo = pluginRoot => (pluginRoot === previous ? legacy : ensurePlugAndPlayBootstrap)({ pluginRoot, env }).mcp_entry_path;

async function probe(entry, worktree, expected, switchTo = null) {
  const child = spawn(process.execPath, ['--no-warnings', entry], {
    env, cwd: root, stdio: ['pipe','pipe','ignore'], timeout: 15000,
  });
  const exited = once(child, 'close');
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    for (let i = 0; i < (switchTo ? 2 : 1); i++) {
      if (i) pointTo(switchTo);
      const request = { jsonrpc: '2.0', id: i + 1, method: 'tools/call',
        params: { name: 'team_status', arguments: { worktree_path: worktree, include_events: false } } };
      child.stdin.write(JSON.stringify(request) + '\n');
      const response = JSON.parse((await replies.next()).value);
      assert.equal(response.result.isError, false);
      const status = JSON.parse(response.result.content[0].text);
      assert.equal(Boolean(status.mcp_runtime.governance_checks), expected);
      assert.equal(Array.isArray(status.governance_warnings), expected);
      assert.equal(status.role_guide.includes('暂停冲突写入'), expected);
    }
  } finally {
    child.stdin.end();
    const [code] = await exited;
    assert.equal(code, 0);
  }
}

try {
  fs.mkdirSync(previous);
  const archive = execFileSync('git', ['archive', base, 'src', 'skills', 'package.json', 'orca-plugin.json'],
    { cwd: source, maxBuffer: 16 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', previous], { input: archive });
  legacy = (await import(pathToFileURL(path.join(previous, 'src/core/catalog.js')))).ensurePlugAndPlayBootstrap;
  const repo = path.join(root, 'app');
  execFileSync('git', ['init', '-qb', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    'commit', '-qm', 'start', '--allow-empty']);
  const project = await provisionGitTeamProject({ repoPath: repo, env, templateId:'core_team' });
  const lead = project.members.find(m => m.role === 'lead').worktree_path;
  closeAllDbs();
  const entry = pointTo(previous);
  await probe(entry, lead, false, source);
  await probe(entry, lead, true);
  await probe(pointTo(previous), lead, false);
  process.stdout.write('Original process stayed old after entry switch. Fresh process loaded checks. Restored entry loaded old guide.\n');
} finally {
  closeAllDbs();
  fs.rmSync(root, { recursive: true, force: true });
}
