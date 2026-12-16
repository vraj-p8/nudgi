// Smoke-test the actual packaged executable, using an isolated profile and a loopback-only debugger.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const asar = require('@electron/asar');
const { sanitizeConfig } = require('../src/main/store');
const root = path.resolve(__dirname, '..');
const executable = process.env.NUDGE_VERIFY_EXE || path.join(root, 'dist/win-unpacked/Nudgi.exe');
const out = path.join(root, process.env.NUDGE_VERIFY_EXE ? 'output/installed-release' : 'output/packaged-release');
const profile = path.join(out, `profile-${Date.now()}`);
fs.mkdirSync(profile, { recursive: true });
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(sanitizeConfig({ settings: {userName:'friend',hotkey:'',launchAtLogin:false,sound:false}, runtime:{onboarded:true} })));
const child = spawn(executable, ['--remote-debugging-port=0'], { windowsHide:true, env:{...process.env,NUDGE_USER_DATA:profile}, stdio:'ignore' });
const pause = ms => new Promise(r => setTimeout(r,ms));
let socket;
(async () => {
  try {
    const archive = path.join(path.dirname(executable), 'resources/app.asar');
    const members = asar.listPackage(archive).map(p => p.replace(/\\/g, '/').replace(/^\//, ''));
    const models = members.filter(p => /\.glb$/i.test(p));
    assert.deepEqual([...models].sort(), ['bike', 'helmet', 'kai'].map(n => `src/renderer/shared/avatars/models/${n}.glb`), 'Only original bundled models may ship');
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const sourceFiles = [];
    function inspectDir(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) inspectDir(file);
        else {
          const relative = path.relative(root, file).replace(/\\/g, '/');
          if (relative.includes('/avatars/models/') && !/\/(kai|bike)\.glb$/.test(relative)) continue;
          assert.equal(hash(asar.extractFile(archive, path.normalize(relative))), hash(fs.readFileSync(file)), `Packaged source differs: ${relative}`);
          sourceFiles.push(relative);
        }
      }
    }
    inspectDir(path.join(root, 'src'));
    const portFile = path.join(profile,'DevToolsActivePort');
    let port = 0; // the file shows up before Chromium has finished writing it
    for(let i=0;i<100&&!port;i++) { await pause(100); try { port = Number(fs.readFileSync(portFile,'utf8').split('\n')[0]); } catch {} }
    assert.ok(port, 'no debugger port');
    let target;
    for(let i=0;i<100;i++) {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = tabs.find(t=>t.url.includes('/settings/')); if(target) break; await pause(100);
    }
    assert.ok(target,'Packaged settings opens on normal launch');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
    let id=0;const pending=new Map();
    socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(m.error):p.resolve(m.result);}};
    const send=(method,params={})=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
    const run=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
    for(let i=0;i<100&&!await run('!!document.querySelector("#rem-cards .card")');i++)await pause(100);
    const state=await run('nudge.getState()');
    assert.equal(state.settings.avatarId,'nova');assert.equal(state.meta.avatarModelUrl,null);assert.equal(state.meta.isPackaged,true);
    assert.ok(await run('!document.querySelector("#sec-home").hidden && !!document.querySelector("#home-stage")'), 'Packaged Home opens');
    for(let i=0;i<100;i++) { if((await run('nudge.getState()')).runtime.focus?.available) break; await pause(100); }
    const focus = (await run('nudge.getState()')).runtime.focus;
    assert.equal(focus.available, true, 'Packaged native Windows focus probe loads');
    await run('document.querySelector("[data-section=buddy]").click()');await pause(500);
    assert.deepEqual(await run('[...document.querySelectorAll(".buddy-card")].map(c=>c.dataset.id)'),['nova']);
    await run('document.querySelector("#avatar-guide-toggle").click()');await pause(300);
    fs.writeFileSync(path.join(out,'settings.png'),Buffer.from((await send('Page.captureScreenshot')).data,'base64'));
    fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({result:'PASS',version:state.meta.version,defaultAvatar:state.settings.avatarId,personalModelIncluded:false,models,sourceMatches:sourceFiles.length,focus},null,2));
    console.log('PACKAGED APP PASS: Home opens, native focus probe loads, only Kai ships, runtime bytes match source');
  } finally {
    socket?.close();
    if(child.pid)spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
  }
})().catch(e=>{
  fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({result:'FAIL',error:String(e.stack || e)},null,2));
  console.error(e);process.exitCode=1;
});
