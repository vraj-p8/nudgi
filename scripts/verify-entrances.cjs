// Entrance checks in a hidden, muted window: the real overlay page with the mock bridge, sampled on every frame.
// The ride on both sides, at every size and on a narrow screen, plus every reason to walk instead (reduced motion, no bike
// model, lost GPU).
// Answers are DOM clicks; nothing shows on the desktop and the pointer is never touched.
// Run: electron scripts/verify-entrances.cjs        NUDGE_TEST_AVATAR=me3d checks an imported avatar (needs models/me.glb)
//      NUDGE_TEST_ONLY=ride-left                    runs the scenarios whose name starts like that
process.env.PORT ||= '5191';
require('./dev-server.js');
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const avatarId = process.env.NUDGE_TEST_AVATAR || 'nova';
const only = process.env.NUDGE_TEST_ONLY || '';
const out = path.resolve(__dirname, '../output/entrances', avatarId);
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(app.getPath('temp'), `nudgi-entrances-${process.pid}`));

const SCENARIOS = [
  { name: 'ride-right-m-yes', side: 'right', size: 'm', answer: 'yes' },
  { name: 'ride-left-l-later', side: 'left', size: 'l', answer: 'later' },
  { name: 'ride-right-s-dismiss', side: 'right', size: 's', answer: 'dismiss' },
  { name: 'ride-left-narrow-goal', side: 'left', size: 'm', answer: 'yes', width: 1180, goal: true },
  { name: 'walk-reduced-right', side: 'right', size: 'm', answer: 'yes', walk: 'reduced' },
  { name: 'walk-reduced-left', side: 'left', size: 'l', answer: 'later', walk: 'reduced' },
  { name: 'walk-no-model', side: 'right', size: 'm', answer: 'later', walk: 'blocked' },
  { name: 'walk-lost-gpu', side: 'left', size: 'm', answer: 'yes', walk: 'gpu' },
].filter((s) => s.name.startsWith(only));

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
let blocked = false;

