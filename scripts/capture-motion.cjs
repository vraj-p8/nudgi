// Dev tool: frame-stepped contact sheets of a 3D buddy in the app's own renderer, in a hidden window (no input, no timing noise).
// Usage: electron scripts/capture-motion.cjs <scenario.js> [out-dir] [--name=value ...]   (read as captureArgs.name)
// The scenario is an async function body with these in scope:
//   av                      the avatar (createAvatar), paused: time only moves through step()
//   make(opts)              replaces `av` (avatarId, height, x, prop, ...) and returns it once its model is ready
//   await step(ms)          advances the simulation
//   grab(label?, crop?)     adds the current frame to the sheet; crop = { x, y, w, h } as 0..1 fractions of the canvas
//   await grabStage(label?, rect?)   adds the whole stage (or a px rect { x, y, w, h }) including smoke layers
//   await film(promise, { every = 100, max = 8000, crop, stage, label })   grabs every N ms until the promise settles; stage = true or a rect
//   await sheet(name, { cols = 6, width = 320, bg = '#cfd6df' })    writes <out>/<name>.png and clears the grabs
//   await glb(url, { yaw, pitch, dist, look, width, height, fov, setup })   renders any GLB (file:/// URL) in the buddy's studio light
//                           and grabs it; look is in model space, yaw 90 = facing screen-right, setup(scene, THREE) may pose nodes first
//   log(...)                prints to stdout
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const [file, dir] = process.argv.slice(2).filter((a) => !a.startsWith('-') && !/capture-motion\.cjs$/.test(a));
if (!file) throw new Error('usage: electron scripts/capture-motion.cjs <scenario.js> [out-dir]');
const out = path.resolve(dir || path.join(__dirname, '../output/motion'));
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(app.getPath('temp'), `nudgi-capture-${process.pid}`));
app.commandLine.appendSwitch('disable-background-timer-throttling');

