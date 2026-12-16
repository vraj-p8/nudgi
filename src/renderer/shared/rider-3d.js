// Parts for the bike entrance that do not depend on the avatar's pose: the ride's speed curve, the V-twin shake, the bike
// rig cloned from bike.glb, a chrome-friendly reflection map, and rider clothes grown from any avatar's own skinned mesh.
// avatar-3d.js owns the choreography and passes in THREE (loaded lazily there).

export const BIKE_URL = new URL('./avatars/models/bike.glb', import.meta.url).href;
export const HELMET_URL = new URL('./avatars/models/helmet.glb', import.meta.url).href;

// Speed change 0 -> 1 over w = 0..1 with constant pull in the middle and short ramps r / f at the ends: { v, s = distance }.
function surge(w, r, f) {
  const h = 1 / (1 - r / 2 - f / 2);
  if (w < r) return { v: (h * w * w) / (2 * r), s: (h * w ** 3) / (6 * r) };
  const mid = (x) => h * ((x * x) / 2 - (r * x) / 2 + (r * r) / 6);
  if (w <= 1 - f) return { v: h * (w - r / 2), s: mid(w) };
  const q = 1 - w;
  return { v: 1 - (h * q * q) / (2 * f), s: mid(1 - f) + f - (h * f * f) / 6 - q + (h * q ** 3) / (6 * f) };
}

// Distance and speed (both normalized: distance ends at 1, speed is d'(u)) along a ride that may pull away from standstill
// during the first `a` of its time and brake to standstill during the last `b`. Brakes bite fast and let go late.
const PULL = [0.16, 0.4];
const BRAKE = [0.2, 0.12];
export function rideShape(u, a, b) {
  const sa = a && surge(1, ...PULL).s * a;
  const sb = b && (1 - surge(1, ...BRAKE).s) * b;
  const total = sa + (1 - a - b) + sb;
  let d;
  let v;
  if (u < a) {
    const g = surge(u / a, ...PULL);
    v = g.v;
    d = g.s * a;
  } else if (u <= 1 - b) {
    v = 1;
    d = sa + u - a;
  } else {
    const w = (u - (1 - b)) / b;
    const g = surge(w, ...BRAKE);
    v = 1 - g.v;
    d = total - sb + b * (w - g.s);
  }
  return { d: d / total, v: v / total };
}

// A 45 degree V-twin fires at 0 and 315 degrees of a 720 degree cycle; each shot rocks the bike, which rings down quickly.
export function twinShake(phase) {
  let y = 0;
  for (const at of [0, 0.4375]) {
    const t = (((phase - at) % 1) + 1) % 1;
    y += Math.exp(-t * 5.5) * Math.sin(t * Math.PI * 2 * 2.4);
  }
  return y;
}

/** Validates bike.glb and collects its named nodes' data once. */
export function readBike(gltf) {
  const bike = gltf.scene.getObjectByName('bike');
  const need = ['body', 'wheel_rear', 'steer', 'wheel_front', 'kickstand', 'seat', 'grip_l', 'grip_r', 'board_l', 'board_r', 'helmet_rest'];
  const missing = bike ? need.filter((n) => !bike.getObjectByName(n)) : ['bike'];
  if (missing.length) throw new Error(`bike.glb: missing ${missing.join(', ')}`);
  const x = bike.userData || {};
  const kick = bike.getObjectByName('kickstand');
  const deployDeg = Number(kick.userData?.deployDeg) || 75;
  // the stand's tip, folded and deployed, so the boot can find it (bike frame)
  gltf.scene.updateMatrixWorld(true);
  const tip = kick.position.clone().set(0, 0, 0);
  kick.traverse((m) => {
    if (!m.isMesh) return;
    const at = m.geometry.attributes.position;
    const v = tip.clone();
    for (let i = 0; i < at.count; i += 3) {
      v.fromBufferAttribute(at, i).applyMatrix4(m.matrixWorld);
      kick.worldToLocal(v);
      if (v.lengthSq() > tip.lengthSq()) tip.copy(v);
    }
  });
  const axis = tip.clone().set(1, 0, 0);
  const tipAt = (deg) => tip.clone().applyAxisAngle(axis, (deg * Math.PI) / 180).applyQuaternion(kick.quaternion).add(kick.position);
  return {
    kick: [tipAt(0), tipAt(deployDeg)],
    bike,
    helmet: null, // readHelmet
    wheelR: Array.isArray(x.wheelR) ? x.wheelR : [0.33, 0.325],
    noseZ: Number(x.noseZ) || 1.5,
    tailZ: Number(x.tailZ) || -0.95,
    leanDeg: Number(x.leanDeg) || 9,
    deployDeg,
  };
}

