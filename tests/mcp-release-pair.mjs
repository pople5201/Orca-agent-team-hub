// Offline acceptance only. Supply two trusted full commit IDs from this repo.
// Export into a fresh private directory and use each release's own installer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest, here, lab, modes, packet, roundTrip } from './mcp-lab.mjs';
import { activationFor } from '../src/mcp/runtime-loader.js';

const commits = process.argv.slice(2);
assert.equal(commits.length,2);
for (const sha of commits) assert.match(sha,/^[a-f0-9]{40}$/);
const git = args => execFileSync('git',args,{cwd:here,maxBuffer:16*1024*1024});
git(['merge-base','--is-ancestor',...commits]);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mcp-pair-')));
function release(sha) {
  const dir = path.join(root,sha);
  fs.mkdirSync(dir,{mode:0o700});
  const archive = git(['-c','tar.umask=0022','archive',sha,'src','orca-plugin.json','package.json']);
  execFileSync('tar',['-xf','-','-C',dir],{input:archive});
  return dir;
}
function evidence(mode, run, client, data) {
  process.stdout.write(JSON.stringify({
    mode, run, node:process.versions.node, ids:client.received,
    connection:digest([client.child.pid,client.root]).slice(0,12),
    handshakes:client.stats.handshakes, same_role_task_and_binding:true, ...data,
  }) + '\n');
}
try {
  const [first,second] = commits.map(release);
  const a = activationFor(first), b = activationFor(second);
  assert.notEqual(a.digest,b.digest);
  assert.equal(a.files.get('src/mcp/runtime-loader.js'),b.files.get('src/mcp/runtime-loader.js'));
  assert.notEqual(a.files.get('src/mcp/server.js'),b.files.get('src/mcp/server.js'));
  process.stdout.write(JSON.stringify({commits,source:[a.digest,b.digest]})+'\n');
  for (const mode of modes) {
    await lab(mode, async f => {
      await roundTrip(f, ({version,before,after,restored,toolsA,toolsB,written}) => {
        assert.equal(version,before.version);
        assert.equal(before.version,'1.5.1');
        assert.equal(after.version,'1.5.2');
        assert.equal(restored.version,before.version);
        assert.equal(written.version,before.version);
        assert.equal(before.tools_sha256,undefined);
        assert.equal(after.update_state,'current');
        assert.equal(after.tools_sha256,digest(toolsB));
        assert.notEqual(digest(toolsA),digest(toolsB));
        assert.deepEqual(toolsA.map(t=>[t.name,t.inputSchema]),toolsB.map(t=>[t.name,t.inputSchema]));
        assert.equal(f.changes.length,2);
        assert.match(after.recovery_guidance.disconnected_connection,/Reconnect/);
        assert.equal(restored.tools_sha256,undefined);
        evidence(mode,'A-B-A',f,{
          tools:[digest(toolsA),digest(toolsB)],versions:[before.version,written.version,after.version,restored.version],
          generations:[before.runtime_generation,after.runtime_generation,restored.runtime_generation],
          listChanges:f.changes.length,commentRows:1,commentEvents:1,repeat:'STALE_VERSION',
        });
      });
    },{first,second});
    await lab(mode, async f => {
      await f.init();
      await f.claim(2);
      assert.equal((await f.status(3)).active_source_sha256,a.digest);
      f.boot(f.b);
      const good = await f.status(4);
      assert.equal(good.active_source_sha256,b.digest);
      assert.equal(good.runtime_generation,2);
      const retired = f.a + '-retired';
      let id = 5;
      for (const moved of [false,true]) {
        if (moved) fs.renameSync(f.a,retired);
        for (const damage of [
          () => fs.unlinkSync(f.entry),
          () => fs.chmodSync(f.entry,0),
          () => fs.writeFileSync(f.entry,'// incomplete activation'),
          () => fs.writeFileSync(f.entry,fs.readFileSync(f.entry,'utf8').replace(f.b,f.b+'-missing')),
        ]) {
          damage();
          f.rpc(packet(undefined,'notifications/cancelled'));
          const kept = await f.status(id++);
          assert.equal(kept.update_state,'unverified');
          assert.equal(kept.active_source_sha256,b.digest);
          assert.equal(kept.runtime_generation,2);
          assert.equal(kept.thread_id,good.thread_id);
          assert.equal(digest(await f.list(id++)),good.tools_sha256);
          f.boot(f.b);
          assert.equal((await f.status(id++)).thread_id,good.thread_id);
        }
      }
      fs.renameSync(retired,f.a);
      f.boot(f.a);
      const restored = await f.status(id++);
      assert.equal(restored.runtime_generation,3);
      assert.equal(restored.active_source_sha256,a.digest);
      assert.equal(f.changes.length,2);
      // B replaces A under the same path, with an older server timestamp.
      // No activation yet: A must still handle this request.
      fs.renameSync(f.a,retired);
      fs.renameSync(f.b,f.a);
      fs.utimesSync(path.join(f.a,'src/mcp/server.js'),1,1);
      const partial = await f.status(id++);
      assert.equal(partial.thread_id,restored.thread_id);
      assert.equal(partial.retained,true);
      assert.equal(f.boot(f.a,f.b),true);
      const updated = await f.status(id++);
      assert.equal(updated.runtime_generation,4);
      assert.equal(updated.active_source_sha256,b.digest);
      assert.equal(updated.tools_sha256,good.tools_sha256);
      assert.equal(updated.update_state,'current');
      evidence(mode,'retention',f,{invalidPointers:8,keptGeneration:2,rollback:3,samePath:4});
    },{first,second});
  }
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