const args = Object.fromEntries(process.argv.filter((a) => /^--\w+=/.test(a)).map((a) => a.slice(2).split('=')));
const bootstrap = `(async () => {
  globalThis.captureArgs = ${JSON.stringify(args)};
  for (let i = 1; i < 500; i++) clearInterval(i); // the host page's own demo
  document.body.innerHTML = '<div id="cap" style="position:fixed;inset:0;overflow:hidden"></div>';
  const base = new URL('../shared/', location.href).href;
  const { createAvatar } = await import(base + 'avatar-engine.js');
  const host = document.getElementById('cap');
  let av = null, shots = [];
  const log = (...a) => console.log('@@LOG ' + a.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' '));
  const make = async (opts = {}) => {
    if (av) av.destroy();
    av = createAvatar(host, { avatarId: 'me3d', height: 440, x: 500, prop: 'bottle', ...opts });
    for (let i = 0; i < 400 && !av.ready; i++) await new Promise((r) => setTimeout(r, 25));
    if (!av.ready) throw new Error('model not ready');
    av.timeScale = 0;
    return av;
  };
  const step = (ms) => av.advance(ms);
  const grabCanvas = (src, label, crop) => {
    const c = document.createElement('canvas');
    const r = crop || { x: 0, y: 0, w: 1, h: 1 };
    c.width = Math.round(src.width * r.w); c.height = Math.round(src.height * r.h);
    c.getContext('2d').drawImage(src, src.width * r.x, src.height * r.y, c.width, c.height, 0, 0, c.width, c.height);
    shots.push({ c, label });
  };
  const grab = async (label = '', crop) => { await av.advance(0.0001); grabCanvas(av.el.querySelector('canvas'), label, crop); };
  // every canvas on the stage (smoke layers included) in paint order, as seen on screen
  const grabStage = async (label = '', r = { x: 0, y: 0, w: innerWidth, h: innerHeight }) => {
    await av.advance(0.0001);
    const c = document.createElement('canvas');
    c.width = r.w; c.height = r.h;
    const z = (n) => Number(getComputedStyle(n).zIndex) || 0;
    for (const n of [...host.querySelectorAll('canvas')].map((n, i) => ({ n, i })).sort((a, b) => z(a.n) - z(b.n) || a.i - b.i).map((v) => v.n)) {
      const b = n.getBoundingClientRect();
      if (n.width && b.width) c.getContext('2d').drawImage(n, b.left - r.x, b.top - r.y, b.width, b.height);
    }
    shots.push({ c, label });
  };
  const film = async (p, { every = 100, max = 8000, crop, stage, label = '' } = {}) => {
    let done = false, value; Promise.resolve(p).then((v) => { done = true; value = v; });
    for (let t = 0; t <= max && !done; t += every) { await (stage ? grabStage(label + t + 'ms', stage === true ? undefined : stage) : grab(label + t + 'ms', crop)); await step(every); }
    if (!done) console.log('film: still running after ' + max + 'ms');
    return value;
  };
  const sheet = async (name, { cols = 6, width = 320, bg = '#cfd6df' } = {}) => {
    if (!shots.length) return;
    const h = Math.max(...shots.map((s) => Math.round(s.c.height * width / s.c.width)));
    const c = document.createElement('canvas');
    cols = Math.min(cols, shots.length);
    c.width = cols * width; c.height = Math.ceil(shots.length / cols) * h;
    const g = c.getContext('2d');
    g.fillStyle = bg; g.fillRect(0, 0, c.width, c.height);
    g.font = '12px sans-serif'; g.imageSmoothingQuality = 'high';
    shots.forEach((s, i) => {
      const x = (i % cols) * width, y = Math.floor(i / cols) * h;
      g.drawImage(s.c, x, y, width, s.c.height * width / s.c.width);
      g.fillStyle = '#c2185b'; g.fillText(s.label, x + 5, y + 14);
    });
    shots = [];
    console.log('@@FILE ' + name + ' ' + c.toDataURL('image/png'));
  };
  const glb = async (url, { yaw = 90, pitch = 8, dist = 5, look = [0, 0.6, 0.3], width = 1100, height = 700, fov = 30, label = '', setup } = {}) => {
    const { loadThree, lightStudio } = await import(base + 'avatar-3d.js');
    const { T, GLTFLoader } = await loadThree();
    const renderer = new T.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
    renderer.setSize(width, height, false);
    const scene = new T.Scene();
    const env = lightStudio(renderer, scene);
    const loader = new GLTFLoader();
    loader.register((parser) => { parser.textureLoader = new T.TextureLoader(parser.options.manager); return { name: 'img' }; });
    const x = new XMLHttpRequest(); x.open('GET', url); x.responseType = 'arraybuffer';
    await new Promise((res, rej) => { x.onload = res; x.onerror = () => rej(new Error('cannot read ' + url)); x.send(); });
    const gltf = await new Promise((res, rej) => loader.parse(x.response, '', res, rej));
    const pivot = new T.Group();
    pivot.add(gltf.scene); pivot.rotation.y = yaw * Math.PI / 180;
    scene.add(pivot);
    if (setup) setup(gltf.scene, T);
    const cam = new T.PerspectiveCamera(fov, width / height, 0.05, 50);
    const at = new T.Vector3(...look).applyEuler(pivot.rotation);
    cam.position.set(at.x, at.y + dist * Math.sin(pitch * Math.PI / 180), at.z + dist * Math.cos(pitch * Math.PI / 180));
    cam.lookAt(at);
    renderer.render(scene, cam);
    grabCanvas(renderer.domElement, label);
    log('glb', url.split('/').pop(), 'triangles', renderer.info.render.triangles, 'calls', renderer.info.render.calls);
    env.dispose(); renderer.dispose(); renderer.forceContextLoss();
  };
  await (async () => {
__SOURCE__
  })();
})()`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1920, height: 900, webPreferences: { backgroundThrottling: false, offscreen: true } });
  let code = 0;
  win.webContents.on('console-message', (e) => {
    const m = e.message;
    if (m.startsWith('@@FILE ')) {
      const [, name, data] = m.split(' ');
      const p = path.join(out, `${name}.png`);
      fs.writeFileSync(p, Buffer.from(data.split(',')[1], 'base64'));
      console.log('wrote', p);
    } else if (m.startsWith('@@LOG ')) console.log(m.slice(6));
    else if (e.level === 'error' || /^film:/.test(m)) console.log(`[${e.level}]`, m.slice(0, 600));
  });
  try {
    await win.loadFile(path.join(__dirname, '../src/renderer/dev/avatar3d.html'));
    await win.webContents.executeJavaScript(bootstrap.replace('__SOURCE__', () => fs.readFileSync(path.resolve(file), 'utf8')));
  } catch (err) {
    console.log('FAILED', err && (err.stack || err.message || err));
    code = 1;
  }
  app.exit(code);
});