// The fastest joint between two rig samples, in degrees per second.
function jointRate(prev, f) {
  const dt = f.clock - prev.clock;
  let worst = { rate: 0 };
  if (dt < 0.004) return worst;
  for (const key of Object.keys(f.rotations)) {
    const dot = Math.abs(f.rotations[key].reduce((s, v, j) => s + v * prev.rotations[key][j], 0));
    const rate = Math.round((2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI / dt);
    if (rate > worst.rate) worst = { rate, joint: key };
  }
  return worst;
}

app.whenReady().then(async () => {
  const results = [];
  let win;
  try {
    win = new BrowserWindow({ show: false, width: 1920, height: 1032, frame: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
    win.webContents.setAudioMuted(true);
    win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['*://*/*bike.glb*'] }, (_d, cb) => cb({ cancel: blocked }));
    const run = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);
    const inspect = () => run("return (await import('./overlay.js')).inspectOverlay()");
    const until = async (fn, label, timeout = 40000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await fn()) return;
        await pause(40);
      }
      throw new Error(`Timed out: ${label}; ${JSON.stringify({ ...(await inspect()), rig: undefined })} ${errors.join('\n')}`);
    };
    const shot = async (name) => fs.writeFileSync(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG());

    const check = async (sc) => {
      const errorsBefore = errors.length;
      blocked = sc.walk === 'blocked';
      const rides = !sc.walk;
      const width = sc.width || 1920;
      win.setSize(width, 1032);
      const dir = sc.side === 'left' ? 1 : -1; // in from the chosen side, out through the opposite one
      const query = new URLSearchParams({ avatar: avatarId, side: sc.side, size: sc.size });
      await win.loadURL(`http://localhost:${process.env.PORT}/renderer/overlay/overlay.html?${query}`);
      if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: sc.walk === 'reduced' ? 'reduce' : 'no-preference' }] });
      await run(`window.frames_ = [];
        const { inspectOverlay } = await import('./overlay.js');
        const sample = () => {
          const f = inspectOverlay();
          const el = document.querySelector('.nb-avatar');
          if (f.phase) {
            const r = el.getBoundingClientRect();
            f.visible = el.style.visibility !== 'hidden' && r.right > 0 && r.left < innerWidth;
            window.frames_.push(f);
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        window.__nudgeMock.run({ templateKey: 'water', ...(${!!sc.goal} && { vars: { name: 'friend', snooze: 10, goal: 8, count: 7 } }) });`);
      if (rides || sc.walk === 'gpu') {
        await until(async () => { const f = await inspect(); return f.motion === 'ride-in' && f.bike && f.x > 60 && f.x < width - 280; }, `${sc.name} riding`);
        await shot(`${sc.name}-1-riding`);
        if (sc.walk === 'gpu') await run("document.querySelector('.nb-avatar canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()");
      }
      if (rides) {
        await until(async () => (await inspect()).motion === 'park', `${sc.name} stopped`);
        await shot(`${sc.name}-2-stopped`);
      }
      await until(() => run('return document.querySelector(".nbb-bubble")?.dataset.state === "asking"'), `${sc.name} asking`);
      await pause(1500);
      await shot(`${sc.name}-3-asking`);
      const card = await run(`const r = document.querySelector('.nbb-card').getBoundingClientRect();
        const w = document.querySelector('.nb-avatar').offsetWidth;
        return { fits: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, inset: (${dir} > 0 ? r.left + r.width / 2 : innerWidth - r.left - r.width / 2) - Math.max(220, w * 1.2) };`);
      assert.ok(card.fits, `${sc.name}: bubble leaves the screen`);
      assert.ok(Math.abs(card.inset) < 40, `${sc.name}: the buddy asks ${Math.round(card.inset)} px away from its usual spot`);
      await run(`document.querySelector('[data-outcome=${sc.answer}]').click()`);
      if (rides) {
        await until(async () => (await inspect()).motion === 'ride-off', `${sc.name} riding off`);
        await pause(1500);
        await shot(`${sc.name}-4-leaving`);
      }
      await until(() => run("return window.__nudgeMock.log.some((e) => e.name === 'runDone')"), `${sc.name} exit`);
      await pause(200);

      const log = await run("return window.__nudgeMock.log.filter((e) => e.name === 'respond' || e.name === 'runDone').map((e) => [e.name, e.args[1]])");
      assert.equal(log.map((e) => e[0]).join(), 'respond,runDone', `${sc.name}: one answer, one completion`);
      assert.equal(log[0][1], sc.answer);
      const frames = await run('return window.frames_');
      fs.writeFileSync(path.join(out, `${sc.name}-frames.json`), JSON.stringify(frames));
      const ask = frames.find((f) => f.phase === 'ask');
      assert.equal(ask.entrance, rides ? 'ride' : 'walk', `${sc.name}: another entrance was played`);
      assert.equal((await inspect()).bike ?? null, null, `${sc.name}: the bike outlives the visit`);

      const summary = { ...sc, frames: frames.length };
      let worst = { rate: 0 };
      let minToe = Infinity;
      for (let i = 1; i < frames.length; i++) {
        const [a, b] = [frames[i - 1], frames[i]];
        if (!a.visible || !b.visible || !a.rig || !b.rig || !(rides ? ['enter', 'arrive', 'exit'] : ['enter', 'arrive']).includes(b.phase)) continue;
        const r = jointRate(a.rig, b.rig);
        if (r.rate > worst.rate) worst = { ...r, motion: b.motion, clock: b.rig.clock };
        minToe = Math.min(minToe, b.rig.LeftToeBase[1], b.rig.RightToeBase[1]);
      }
      if (minToe < Infinity) Object.assign(summary, { worst, minToe });
      if (rides) {
        const part = (m) => frames.filter((f) => f.motion === m && f.rig?.bike);
        for (const m of ['ride-in', 'ride-off']) {
          const moving = part(m).filter((f) => f.visible);
          assert.ok(moving.length > 20, `${sc.name}: ${m} not sampled`);
          for (let i = 1; i < moving.length; i++) assert.ok(dir * (moving[i].x - moving[i - 1].x) >= -0.01, `${sc.name}: the bike rolls backwards`);
        }
        const parked = frames.filter((f) => f.bike === 'parked' && ['arrive', 'ask', 'react'].includes(f.phase));
        assert.ok(parked.length > 50, `${sc.name}: never parked`);
        assert.ok(new Set(parked.map((f) => f.x.toFixed(2))).size === 1, `${sc.name}: the parked bike slides`);
        const contacts = part('ride-in').filter((f) => f.visible).map((f) => f.rig.bike.errorMm);
        assert.ok(contacts.every((e) => e.handL !== null && e.handR !== null), `${sc.name}: a hand lets go while riding in`);
        summary.maxGripErrorMm = Math.max(...contacts.map((e) => Math.max(e.handL, e.handR)));
        assert.ok(summary.maxGripErrorMm < 30, `${sc.name}: hands leave the grips by ${summary.maxGripErrorMm} mm`);
        // The goodbye comes from the saddle, before pulling off; on the move both hands stay on the bars.
        const off = part('ride-off').filter((f) => f.visible);
        for (const h of ['handL', 'handR']) assert.ok(off.every((f) => f.rig.bike.errorMm[h] !== null && f.rig.bike.errorMm[h] < 30), `${sc.name}: ${h} leaves its grip while riding away`);
        const mounted = part('remount').at(-1).rig.clock; // the last seconds only: before that the hands are up with the helmet
        const bye = part('remount').filter((f) => f.rig.clock > mounted - 3.3 && f.rig.LeftHand[1] > f.rig.LeftArm[1]);
        summary.byeSeconds = bye.length ? +(bye.at(-1).rig.clock - bye[0].rig.clock).toFixed(2) : 0;
        assert.ok(summary.byeSeconds >= 1.2, `${sc.name}: the goodbye wave lasts ${summary.byeSeconds} s`);
        const [first, last] = [part('ride-in')[0], part('ride-off').at(-1)];
        assert.ok(dir > 0 ? first.x < -60 && last.x > width - 20 : first.x > width - 20 && last.x < -60, `${sc.name}: must cross the desktop from ${sc.side} (${first.x} to ${last.x})`);
        summary.seconds = Object.fromEntries(['ride-in', 'park', 'remount', 'ride-off'].map((m) => [m, +(part(m).at(-1).rig.clock - part(m)[0].rig.clock).toFixed(2)]));
        assert.equal(frames.findLast((f) => f.phase === 'ask').rig.propKind, 'bottle', `${sc.name}: reminder prop missing`);
      }
      // The reduced-motion walk is deliberately brief, so its legs turn faster.
      assert.ok(worst.rate < (sc.walk === 'reduced' ? 1600 : 800), `${sc.name}: joint snaps ${JSON.stringify(worst)}`);
      assert.ok(minToe > -0.01, `${sc.name}: foot penetrates floor ${minToe}`);
      // A lost GPU and a blocked model are reported on purpose; anything else is a defect.
      if (sc.walk) errors.length = errorsBefore;
      results.push(summary);
      console.log(`${sc.name.toUpperCase()} PASS`, JSON.stringify(summary));
    };
    const failed = [];
    for (const sc of SCENARIOS) {
      await check(sc).catch((error) => {
        failed.push(sc.name);
        console.log(`${sc.name.toUpperCase()} FAIL`, error.message);
      });
    }
    assert.deepEqual(failed, []);
    assert.equal(errors.length, 0, errors.join('\n'));
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({ avatarId, result: 'PASS', results }, null, 2));
    console.log('ENTRANCES VERIFICATION PASS');
    app.exit(0);
  } catch (error) {
    console.error(error, errors);
    app.exit(1);
  }
});