/** helmet.glb: what it stands on, where hands hold it, how the visor opens, and the room inside. */
export function readHelmet(T, gltf) {
  const node = gltf.scene.getObjectByName('helmet');
  const visor = node?.getObjectByName('visor');
  if (!visor) throw new Error('helmet.glb: missing helmet or visor');
  node.position.set(0, 0, 0);
  node.updateMatrixWorld(true);
  const box = new T.Box3();
  for (const c of node.children) if (c !== visor) box.expandByObject(c);
  if (node.isMesh) box.union(node.geometry.boundingBox || node.geometry.computeBoundingBox() || node.geometry.boundingBox);
  const x = node.userData || {};
  const baseY = Number(x.baseY) || box.min.y;
  const grip = (v, sg) => new T.Vector3().fromArray(Array.isArray(v) ? v : [sg * box.max.x * 0.86, baseY + 0.035, 0.02]);
  // where a fingertip pushes the visor: its lower edge, halfway out to the left (visor frame)
  const pts = [];
  visor.traverse((m) => {
    if (!m.isMesh) return;
    const at = m.geometry.attributes.position;
    const local = visor.matrixWorld.clone().invert().multiply(m.matrixWorld);
    for (let i = 0; i < at.count; i++) pts.push(new T.Vector3().fromBufferAttribute(at, i).applyMatrix4(local));
  });
  const wide = Math.max(...pts.map((p) => p.x));
  const tab = pts.filter((p) => p.z > 0 && Math.abs(p.x - wide * 0.55) < wide * 0.15).reduce((a, p) => (!a || p.y < a.y ? p : a), null);
  return { node, baseY, box, grip: { L: grip(x.gripL, 1), R: grip(x.gripR, -1) }, openDeg: Number(x.openDeg) || -60, tab: tab || new T.Vector3(wide * 0.55, -0.06, 0.12) };
}

/**
 * How the helmet really stands on the tank, turned by `turn` (rad) about the surface normal: lowered until its rim touches,
 * then tipped onto its other points of support. Returns its pose in the helmet_rest frame.
 */
