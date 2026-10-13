// Real Electron check for the entrance / stay / farewell choreography.
// All state and screenshots are isolated under ignored output/visit-motion.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { sanitizeConfig } = require('../src/main/store');

const avatarId = process.env.NUDGE_TEST_AVATAR || 'nova';
const out = path.resolve(__dirname, '../output', `visit-motion-${avatarId}`);
const dataDir = path.join(out, `user-data-${Date.now()}`);
fs.mkdirSync(dataDir, { recursive: true });
if (avatarId === 'me3d') {
  if (!process.env.NUDGE_TEST_MODEL) throw new Error('Set NUDGE_TEST_MODEL to your local GLB');
  fs.mkdirSync(path.join(dataDir, 'avatars'), { recursive: true });
  fs.copyFileSync(process.env.NUDGE_TEST_MODEL, path.join(dataDir, 'avatars/avatar.glb'));
}
const config = sanitizeConfig({ settings: {
  avatarId,
  userName: 'friend',
  launchAtLogin: false,
  hotkey: '',
  entrance: 'walk',
  side: 'right',
  size: 'm',
  sound: false,
  autoDismissSec: 0,
}, runtime: { onboarded: true } });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
process.env.NUDGE_USER_DATA = dataDir;
process.env.NUDGE_DEBUG = '1';
process.argv.push('--settings');

const errors = [];
const events = [];
const results = [];
ipcMain.on('overlay:respond', (_event, value) => events.push({ channel: 'respond', value, at: Date.now() }));
ipcMain.on('overlay:done', (_event, value) => events.push({ channel: 'done', value, at: Date.now() }));
app.on('browser-window-created', (_event, win) => win.webContents.on('console-message', (entry) => {
  if (entry.level === 'error') errors.push(entry.message);
}));
require('../src/main/main');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (win, code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);
async function until(fn, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await pause(80);
  }
  throw new Error(`Timed out: ${label}; ${errors.join('\n')}`);
}

