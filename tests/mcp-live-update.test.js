import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { digest, lab, modes, packet, roundTrip } from './mcp-lab.mjs';
import { activationFor } from '../src/mcp/runtime-loader.js';

const server = root => path.join(root,'src/mcp/server.js');
const change = (file, from, to) => {
  const old = fs.readFileSync(file, 'utf8');
  assert.ok(old.includes(from));
  fs.writeFileSync(file, old.replace(from, to));
  fs.utimesSync(file, 10, 10);
};

for (const mode of modes) {
  test(mode + ' keeps the last good runtime through invalid activations with and without the original package', () =>
    lab(mode, async f => {
      const { a, b, entry, boot, status, rpc, list } = f;
      await f.init();
      const original = await list(2);
      fs.writeFileSync(entry,'// incomplete activation');
      assert.deepEqual(await list(3),original);
      boot(a);
      assert.deepEqual(await list(4),original);
      change(server(b), 'Inspect live project status', 'Check live project status');
      boot(b);
      const current = await status(5);
      assert.equal(current.runtime_generation,2);
      assert.equal(current.update_state,'current');
      assert.equal(current.active_source_sha256,activationFor(b).digest);
      const toolsB = await list(6);
      assert.notDeepEqual(toolsB,original);
      assert.equal(current.tools_sha256,digest(toolsB));
      const moved = a + '-retired';
      let id = 7;
      for (const retired of [false,true]) {
        if (retired) fs.renameSync(a,moved);
        for (const damage of [
          () => fs.unlinkSync(entry),
          () => fs.chmodSync(entry,0),
          () => fs.writeFileSync(entry,'// incomplete activation'),
          () => fs.writeFileSync(entry,fs.readFileSync(entry,'utf8').replace(b,b + '-missing')),
          () => fs.writeFileSync(entry,'// team-hub-mcp-target: ' + server(retired ? moved : a)),
          () => { fs.renameSync(entry,entry + '.saved'); fs.symlinkSync(entry + '.saved',entry); },
        ]) {
          damage();
          rpc(packet(undefined,'notifications/cancelled'));
          const retained = await status(id++);
          assert.equal(retained.runtime_generation,2);
          assert.equal(retained.thread_id,current.thread_id);
          assert.equal(retained.active_source_sha256,current.active_source_sha256);
          assert.equal(retained.update_state,'unverified');
          assert.ok(retained.retained);
          assert.deepEqual(await list(id++),toolsB);
          if (fs.lstatSync(entry,{throwIfNoEntry:false})?.isSymbolicLink()) {
            fs.unlinkSync(entry);
            fs.unlinkSync(entry + '.saved');
          }
          boot(b);
          assert.equal((await status(id++)).thread_id,current.thread_id);
        }
      }
      await f.claim(id++);
      await f.call(id++,'task_arbitrate',f.comment);
      assert.equal(f.db.prepare('SELECT count(*) n FROM task_comments').get().n,1);
      fs.renameSync(moved,a);
      boot(a);
      assert.equal((await status(id++)).runtime_generation,3);
      assert.deepEqual(await list(id++),original);
      assert.equal(f.changes.length,2);
    }));

  test(mode + ' ignores notifications on first failure, recovers, then moves to a new activation after A disappears', () =>
    lab(mode, async f => {
      // The program has a stdin reader but has never received a request.
      // Use a failed initial import rather than racing Node loading the entry.
      const { a,b,entry,boot,rpc,list,status } = f;
      fs.unlinkSync(path.join(a,'src/core/playbooks.js'));
      rpc(packet(undefined,'notifications/initialized'));
      rpc(f.request(undefined,'task_arbitrate',f.comment));
      assert.equal((await rpc(packet(0,'ping'))).error.code,-32001);
      fs.copyFileSync(path.join(b,'src/core/playbooks.js'),path.join(a,'src/core/playbooks.js'));
      boot(a);
      await f.init();
      assert.equal((await list(2)).length,11);
      assert.equal((await status(3)).runtime_generation,1);
      boot(b);
      fs.renameSync(a,a + '-removed');
      assert.equal((await status(4)).runtime_generation,2);
      fs.writeFileSync(entry,'// partial');
      rpc(packet(undefined,'notifications/cancelled'));
      assert.equal((await status(5)).runtime_generation,2);
      assert.deepEqual(f.received,[0,1,2,3,4,5]);
      assert.equal(f.db.prepare('SELECT count(*) n FROM task_comments').get().n,0);
    }));

  test(mode + ' rechecks dependency-only, same-path and backward mtime changes at activation', () =>
    lab(mode, async f => {
      const { a,b,boot,status,call } = f;
      await f.init();
      const initial = await status(2);
      const file = path.join(a,'src/core/playbooks.js');
      const mtime = fs.statSync(file).mtime;
      change(file,'交付复现命令','附复现命令');
      fs.utimesSync(file,mtime,mtime);
      assert.equal((await status(3)).thread_id,initial.thread_id);
      assert.equal(boot(a),true);
      const update = await call(4,'team_status',{include_events:false});
      assert.match(update.role_guide,/附复现命令/);
      assert.equal(update.mcp_runtime.runtime_generation,2);
      assert.notEqual(update.mcp_runtime.active_source_sha256,initial.active_source_sha256);
      fs.copyFileSync(path.join(b,'src/core/playbooks.js'),file);
      fs.utimesSync(file,1,1);
      boot(a);
      assert.equal((await status(5)).active_source_sha256,initial.active_source_sha256);
      assert.equal((await status(6)).runtime_generation,3);
      assert.equal(f.changes.length,0);
    }));

  test(mode + ' bounds startup, cleans a silent candidate and handles invalid imports without replay', () =>
    lab(mode, async f => {
      const { a,b,boot,status,root,rpc } = f;
      await f.init();
      const old = await status(2);
      const marker = path.join(root,'unready');
      fs.writeFileSync(server(b),`
        import fs from 'node:fs';
        setInterval(() => fs.appendFileSync(${JSON.stringify(marker)}, 'x'), 20);
        await new Promise(() => {});
      `);
      boot(b);
      const start = Date.now();
      const kept = await status(3);
      const duration = Date.now() - start;
      assert.ok(duration >= 1400 && duration < 4000);
      assert.equal(kept.thread_id,old.thread_id);
      assert.equal(kept.update_state,'retained');
      const size = fs.statSync(marker).size;
      assert.ok(size > 0);
      rpc(packet(undefined,'notifications/initialized'));
      assert.equal((await status(4)).thread_id,old.thread_id);
      assert.equal(fs.statSync(marker).size,size);
      fs.writeFileSync(server(b),'export default ;');
      boot(b);
      assert.equal((await status(5)).thread_id,old.thread_id);
      fs.copyFileSync(server(a),server(b));
      boot(b);
      assert.equal((await status(6)).runtime_generation,2);
      assert.equal(fs.statSync(marker).size,size);
      process.stdout.write(mode + ' probe cleanup ms=' + duration + '\n');
    }));

  test(mode + ' finishes in-flight work once, then handles the queued requests and a legal rollback', () =>
    lab(mode, async f => {
      change(server(f.b),'Inspect live project status','Read live project status');
      await roundTrip(f, ({written, after, restored}) => {
        assert.equal(written.update_state,'pending');
        assert.equal(after.update_state,'current');
        assert.equal(restored.update_state,'current');
      });
      assert.equal(f.changes.length,2);
    }));
}