export function settleHelmet(T, tpl, scale, turn) {
  const { node, baseY } = tpl.helmet;
  tpl.bike.updateMatrixWorld(true);
  const rest = tpl.bike.getObjectByName('helmet_rest');
  const toRest = rest.matrixWorld.clone().invert();
  // the tank top as a height field around the resting point
  const N = 96;
  const R = 0.2;
  const cell = (2 * R) / N;
  const field = new Float32Array(N * N).fill(-1);
  const p = [0, 1, 2].map(() => new T.Vector3());
  tpl.bike.getObjectByName('body').traverse((m) => {
    if (!m.isMesh) return;
    const at = m.geometry.attributes.position;
    const ix = m.geometry.index;
    const M = toRest.clone().multiply(m.matrixWorld);
    const local = Array.from({ length: at.count }, (_, i) => new T.Vector3().fromBufferAttribute(at, i).applyMatrix4(M));
    for (let t = 0; t < (ix ? ix.count : at.count); t += 3) {
      const [a, b, c] = p.map((_, k) => local[ix ? ix.getX(t + k) : t + k]);
      const y = Math.max(a.y, b.y, c.y);
      if (y < -0.15 || Math.min(a.y, b.y, c.y) > 0.05) continue;
      const det = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
      if (Math.abs(det) < 1e-12) continue;
      const lo = (k) => Math.max(0, Math.ceil((Math.min(a[k], b[k], c[k]) + R) / cell));
      const hi = (k) => Math.min(N - 1, Math.floor((Math.max(a[k], b[k], c[k]) + R) / cell));
      for (let j = lo('z'); j <= hi('z'); j++) for (let i = lo('x'); i <= hi('x'); i++) {
        const x = i * cell - R;
        const z = j * cell - R;
        const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / det;
        const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / det;
        if (u >= -0.001 && v >= -0.001 && u + v <= 1.001) field[j * N + i] = Math.max(field[j * N + i], u * a.y + v * b.y + (1 - u - v) * c.y);
      }
    }
  });
  // lowest rim point per direction
  const rim = new Map();
  const up = new T.Vector3(0, 1, 0);
  node.updateMatrixWorld(true);
  node.traverse((m) => {
    if (!m.isMesh || !/shell|trim/i.test(m.material.name)) return; // padding and strap are soft
    const at = m.geometry.attributes.position;
    for (let i = 0; i < at.count; i++) {
      const v = new T.Vector3().fromBufferAttribute(at, i).applyMatrix4(m.matrixWorld);
      if (v.y > baseY + 0.035) continue;
      v.multiply(scale).applyAxisAngle(up, turn);
      const key = `${Math.round(v.x / 0.008)},${Math.round(v.z / 0.008)}`;
      if (!rim.has(key) || rim.get(key).y > v.y) rim.set(key, v);
    }
  });
  const q = new T.Quaternion();
  let h = -baseY * scale.y;
  const support = []; // x, z, and how high the helmet's origin must be for this point to clear the tank
  for (const v of rim.values()) {
    const i = Math.round((v.x + R) / cell);
    const j = Math.round((v.z + R) / cell);
    const y = i >= 0 && j >= 0 && i < N && j < N ? field[j * N + i] : -1;
    if (y > -0.5) support.push([v.x, v.z, y - v.y - 0.001]); // the rubber edge gives a little
  }
  if (support.length) {
    const height = (a, b) => Math.max(...support.map(([x, z, y]) => y - a * x - b * z));
    let best = [0, 0];
    h = height(0, 0);
    for (let step = 0.04; step > 0.0005; step /= 2) for (let moved = true; moved;) {
      moved = false;
      for (const [da, db] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const next = [best[0] + da * step, best[1] + db * step];
        if (Math.hypot(...next) > 0.14) continue;
        const y = height(...next);
        if (y < h - 1e-6) { h = y; best = next; moved = true; }
      }
    }
    q.setFromUnitVectors(up, new T.Vector3(-best[0], 1, -best[1]).normalize());
  }
  return { p: new T.Vector3(0, h, 0), q: q.multiply(new T.Quaternion().setFromAxisAngle(up, turn)) };
}