app.whenReady().then(async () => {
  let mediaOverride = false;
  try {
    await until(() => BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().includes('/settings/')), 'settings window');
    const windows = BrowserWindow.getAllWindows();
    const settings = windows.find((win) => win.webContents.getURL().includes('/settings/'));
    const overlay = windows.find((win) => win.webContents.getURL().includes('/overlay/'));
    assert.ok(settings && overlay, 'settings and overlay windows are required');
    await until(() => run(settings, 'return !!window.nudge && !!document.querySelector(".nav-item")'), 'settings ready');
    await until(() => run(overlay, 'return !!document.querySelector("#stage")'), 'overlay ready');
    assert.equal((await run(settings, 'return (await nudge.getState()).settings.avatarId')), avatarId);

    const startTrace = async () => run(overlay, `
      const token = window.__visitTraceToken = (window.__visitTraceToken || 0) + 1;
      window.__visitTrace = [];
      window.__arrivalSeen = false;
      const inspect = (await import('./overlay.js')).inspectOverlay;
      const sample = () => {
        if (token !== window.__visitTraceToken) return;
        const f = inspect();
        const el = document.querySelector('.nb-avatar');
        if (el?.classList.contains('nb-arrival')) window.__arrivalSeen = true;
        if (f.phase) window.__visitTrace.push({ t: performance.now(), phase: f.phase, entrance: f.entrance,
          motion: f.motion, ready: f.ready, action: f.action, rigClock: f.rig?.clock ?? null,
          wrist: f.rig && { pose: f.rig.pose, propKind: f.rig.propKind,
            spoutToMouth: f.rig.spoutToMouth, wristLocalDeltaDeg: f.rig.wristLocalDeltaDeg,
            rotations: { LeftForeArm: f.rig.rotations?.LeftForeArm, LeftHand: f.rig.rotations?.LeftHand,
              RightForeArm: f.rig.rotations?.RightForeArm, RightHand: f.rig.rotations?.RightHand } },
          arrival: el?.classList.contains('nb-arrival') || false, x: f.x });
        if (window.__visitTrace.length < 4000) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      return true;
    `);
    const endTrace = async () => run(overlay, 'window.__visitTraceToken++; return window.__visitTrace');
    const shot = async (name) => {
      const rect = await run(overlay, `const els=[...document.querySelectorAll('.nb-avatar, .nbb-card')];
        const boxes=els.map(el=>el.getBoundingClientRect());
        const x=Math.max(0,Math.floor(Math.min(...boxes.map(r=>r.left))-28));
        const y=Math.max(0,Math.floor(Math.min(...boxes.map(r=>r.top))-24));
        return {x,y,width:Math.min(innerWidth-x,Math.ceil(Math.max(...boxes.map(r=>r.right))-x+28)),
          height:Math.min(innerHeight-y,Math.ceil(Math.max(...boxes.map(r=>r.bottom))-y+24))};`);
      fs.writeFileSync(path.join(out, `${name}.png`), (await overlay.webContents.capturePage(rect)).toPNG());
    };
    const setReduced = async (reduce) => {
      if (!mediaOverride) {
        overlay.webContents.debugger.attach('1.3');
        mediaOverride = true;
      }
      await overlay.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }],
      });
      assert.equal(await run(overlay, 'return matchMedia("(prefers-reduced-motion: reduce)").matches'), reduce);
    };
    const eventCount = (channel) => events.filter((entry) => entry.channel === channel).length;

    for (const scenario of [
      { name: 'natural', reduced: false, entrance: 'walk', expectedEntrance: 'walk', side: 'right', size: 'm', waitForThink: true },
      { name: 'reduced-drop', reduced: true, entrance: 'drop', expectedEntrance: 'walk', side: 'left', size: 's', waitForThink: false },
    ]) {
      await setReduced(scenario.reduced);
      await startTrace();
      const beforeRespond = eventCount('respond');
      const beforeDone = eventCount('done');
      const beganAt = Date.now();
      const launch = await run(settings, `
        await nudge.updateSettings(${JSON.stringify({ entrance: scenario.entrance, side: scenario.side, size: scenario.size, autoDismissSec: 0 })});
        const state = await nudge.getState();
        const reminder = state.reminders[0];
        return { accepted: await nudge.testReminder(reminder), labels: [reminder.yesLabel, reminder.laterLabel],
          entrance: state.settings.entrance };
      `);
      assert.ok(launch.accepted, `${scenario.name}: test reminder was not accepted`);
      assert.equal(launch.entrance, scenario.entrance, `${scenario.name}: settings update did not reach the preview source`);

      const arrivalShot = scenario.reduced ? Promise.resolve() : until(
        () => run(overlay, 'return !!document.querySelector(".nb-avatar.nb-arrival")'),
        `${scenario.name}: arrival cue`, 20000,
      ).then(() => shot('natural-arrival-pulse'));
      const presentShot = scenario.reduced ? Promise.resolve() : until(
        () => run(overlay, 'const f=(await import("./overlay.js")).inspectOverlay(); return f.phase==="arrive" && f.rig?.pose==="present" && f.action!=="wave"'),
        `${scenario.name}: presented pose`, 20000,
      ).then(() => shot('natural-present'));
      const waveShot = scenario.reduced ? Promise.resolve() : until(
        () => run(overlay, 'const f=(await import("./overlay.js")).inspectOverlay(); return f.motion==="greeting-wave" && f.action==="wave" && f.rig?.LeftHand?.[1]>f.rig?.LeftArm?.[1]'),
        `${scenario.name}: greeting wave`, 20000,
      ).then(() => shot('natural-wave'));
      await until(() => run(overlay, `const f=(await import('./overlay.js')).inspectOverlay();
        const b=document.querySelector('.nbb-btn[data-outcome="yes"]');
        return f.phase==='ask' && f.requestedEntrance===${JSON.stringify(scenario.entrance)} &&
          document.querySelector('.nbb-bubble')?.dataset.state==='asking' && b && !b.classList.contains('nbb-pending')`),
      `${scenario.name}: answer buttons ready`, 30000);
      const askReadyMs = Date.now() - beganAt;
      const arrived = await run(overlay, `const f=(await import('./overlay.js')).inspectOverlay();
        return { phase:f.phase, requestedEntrance:f.requestedEntrance, entrance:f.entrance, motion:f.motion,
          avatarId:f.avatarId, is3D:f.is3D, ready:f.ready, ring:window.__arrivalSeen,
          buttons:[...document.querySelectorAll('.nbb-btn')].map(b=>b.textContent.trim()) };`);
      assert.equal(arrived.phase, 'ask');
      assert.equal(arrived.requestedEntrance, scenario.entrance);
      assert.equal(arrived.entrance, scenario.expectedEntrance);
      assert.ok(arrived.buttons.length === 2 && arrived.buttons.every(Boolean), `${scenario.name}: configured answer labels missing`);
      assert.deepEqual(arrived.buttons, launch.labels, `${scenario.name}: answer labels changed from configured reminder words`);
      assert.ok(askReadyMs < 12000, `${scenario.name}: answer controls were delayed ${askReadyMs}ms`);
      if (avatarId === 'nova' || avatarId === 'me3d') {
        assert.equal(arrived.is3D, true, `${scenario.name}: expected a rendered 3D avatar`);
        assert.equal(arrived.ready, true, `${scenario.name}: 3D model was not ready when the question appeared`);
        assert.equal(arrived.avatarId, avatarId, `${scenario.name}: the requested avatar was not active`);
      }
      await Promise.all([arrivalShot, presentShot, waveShot]);
      const entryTrace = await run(overlay, 'return window.__visitTrace');
      const entryStart = entryTrace.find((sample) => sample.phase === 'enter');
      const askSample = entryTrace.find((sample) => sample.phase === 'ask');
      const entryDurationMs = entryStart && askSample ? Math.round(askSample.t - entryStart.t) : null;
      const entryMotions = [...new Set(entryTrace.filter((sample) => sample.phase === 'enter').map((sample) => sample.motion))];
      const readyFalse = entryTrace.find((sample) => sample.phase === 'enter' && sample.ready === false);
      const readyTrue = entryTrace.find((sample) => sample.phase === 'enter' && sample.ready === true);
      const modelReadyMs = readyFalse && readyTrue ? Math.round(readyTrue.t - readyFalse.t) : null;
      const segments = [];
      for (const sample of entryTrace) {
        const signature = `${sample.phase}:${sample.motion}:ready=${sample.ready}`;
        const last = segments.at(-1);
        if (last?.signature === signature) last.end = sample.t;
        else segments.push({ signature, start: sample.t, end: sample.t });
      }
      const segmentSummary = segments.map(({ signature, start, end }) => ({ signature, durationMs: Math.round(end - start) }));
      const waveFrames = entryTrace.filter((sample) => sample.motion === 'greeting-wave' && sample.wrist?.rotations);
      const wristContinuity = {};
      for (const joint of ['LeftForeArm', 'LeftHand', 'RightForeArm', 'RightHand']) {
        let maxStep16ms = 0;
        let maxObservedStepDeg = 0;
        let peak = null;
        for (let i = 1; i < waveFrames.length; i++) {
          const before = waveFrames[i - 1], after = waveFrames[i];
          const renderDt = after.t - before.t;
          const dt = (after.rigClock - before.rigClock) * 1000;
          const qa = before.wrist.rotations[joint], qb = after.wrist.rotations[joint];
          if (!(dt > 0 && dt <= 100) || !qa || !qb) continue;
          const dot = Math.min(1, Math.abs(qa.reduce((sum, v, j) => sum + v * qb[j], 0)));
          const step = 2 * Math.acos(dot) * 180 / Math.PI;
          if (step > maxObservedStepDeg) {
            maxObservedStepDeg = step;
            peak = { rigDtMs: +dt.toFixed(2), renderDtMs: +renderDt.toFixed(2), stepDeg: +step.toFixed(2), beforeMs: +before.t.toFixed(2),
              afterMs: +after.t.toFixed(2),
              poseBefore: before.wrist.pose, poseAfter: after.wrist.pose };
          }
          maxStep16ms = Math.max(maxStep16ms, step * 16 / dt);
        }
        wristContinuity[joint] = { maxStep16ms: +maxStep16ms.toFixed(2), maxObservedStepDeg: +maxObservedStepDeg.toFixed(2), peak };
      }
      const leftWristDeltaDeg = waveFrames.map((sample) => sample.wrist.wristLocalDeltaDeg?.L).filter(Number.isFinite);
      const rightWristDeltaDeg = waveFrames.map((sample) => sample.wrist.wristLocalDeltaDeg?.R).filter(Number.isFinite);
      const wristSummary = { samples: waveFrames.length, continuity: wristContinuity,
        leftWristDeltaRangeDeg: leftWristDeltaDeg.length ? [Math.min(...leftWristDeltaDeg), Math.max(...leftWristDeltaDeg)] : [],
        rightWristDeltaRangeDeg: rightWristDeltaDeg.length ? [Math.min(...rightWristDeltaDeg), Math.max(...rightWristDeltaDeg)] : [],
        propKind: waveFrames.find((sample) => sample.wrist.propKind)?.wrist.propKind || null,
        minSpoutToMouth: Math.min(...waveFrames.map((sample) => sample.wrist.spoutToMouth).filter(Number.isFinite)) };
      console.log(`${scenario.name.toUpperCase()} WRIST DIAGNOSTIC`, JSON.stringify(wristSummary));
      const buttonReadyAt = await run(overlay, 'return performance.now()');
      const askToButtonsMs = Math.round(buttonReadyAt - (askSample?.t ?? buttonReadyAt));
      assert.ok(entryDurationMs != null && entryDurationMs > 0, `${scenario.name}: entry timing was not sampled`);
      assert.ok(entryMotions.includes('walk-in'), `${scenario.name}: walk-in phase was not observed`);
      if (scenario.reduced) {
        assert.ok(!entryMotions.some((motion) => ['canopy-descent', 'landing', 'umbrella-throw'].includes(motion)),
          'reduced motion kept the requested drop flight/throw');
      } else {
        assert.ok(entryMotions.includes('edge-reveal'), 'natural walk missed its edge reveal');
      }
      if (scenario.reduced) {
        assert.equal(arrived.ring, false, 'reduced motion still showed the arrival pulse');
        assert.notEqual(arrived.motion, 'greeting-wave', 'reduced motion still started the greeting wave');
        await shot('reduced-arrival');
      } else {
        assert.equal(arrived.ring, true, 'arrival pulse was not observed');
        await shot('natural-ask');
      }

      if (scenario.waitForThink) {
        await until(() => run(overlay, 'return (await import("./overlay.js")).inspectOverlay().motion === "quiet-think"'),
          'single quiet waiting posture', 15000);
        await shot('natural-wait');
        const trace = await run(overlay, 'return window.__visitTrace');
        assert.equal(trace.filter((sample) => sample.motion === 'quiet-think').length > 0, true);
      }

      await run(overlay, 'document.querySelector(".nbb-btn[data-outcome=\\"yes\\"]").click()');
      await until(() => eventCount('respond') === beforeRespond + 1, `${scenario.name}: single response`);
      assert.equal(events.filter((entry) => entry.channel === 'respond').at(-1).value.outcome, 'yes');
      if (!scenario.reduced) {
        await until(() => run(overlay, 'return (await import("./overlay.js")).inspectOverlay().motion === "farewell-turn"'),
          `${scenario.name}: farewell turn`, 15000);
        await shot('natural-farewell-turn');
      }
      await until(() => run(overlay, 'return (await import("./overlay.js")).inspectOverlay().motion === "farewell-walk"'),
        `${scenario.name}: farewell walk`, 15000);
      const phase = await run(overlay, 'return (await import("./overlay.js")).inspectOverlay().motion');
      assert.equal(phase, 'farewell-walk');
      await until(() => eventCount('done') === beforeDone + 1, `${scenario.name}: single run completion`, 15000);
      assert.equal(eventCount('respond'), beforeRespond + 1, `${scenario.name}: duplicate response`);
      assert.equal(eventCount('done'), beforeDone + 1, `${scenario.name}: duplicate runDone`);
      const trace = await endTrace();
      const turnSample = trace.find((sample) => sample.motion === 'farewell-turn');
      const walkSample = turnSample && trace.find((sample) => sample.t > turnSample.t && sample.motion === 'farewell-walk');
      const farewellTurnMs = walkSample ? Math.round(walkSample.t - turnSample.t) : null;
      if (!scenario.reduced) assert.ok(farewellTurnMs >= 250 && farewellTurnMs < 1200,
        `${scenario.name}: farewell turn timing was ${farewellTurnMs}ms`);
      results.push({ ...scenario, askReadyMs, entryDurationMs, entranceObserved: arrived.entrance,
        requestedEntranceObserved: arrived.requestedEntrance, entryMotions, arrivalPulseSeen: arrived.ring,
        configuredButtons: arrived.buttons, responseCount: eventCount('respond') - beforeRespond,
        doneCount: eventCount('done') - beforeDone, farewellWalkObserved: phase === 'farewell-walk',
        farewellTurnMs, askToButtonsMs, modelReadyMs, entryTimeline: segmentSummary, wristDuringWave: wristSummary, traceSamples: trace.length });
      console.log(`${scenario.name.toUpperCase()} VISIT MOTION PASS`, JSON.stringify(results.at(-1)));
    }

    assert.equal(errors.length, 0, errors.join('\n'));
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({ avatarId, results, events, errors, result: 'PASS' }, null, 2));
    console.log('VISIT MOTION VERIFICATION PASS (isolated Electron profile; buttons activated through DOM, OS pointer untouched)');
    app.quit();
  } catch (error) {
    console.error(error, errors);
    app.exit(1);
  } finally {
    if (mediaOverride) overlayDebuggerCleanup();
  }
});

function overlayDebuggerCleanup() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
  }
}