test('private activation rejects altered packages, links, extra entry code and caller overrides', () =>
  lab('manifest', async f => {
    await f.init();
    const initial = await f.status(2);
    const trap = path.join(f.root,'unexpected');
    const malicious = "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(trap) + ", 'ran');";
    fs.writeFileSync(server(f.b),malicious);
    fs.writeFileSync(path.join(f.root, 'sample', 'server.js'),malicious);
    fs.appendFileSync(f.entry,'\n' + malicious);
    const held = await f.status(3);
    assert.ok(held.retained);
    assert.equal(held.thread_id,initial.thread_id);
    f.boot(f.a);
    const spoof = await f.call(4,'team_status',{ target:server(f.b), pluginRoot:f.b });
    assert.equal(spoof.mcp_runtime.thread_id,initial.thread_id);
    const real = server(f.a);
    fs.renameSync(real,real + '.saved');
    fs.symlinkSync(server(f.b),real);
    assert.throws(() => f.boot(f.a));
    assert.ok((await f.status(5)).retained);
    fs.unlinkSync(real);
    fs.renameSync(real + '.saved',real);
    fs.appendFileSync(real,'\n' + malicious);
    assert.ok((await f.status(6)).retained);
    assert.ok(!fs.existsSync(trap));
    const manifest = path.join(f.b,'orca-plugin.json');
    const text = fs.readFileSync(manifest,'utf8');
    fs.writeFileSync(manifest,text.replace('"id": "team-hub"', '"id": "other"'));
    assert.throws(() => f.boot(f.b));
    fs.unlinkSync(manifest);
    fs.symlinkSync(path.join(f.a,'orca-plugin.json'),manifest);
    assert.throws(() => f.boot(f.b));
    assert.ok(!fs.existsSync(trap));
  }));