// Hair presses flat under a helmet: whatever would stick out through the shell is not drawn, so it comes into view exactly
// as the helmet slides off it. uniforms: `nbHelmet` maps view space into the helmet's, `nbUnder` switches the test.
export function underHelmet(own, box, uniforms) {
  const m = own.clone();
  const half = box.getSize(box.max.clone()).multiplyScalar(0.5);
  const mid = box.getCenter(box.max.clone());
  m.onBeforeCompile = (sh, r) => {
    own.onBeforeCompile?.(sh, r);
    Object.assign(sh.uniforms, uniforms);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform mat4 nbHelmet;\nuniform float nbUnder;')
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        if (nbUnder > 0.5) {
          vec3 nbP = (nbHelmet * vec4(-vViewPosition, 1.0)).xyz;
          vec3 nbE = (nbP - vec3(${[mid.x, mid.y, mid.z].map((v) => v.toFixed(4)).join(', ')})) / vec3(${[half.x, half.y, half.z].map((v) => (v - 0.014).toFixed(4)).join(', ')});
          if (nbP.y > ${(box.min.y + 0.01).toFixed(4)} + 0.5 * max(0.0, -0.03 - nbP.z) && // the base rises toward the nape
             dot(nbE, nbE) > 1.0) discard;
        }`);
  };
  m.customProgramCacheKey = () => `nbhair|${own.customProgramCacheKey?.() ?? ''}|${half.toArray()}`;
  return m;
}

// The owner's name for the tank, signwriter style: condensed slanted capitals, cream with a dark outline, between pinstripes.
export function paintName(T, name, aspect) {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = Math.round(1024 / aspect);
  const g = c.getContext('2d');
  const text = Array.from(String(name || '').trim().toUpperCase()).slice(0, 18).join('') || 'NUDGI';
  const font = (px) => `800 ${px}px "Bahnschrift Condensed", Bahnschrift, "Arial Narrow", Impact, sans-serif`;
  const slant = 0.2;
  let px = c.height * 0.74;
  if ('fontStretch' in g) g.fontStretch = 'condensed';
  if ('letterSpacing' in g) g.letterSpacing = `${Math.round(px * 0.045)}px`;
  g.font = font(px);
  px *= Math.min(1, (c.width * 0.86) / (g.measureText(text).width + px * slant));
  if ('letterSpacing' in g) g.letterSpacing = `${Math.round(px * 0.045)}px`;
  g.font = font(px);
  const m = g.measureText(text);
  const y = c.height * 0.5 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
  g.textAlign = 'center';
  g.lineJoin = 'round';
  g.setTransform(1, 0, -slant, 1, slant * c.height * 0.5, 0);
  g.lineWidth = px * 0.13;
  g.strokeStyle = '#15090a';
  g.strokeText(text, c.width / 2, y);
  const ink = g.createLinearGradient(0, y - px * 0.72, 0, y);
  ink.addColorStop(0, '#fff8e6');
  ink.addColorStop(0.55, '#f0e2c2');
  ink.addColorStop(1, '#d8c294');
  g.fillStyle = ink;
  g.fillText(text, c.width / 2, y);
  // pinstripes above and below, tapering like brush strokes
  const half = Math.min(c.width * 0.46, m.width / 2 + px * 0.5);
  g.fillStyle = '#ead9b4';
  for (const sy of [y - px * 0.72 - c.height * 0.075, y + c.height * 0.075]) {
    g.beginPath();
    g.moveTo(c.width / 2 - half, sy);
    g.quadraticCurveTo(c.width / 2, sy - c.height * 0.013, c.width / 2 + half, sy);
    g.quadraticCurveTo(c.width / 2, sy + c.height * 0.013, c.width / 2 - half, sy);
    g.fill();
  }
  const tex = new T.CanvasTexture(c);
  tex.colorSpace = T.SRGBColorSpace;
  tex.flipY = false; // glTF UVs run downward
  tex.anisotropy = 8;
  return tex;
}

// One avatar's instance: place (yaw) > lean > { wheels, sprung > everything else }. Geometry stays shared with the template.
export function cloneBike(T, tpl, envMap) {
  const materials = new Map();
  const own = (m) => {
    if (!materials.has(m)) {
      const c = m.clone();
      c.envMap = envMap;
      c.envMapIntensity = c.metalness > 0.5 ? 1.3 : 0.9;
      materials.set(m, c);
    }
    return materials.get(m);
  };
  const take = (o) => {
    const c = o.clone(true);
    c.traverse((n) => {
      if (n.isMesh) n.material = Array.isArray(n.material) ? n.material.map(own) : own(n.material);
    });
    return c;
  };
  const place = new T.Group();
  const lean = new T.Group();
  const bike = take(tpl.bike);
  bike.position.set(0, 0, 0);
  bike.quaternion.identity();
  const sprung = new T.Group();
  for (const c of [...bike.children]) if (c.name !== 'wheel_rear') sprung.add(c);
  bike.add(sprung);
  lean.add(bike);
  place.add(lean);
  const n = {};
  for (const name of ['body', 'wheel_rear', 'steer', 'wheel_front', 'kickstand', 'seat', 'grip_l', 'grip_r', 'board_l', 'board_r', 'helmet_rest', 'exhaust_1', 'exhaust_2', 'tank_name_l', 'tank_name_r']) n[name] = bike.getObjectByName(name) || null;
  const rest = {};
  for (const name of ['wheel_rear', 'steer', 'wheel_front', 'kickstand']) rest[name] = { p: n[name].position.clone(), q: n[name].quaternion.clone() };
  const helmet = tpl.helmet ? take(tpl.helmet.node) : null;
  const visor = helmet?.getObjectByName('visor') || null;
  visor?.traverse((o) => { if (o.isMesh) o.renderOrder = 5; }); // after the face, glasses and lashes behind it
  // Where the lamp is, in steer space, for the glow sprite.
  let lamp = null;
  bike.updateMatrixWorld(true);
  bike.traverse((o) => {
    if (!o.isMesh || lamp || !/headlight/i.test((Array.isArray(o.material) ? o.material[0] : o.material).name)) return;
    lamp = n.steer.worldToLocal(new T.Box3().setFromObject(o).getCenter(new T.Vector3()));
  });
  // Front axle in sprung space at rest: the wheel is put back there when the suspension moves.
  const axle = n.wheel_front.getWorldPosition(new T.Vector3());
  return { place, lean, bike, sprung, n, rest, helmet, visor, visorQ: visor?.quaternion.clone(), lamp, axle, materials: [...materials.values()] };
}

// Equirectangular studio with a hard horizon, long softboxes and a dark floor: what polished metal needs to read as chrome.
export function chromeEnv(T, renderer) {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 512;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 512);
  sky.addColorStop(0, '#f4f7ff');
  sky.addColorStop(0.22, '#8f9cb0');
  sky.addColorStop(0.4, '#c3ccd8');
  sky.addColorStop(0.492, '#ffffff');
  sky.addColorStop(0.505, '#15171b');
  sky.addColorStop(0.62, '#23262c');
  sky.addColorStop(0.8, '#5b5249');
  sky.addColorStop(1, '#2a2622');
  g.fillStyle = sky;
  g.fillRect(0, 0, 1024, 512);
  g.filter = 'blur(5px)';
  for (const [x, y, w, h, color] of [[90, 60, 150, 110, '#fff6ea'], [380, 40, 90, 170, '#ffffff'], [640, 90, 210, 46, '#ffffff'], [900, 70, 70, 150, '#dff0ff'],
    [300, 150, 40, 100, '#1b1e25'], [560, 140, 50, 110, '#1b1e25'], [820, 160, 46, 92, '#1b1e25'], [20, 170, 40, 82, '#1b1e25']]) {
    g.fillStyle = color;
    g.fillRect(x, y, w, h);
  }
  const tex = new T.CanvasTexture(c);
  tex.colorSpace = T.SRGBColorSpace;
  tex.mapping = T.EquirectangularReflectionMapping;
  const pm = new T.PMREMGenerator(renderer);
  const rt = pm.fromEquirectangular(tex);
  pm.dispose();
  tex.dispose();
  return rt;
}

// ------------------------------------------------------------------------------------------------- rider clothes
const LEATHER_NOISE = `
  float nbHash(vec3 p){ p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float nbNoise(vec3 x){ vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(nbHash(i), nbHash(i + vec3(1,0,0)), f.x), mix(nbHash(i + vec3(0,1,0)), nbHash(i + vec3(1,1,0)), f.x), f.y),
      mix(mix(nbHash(i + vec3(0,0,1)), nbHash(i + vec3(1,0,1)), f.x), mix(nbHash(i + vec3(0,1,1)), nbHash(i + vec3(1,1,1)), f.x), f.y), f.z); }`;

// The wearer's own jacket as leather: same cut, seams, buttons and lining, but the dark cloth above `hem` gets the finish.
function leatherFinish(T, own, hem) {
  const m = new T.MeshPhysicalMaterial();
  T.MeshStandardMaterial.prototype.copy.call(m, own);
  m.defines = { STANDARD: '', PHYSICAL: '' };
  m.clearcoat = 0.45;
  m.clearcoatRoughness = 0.36;
  m.normalScale.multiplyScalar(0.55); // hide is smoother than denim
  m.name = 'gear_jacket';
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 nbRest;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nnbRest = position;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 nbRest;\n${LEATHER_NOISE}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
        float nbLuma = dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11));
        float nbHide = smoothstep(${hem.toFixed(3)}, ${(hem + 0.012).toFixed(3)}, nbRest.y) * (1.0 - smoothstep(0.05, 0.11, nbLuma));
        float nbFold = nbNoise(nbRest * vec3(13.0, 21.0, 13.0)) * 0.74 + nbNoise(nbRest * vec3(34.0, 48.0, 34.0)) * 0.26;
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.8 + vec3(0.0035, 0.0034, 0.0036), nbHide);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.4 + (nbFold - 0.5) * 0.14, nbHide);')
      .replace('#include <lights_physical_fragment>', '#include <lights_physical_fragment>\nmaterial.clearcoat *= nbHide;');
  };
  m.customProgramCacheKey = () => `nbjacket|${hem}`;
  return m;
}

// Skin covered by the sleeves is not drawn, or it shows through in the armpits when the arms reach far.
function bareOnly(own, wrist) {
  const m = own.clone();
  m.onBeforeCompile = (sh, r) => {
    own.onBeforeCompile?.(sh, r);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float nbOut;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nnbOut = abs(position.x);');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float nbOut;')
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\nif (nbOut > 0.1 && nbOut < ${(wrist - 0.07).toFixed(3)}) discard;`);
  };
  m.customProgramCacheKey = () => `nbbare|${own.customProgramCacheKey?.() ?? ''}|${wrist}`;
  return m;
}

