// The whole bike visit, frame-stepped, with the numbers that matter: contact, joint speed, floor, a parked bike that stays put.
// electron scripts/capture-motion.cjs scripts/scenarios/ride.js output/ride [--avatar=nova] [--dir=1] [--height=440] [--mood=sad] [--wheelie=1] [--name=Vraj]
const opt = { avatar: 'me3d', dir: -1, height: 440, ...globalThis.captureArgs };
const dir = Number(opt.dir) > 0 ? 1 : -1;
const height = Number(opt.height);
const tag = `${opt.avatar}-${dir > 0 ? 'right' : 'left'}-${height}`;
// the stage around the bike, smoke included
const view = (w = 3.1) => ({ x: Math.round(av.x + av.width / 2 - (height * w) / 2), y: Math.round(innerHeight - height * 1.32), w: Math.round(height * w), h: Math.round(height * 1.32) });
const JOINTS = ['Hips', 'Head', 'LeftArm', 'LeftForeArm', 'LeftHand', 'RightArm', 'RightForeArm', 'RightHand', 'LeftUpLeg', 'LeftLeg', 'RightUpLeg', 'RightLeg'];
const stats = { contactMm: 0, jointDegPerSec: 0, toeMin: 9, bikeShiftPx: 0 };
const snaps = [];
const bad = [];
const took = [];
let phase = '';
let t0 = 0;
let last = null;
let parked = null;
const watch = (f) => {
  if (!f || !f.bike) { last = null; return; }
  for (const [k, e] of Object.entries(f.bike.errorMm)) {
    if (e > stats.contactMm) stats.contactMm = e;
    if (e > 5) bad.push(`${k} ${phase}+${Math.round((f.clock - t0) * 1000)} ${e}mm`);
  }
  const toe = Math.min(f.LeftToeBase[1], f.RightToeBase[1]);
  if (toe < stats.toeMin) { stats.toeMin = toe; stats.toeAt = `${phase}+${Math.round((f.clock - t0) * 1000)}`; }
  if (last && f.clock > last.clock) {
    const dt = f.clock - last.clock;
    for (const n of JOINTS) {
      const a = f.rotations[n];
      const b = last.rotations[n];
      const w = (2 * Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]))) * 180) / Math.PI / Math.max(dt, 1 / 60);
      stats.jointDegPerSec = Math.max(stats.jointDegPerSec, Math.round(w));
      if (w > 800) snaps.push(`${n} ${phase}+${Math.round((f.clock - t0) * 1000)} ${Math.round(w)}`);
    }
  }
  if (f.bike.mode === 'parked') {
    parked ??= f.bike.screen;
    stats.bikeShiftPx = Math.max(stats.bikeShiftPx, Math.hypot(f.bike.screen[0] - parked[0], f.bike.screen[1] - parked[1]));
  }
  last = f;
};
const filmed = async (p, every, label) => {
  phase = label;
  t0 = av.inspect().clock;
  let done = false;
  let ok;
  p.then((v) => { done = true; ok = v; });
  for (let t = 0; t < 12000 && !done; t += every) { await grabStage(`${label} ${t}`, view()); await av.advance(every, 1000 / 60, watch); }
  took.push(`${label} ${((av.inspect().clock - t0) * 1000).toFixed(0)}`);
  return ok;
};
await make({ avatarId: opt.avatar, height, x: dir > 0 ? -300 : innerWidth });
const events = [];
av.on('bike', (e) => { if (e.type !== 'rpm') events.push(e.type); });
log(tag, 'mount', await av.mountBike({ dir, name: opt.name || 'Nudgi' }), 'reach', av.bikeReach);
log('ride in', await filmed(av.rideTo(innerWidth / 2 - av.width / 2 + dir * 150, { from: 'cruise', to: 'stop' }), 150, 'in'));
await sheet(`${tag}-1-ride-in`, { cols: 5, width: 390 });
log('park', await filmed(av.play('park'), 150, 'park'), av.bike);
await sheet(`${tag}-2-park`, { cols: 6, width: 325 });
av.pose('present', { duration: 1 });

await filmed(av.play('wave'), 400, 'wave');
await filmed(av.play('drink'), 700, 'drink');
await filmed(av.play('cheer'), 500, 'cheer');
await sheet(`${tag}-3-ask`, { cols: 6, width: 320 });
av.setMood(opt.mood || 'neutral');
log('remount', await filmed(av.play('remount'), 150, 'on'), av.bike);
log('ride off', await filmed(av.rideTo(dir > 0 ? innerWidth + 200 : -600, { from: 'stop', to: 'cruise', ms: 3200, wheelie: !!opt.wheelie }), 150, 'off'));
await sheet(`${tag}-4-leave`, { cols: 6, width: 325 });
log('events', events.join(' '));
log('ms', took.join(' '));
log('stats', { ...stats, bikeShiftPx: +stats.bikeShiftPx.toFixed(2) });
if (bad.length) log('contact > 5 mm:', bad.length, bad.slice(0, 12).join(' | '));
if (snaps.length) log('joints > 800 deg/s:', snaps.length, snaps.slice(0, 40).join(' | '));
av.stop();
log('after stop', av.bike, av.inspect().bike ?? null);