test('a lost receipt gets one explicit error, no replay, and a usable next runtime', () =>
  lab('direct', async f => {
    await f.init();
    await f.claim(2);
    change(server(f.b), 'const output =', "if (toolName === 'task_arbitrate') process.exit(1); const output =");
    f.boot(f.b);
    const reply = await f.rpc(f.request(3,'task_arbitrate',{...f.comment,expected_version:undefined}));
    assert.equal(reply.error.code,-32002);
    assert.equal((await f.status(4)).runtime_generation,3);
    assert.equal(f.db.prepare('SELECT count(*) n FROM task_comments').get().n,1);
    assert.deepEqual(f.received,[1,2,3,4]);
  }));

test('restricted web clients retain their tool set and cannot claim after migration', () =>
  lab('manifest', async f => {
    await f.init();
    const tools = await f.list(2);
    assert.ok(!tools.some(t=>t.name === 'task_claim'));
    assert.equal(tools.length,5);
    f.boot(f.b);
    assert.deepEqual(await f.list(3),tools);
    const denied = await f.rpc(f.request(4,'task_claim',{}));
    assert.equal(JSON.parse(denied.result.content[0].text).error.code,'PERMISSION_DENIED');
  }, {web:true}));

test('repeated switches close retired workers and unchanged activations do not reload', () =>
  lab('direct', async f => {
    await f.init();
    const logs = [f.a,f.b].map(dir => path.join(dir,'ticks'));
    for (const [index,dir] of [f.a,f.b].entries()) {
      fs.appendFileSync(server(dir),`
        import fs from 'node:fs';
        const tick = () => fs.appendFileSync(${JSON.stringify(logs[index])},'x');
        tick();
        setInterval(tick,10);
      `);
    }
    for (let i=0; i<12; i++) {
      const dir = i%2 ? f.b : f.a;
      assert.ok(f.boot(dir));
      const result = await f.status(2*i+2);
      assert.equal(result.runtime_generation,i+2);
      assert.equal(f.boot(dir),false);
      assert.equal((await f.status(2*i+3)).thread_id,result.thread_id);
      if (i) {
        const retired = logs[(i+1)%2];
        const size = fs.statSync(retired).size;
        await new Promise(resolve => setTimeout(resolve,35));
        assert.equal(fs.statSync(retired).size,size);
      }
    }
    assert.equal(f.changes.length,0);
  }));

test('unverified local modules and superseded candidates cannot enter service', () =>
  lab('direct', async f => {
    await f.init();
    const old = await f.status(2);
    const marker = path.join(f.root,'escaped');
    const rogue = path.join(f.root,'other.mjs');
    fs.writeFileSync(rogue,"import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(marker) + ", 'ran');");
    fs.appendFileSync(server(f.b),"\nimport '../../../other.mjs';\n");
    f.boot(f.b);
    assert.equal((await f.status(3)).thread_id,old.thread_id);
    assert.ok(!fs.existsSync(marker));
    fs.copyFileSync(server(f.a),server(f.b));
    fs.appendFileSync(server(f.b),`
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(marker)}, 'loading');
      await new Promise(resolve => setTimeout(resolve, 250));
    `);
    f.boot(f.b);
    const during = f.status(4);
    for (let i=0; i<100 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve,10));
    assert.equal(fs.readFileSync(marker,'utf8'),'loading');
    f.boot(f.a);
    assert.equal((await during).thread_id,old.thread_id);
    assert.equal((await f.status(5)).runtime_generation,1);
  }));

test('the panel explains recovery for disconnected, changed, static and unsupported chats without controlling them', async () => {
  const { runInNewContext } = await import('node:vm');
  const { recovery, installationStatus } = await import('../src/mcp/recovery.js');
  const html = fs.readFileSync(new URL('../src/plugin/panel.html',import.meta.url),'utf8');
  const source = html.slice(html.indexOf('function renderMcpBanner()'),html.indexOf('function renderDeleteProjectConfirm()'));
  const box = { querySelector:() => null };
  const ui = { mcpStatus:{ recovery, stale_count:0, installation:null } };
  const render = runInNewContext(source + '\nrenderMcpBanner', {
    ui, document:{ getElementById:() => box }, esc:String,
  });
  render();
  assert.equal(box.hidden,false);
  assert.match(box.innerHTML,/暂无法核验/);
  assert.match(box.innerHTML,/\/mcp.*MCP servers.*failed.*changed.*Reconnect.*Codex.*全部/);
  assert.match(box.innerHTML,/静态连接.*正常.*旧版/);
  assert.match(box.innerHTML,/下一条消息重启.*不要自动发消息/);
  assert.match(box.innerHTML,/没有按钮.*保留原会话/);
  assert.match(box.innerHTML,/结果不明时不要重放/);
  assert.doesNotMatch(source,/plugin.request|restartMcpBtn|onclick/);
  await lab('direct', async f => {
    ui.mcpStatus.installation = installationStatus({TEAM_HUB_HOME:f.home});
    render();
    assert.ok(box.innerHTML.includes(activationFor(f.a).digest.slice(0,12)));
    assert.equal(f.received.length,0);
  });
});