/*
 * Leather whose look and outline are functions of the rest-pose position, so a cut edge is clean however coarse the mesh is.
 * cut: GLSL that may `discard` using the rest position vec3 p. edge: GLSL float, 1 where metal trim goes. pale: the same for
 * light grey leather, with the rest normal vec3 nbNormal.
 */
function leather(T, { color = 0x101012, roughness = 0.43, cut = '', edge = '0.0', pale = '0.0', creases = 1 } = {}) {
  const m = new T.MeshPhysicalMaterial({ color, roughness, metalness: 0, clearcoat: 0.35, clearcoatRoughness: 0.38, envMapIntensity: 1.25, side: T.DoubleSide });
  m.name = 'gear_leather';
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 nbRest;\nvarying vec3 nbNormal;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nnbRest = position;\nnbNormal = normal;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 nbRest;\nvarying vec3 nbNormal;\n${LEATHER_NOISE}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>\nvec3 p = nbRest;\n${cut}\nfloat nbMetal = clamp(${edge}, 0.0, 1.0);
        float nbFold = nbNoise(p * vec3(13.0, 21.0, 13.0)) * 0.74 + nbNoise(p * vec3(34.0, 48.0, 34.0)) * 0.26;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.44, 0.44, 0.45), clamp(${pale}, 0.0, 1.0));
        diffuseColor.rgb *= 0.8 + 0.45 * nbFold;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.72, 0.73, 0.75) * (0.55 + 0.45 * step(0.45, fract(p.y * 90.0))), nbMetal);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor + (nbFold - 0.5) * 0.12, 0.25, nbMetal);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = nbMetal;')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        { vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
          float h = nbFold * ${(0.008 * creases).toFixed(4)};
          vec3 r1 = cross(sy, normal), r2 = cross(normal, sx);
          float det = dot(sx, r1);
          vec3 grad = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
          normal = normalize(abs(det) * normal - grad * faceDirection); }`);
  };
  m.customProgramCacheKey = () => `nbleather|${cut}|${edge}|${pale}|${creases}`;
  return m;
}

// Copies the triangles of `mesh` accepted by keep(boneNames, centroid) into a skinned shell pushed out along smooth normals.
function shell(T, mesh, material, offset, keep) {
  const g = mesh.geometry;
  const pos = g.attributes.position;
  const nor = g.attributes.normal;
  const si = g.attributes.skinIndex;
  const sw = g.attributes.skinWeight;
  if (!pos || !nor || !si || !sw) return null;
  const bones = mesh.skeleton.bones;
  const N = pos.count;
  const top = new Array(N);
  for (let i = 0; i < N; i++) {
    let best = 0;
    for (let k = 1; k < 4; k++) if (sw.getComponent(i, k) > sw.getComponent(i, best)) best = k;
    top[i] = bones[si.getComponent(i, best)]?.name || '';
  }
  const at = (t) => (g.index ? g.index.getX(t) : t);
  const count = g.index ? g.index.count : N;
  const a = new T.Vector3();
  const b = new T.Vector3();
  const index = [];
  for (let t = 0; t < count; t += 3) {
    const tri = [at(t), at(t + 1), at(t + 2)];
    a.set(0, 0, 0);
    for (const i of tri) a.add(b.fromBufferAttribute(pos, i));
    if (keep(tri.map((i) => top[i]), a.multiplyScalar(1 / 3))) index.push(...tri);
  }
  if (!index.length) return null;
  // Vertices split at UV seams share one smooth normal, otherwise the shell would open along the seams.
  const weld = new Map();
  const key = (i) => `${Math.round(pos.getX(i) * 5e3)},${Math.round(pos.getY(i) * 5e3)},${Math.round(pos.getZ(i) * 5e3)}`;
  for (let i = 0; i < N; i++) {
    const k = key(i);
    if (!weld.has(k)) weld.set(k, new T.Vector3());
    weld.get(k).add(b.fromBufferAttribute(nor, i));
  }
  for (const v of weld.values()) v.normalize();
  const out = new Float32Array(N * 3);
  const on = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const n = weld.get(key(i));
    a.fromBufferAttribute(pos, i).addScaledVector(n, offset);
    a.y = Math.max(a.y, Math.min(pos.getY(i), 0.0015)); // soles never go below the floor
    a.toArray(out, i * 3);
    n.toArray(on, i * 3);
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.BufferAttribute(out, 3));
  geo.setAttribute('normal', new T.BufferAttribute(on, 3));
  geo.setAttribute('skinIndex', si);
  geo.setAttribute('skinWeight', sw);
  geo.setIndex(index);
  const s = new T.SkinnedMesh(geo, material);
  s.name = `gear_${mesh.name}`;
  s.frustumCulled = false;
  s.position.copy(mesh.position);
  s.quaternion.copy(mesh.quaternion);
  s.scale.copy(mesh.scale);
  s.bind(mesh.skeleton, mesh.bindMatrix);
  mesh.parent.add(s);
  return s;
}

/**
 * Dresses a loaded avatar model in an open leather jacket, gloves and boots. Works on Kai and on Avaturn exports; pieces
 * whose source mesh is not found are skipped. palm: where the left palm faces in the rest pose. Returns { meshes, dispose }.
 */
export function makeGear(T, model, rest, palm) {
  const all = [];
  model.traverse((o) => { if (o.isSkinnedMesh) all.push(o); });
  const id = (o) => `${o.parent?.name || ''} ${o.name} ${o.material?.name || ''}`;
  const pick = (yes, no) => all.filter((o) => !Array.isArray(o.material) && yes.test(id(o)) && !(no && no.test(id(o))));
  const meshes = [];
  const materials = [];
  const wear = (sources, material, offset, keep) => {
    const made = sources.map((m) => shell(T, m, material, offset, keep)).filter(Boolean);
    if (made.length) materials.push(material);
    else material.dispose();
    meshes.push(...made);
  };
  const kai = /kai_/.test(all.map(id).join());
  const wrist = Math.abs(rest.bones.LeftHand.p.x);

  const hem = kai ? 0.9 : 0.945;
  const swaps = [];
  if (kai) {
    // a hoodie: an open leather jacket goes over it
    const torso = /^(Hips|Spine\d?|(Left|Right)(UpLeg|Shoulder|Arm|ForeArm|Hand))$/;
    wear(
      pick(/kai_body|kai_hem|kai_cuff/i, /kai_cuff$/i),
      leather(T, {
        cut: `float nbOpen = mix(0.05, 0.085, smoothstep(1.15, 1.46, p.y)); if (p.y < ${hem.toFixed(3)} || (p.z > 0.0 && abs(p.x) < nbOpen && abs(p.x) < 0.2)) discard;`,
        edge: 'step(0.0, p.z) * step(abs(p.x), nbOpen + 0.0085)',
      }),
      0.006,
      (n, c) => n.every((b) => torso.test(b)) && c.y > hem - 0.04,
    );
  } else {
    // a real outfit stays what it is, so its wearer stays recognisable
    for (const mesh of pick(/avaturn_look|outfit/i, /skin|shoe/i)) {
      if (Array.isArray(mesh.material) || !mesh.material.isMeshStandardMaterial) continue;
      swaps.push({ mesh, own: mesh.material, worn: leatherFinish(T, mesh.material, hem) });
    }
  }
  if (!kai) for (const mesh of pick(/avaturn_body/i)) swaps.push({ mesh, own: mesh.material, worn: bareOnly(mesh.material, wrist) });
  wear(
    pick(/avaturn_body|kai_skin/i, /face/i),
    leather(T, {
      color: 0x0c0c0e,
      roughness: 0.5,
      cut: `if (abs(p.x) < ${(wrist - 0.085).toFixed(3)}) discard;`,
      // a light palm and inner fingers, so an open hand reads in front of a dark desktop
      pale: `smoothstep(-0.5, 0.5, (dot(normalize(nbNormal), vec3(sign(p.x) * ${palm.x.toFixed(4)}, ${palm.y.toFixed(4)}, ${palm.z.toFixed(4)})) - 0.12) / max(fwidth(nbNormal.y) + fwidth(nbNormal.z), 1e-4)) * smoothstep(0.0, 0.002, abs(p.x) - ${(wrist + 0.012).toFixed(3)})`,
      creases: 0.5,
    }),
    0.0028,
    (n, c) => n.every((b) => /Hand|ForeArm/.test(b)) && Math.abs(c.x) > wrist - 0.11,
  );
  const boot = () => leather(T, { color: 0x0b0b0c, roughness: 0.5, cut: 'if (p.y > 0.265) discard;', creases: 0.8 });
  wear(pick(/shoe/i), boot(), 0.0035, () => true);
  // wide trousers fall over the boots, so those need no shaft
  wear(pick(/avaturn_look|avaturn_body|outfit|kai_pants|kai_body.* kai_cuff$/i).filter((m) => !m.userData.looseTrousers), boot(), 0.011, (n, c) => n.every((b) => /Leg|Foot/.test(b)) && c.y < 0.3);
  // trims that would poke through the leather
  const under = pick(/kai_ankle|kai_body.* kai_cuff$|kai_string|kai_metal/i);
  return {
    meshes,
    show(on) {
      for (const m of meshes) m.visible = on;
      for (const m of under) m.visible = !on;
      for (const w of swaps) w.mesh.material = on ? w.worn : w.own;
    },
    dispose() {
      for (const m of meshes) {
        m.removeFromParent();
        m.geometry.dispose();
      }
      for (const m of materials) m.dispose();
      for (const w of swaps) {
        w.mesh.material = w.own;
        w.worn.dispose();
      }
    },
  };
}
