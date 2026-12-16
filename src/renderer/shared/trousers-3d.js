// Recuts the skinny trousers of an imported avatar into a straight or baggy leg. Works on the loaded model's own geometry in its
// bind pose, so texture and rig stay as they are. The trousers are the connected piece of cloth that hangs on the leg bones;
// a model without one (a dress, a single fused body) is left alone.

// Half widths as a share of the upper thigh's: [knee, hem], sideways and front to back. `thigh` adds room from the hip down.
const CUTS = {
  straight: { thigh: 1.03, x: [0.97, 0.88], z: [0.96, 0.94], drop: [0.03, 0.07], fold: 1 },
  baggy: { thigh: 1.09, x: [1.06, 1.0], z: [1.1, 1.12], drop: [0.035, 0.08], fold: 1.5 },
};
const smooth = (t) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };
const mix = (a, b, t) => a + (b - a) * t;

export function recutTrousers(T, scene, fit) {
  const cut = CUTS[fit];
  if (!cut) return;
  scene.traverse((m) => {
    if (m.isSkinnedMesh && /look|outfit/i.test(`${m.name} ${m.material?.name || ''}`) && m.geometry.index) recut(T, m, cut);
  });
}

function recut(T, mesh, cut) {
  const g = mesh.geometry;
  const bones = mesh.skeleton.bones.map((b) => b.name);
  const joint = (name) => {
    const i = bones.indexOf(name);
    return i < 0 ? null : new T.Vector3().setFromMatrixPosition(mesh.skeleton.boneInverses[i].clone().invert());
  };
  const [hip, knee, ankle] = [joint('LeftUpLeg'), joint('LeftLeg'), joint('LeftFoot')];
  if (!hip || !knee || !ankle) return;
  const legLen = hip.y - ankle.y;
  if (!(legLen > 0.2)) return;

  // ---- attributes as plain arrays, so the cloth can be refined
  const names = ['position', 'normal', 'uv', 'skinIndex', 'skinWeight'].filter((n) => g.attributes[n]);
  const A = {};
  for (const n of names) {
    const a = g.attributes[n];
    A[n] = [];
    for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) A[n].push(a.getComponent(i, k));
  }
  const P = A.position;
  const count = P.length / 3;
  const tris = [];
  for (let t = 0; t < g.index.count; t += 3) tris.push([g.index.getX(t), g.index.getX(t + 1), g.index.getX(t + 2)]);

  // ---- connected pieces; the trousers are the ones on the leg bones
  const ids = new Map();
  const spot = (i) => `${Math.round(P[i * 3] * 2e4)},${Math.round(P[i * 3 + 1] * 2e4)},${Math.round(P[i * 3 + 2] * 2e4)}`;
  const weld = [];
  for (let i = 0; i < count; i++) { const k = spot(i); if (!ids.has(k)) ids.set(k, ids.size); weld.push(ids.get(k)); }
  const up = [...ids.values()];
  const find = (x) => { while (up[x] !== x) x = up[x] = up[up[x]]; return x; };
  for (const [a, b, c] of tris) { up[find(weld[b])] = find(weld[a]); up[find(weld[c])] = find(weld[a]); }
  const pieces = new Map();
  for (let i = 0; i < count; i++) {
    const r = find(weld[i]);
    const p = pieces.get(r) || { n: 0, leg: 0, lo: Infinity, hi: -Infinity };
    let best = 0;
    for (let k = 1; k < 4; k++) if (A.skinWeight[i * 4 + k] > A.skinWeight[i * 4 + best]) best = k;
    p.n++;
    if (/(Up)?Leg$|Foot$/.test(bones[A.skinIndex[i * 4 + best]] || '')) p.leg++;
    p.lo = Math.min(p.lo, P[i * 3 + 1]);
    p.hi = Math.max(p.hi, P[i * 3 + 1]);
    pieces.set(r, p);
  }
  const cloth = (i) => { const p = pieces.get(find(weld[i])); return p.leg > p.n * 0.7 && p.hi - p.lo > legLen * 0.6; };
  const keep = [];
  let legs = [];
  for (const t of tris) (cloth(t[0]) ? legs : keep).push(t);
  if (!legs.length) return;

  // ---- one midpoint subdivision: the originals are too coarse to fold
  const mids = new Map();
  const mid = (a, b) => {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    if (mids.has(key)) return mids.get(key);
    const n = P.length / 3;
    for (const name of ['position', 'normal', 'uv']) {
      if (!A[name]) continue;
      const k = name === 'uv' ? 2 : 3;
      for (let j = 0; j < k; j++) A[name].push((A[name][a * k + j] + A[name][b * k + j]) / 2);
    }
    const w = new Map();
    for (const v of [a, b]) for (let j = 0; j < 4; j++) w.set(A.skinIndex[v * 4 + j], (w.get(A.skinIndex[v * 4 + j]) || 0) + A.skinWeight[v * 4 + j] / 2);
    const top = [...w].sort((p, q) => q[1] - p[1]).slice(0, 4);
    while (top.length < 4) top.push([0, 0]);
    const sum = top.reduce((s, p) => s + p[1], 0) || 1;
    for (const [bone, weight] of top) { A.skinIndex.push(bone); A.skinWeight.push(weight / sum); }
    mids.set(key, n);
    return n;
  };
  legs = legs.flatMap(([a, b, c]) => { const [x, y, z] = [mid(a, b), mid(b, c), mid(c, a)]; return [[a, x, z], [x, b, y], [z, y, c], [x, y, z]]; });
  const own = [...new Set(legs.flat())];

  // ---- each leg's outline by height, then its new cut
  const BINS = 22;
  const along = (y) => (y - ankle.y) / legLen; // 0 ankle, 1 hip joint
  for (const side of [1, -1]) {
    const mine = own.filter((i) => Math.sign(P[i * 3] || 1) === side);
    const lo = Math.min(...mine.map((i) => P[i * 3 + 1]));
    const u0 = along(lo);
    const rows = Array.from({ length: BINS }, () => [Infinity, -Infinity, Infinity, -Infinity]);
    const slot = (u) => ((u - u0) / (0.95 - u0)) * (BINS - 1);
    for (const i of mine) {
      const s = slot(along(P[i * 3 + 1]));
      for (const r of [Math.floor(s), Math.ceil(s)]) {
        if (r < 0 || r >= BINS) continue;
        const b = rows[r];
        b[0] = Math.min(b[0], P[i * 3]); b[1] = Math.max(b[1], P[i * 3]);
        b[2] = Math.min(b[2], P[i * 3 + 2]); b[3] = Math.max(b[3], P[i * 3 + 2]);
      }
    }
    for (let r = 1; r < BINS; r++) if (!(rows[r][1] >= rows[r][0])) rows[r] = rows[r - 1].slice();
    const soft = rows.map((b, r) => b.map((v, k) => (rows[Math.max(0, r - 1)][k] + 2 * v + rows[Math.min(BINS - 1, r + 1)][k]) / 4));
    const outline = (u) => {
      const s = Math.min(BINS - 1.001, Math.max(0, slot(u)));
      const r = Math.floor(s);
      const b = soft[r].map((v, k) => mix(v, soft[r + 1][k], s - r));
      return { cx: (b[0] + b[1]) / 2, hx: (b[1] - b[0]) / 2, cz: (b[2] + b[3]) / 2, hz: (b[3] - b[2]) / 2 };
    };
    const thigh = outline(0.76);
    const kneeU = along(knee.y);
    for (const i of mine) {
      const [x, y, z] = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
      const u = along(y);
      const w = 1 - smooth((u - 0.72) / 0.2);
      if (w <= 0) continue;
      const o = outline(u);
      const down = Math.min(1, Math.max(0, (0.76 - u) / (0.76 - u0))); // 0 thigh, 1 hem
      const share = (k) => (u > kneeU ? mix(cut.thigh, k[0], smooth((0.76 - u) / (0.76 - kneeU))) : mix(k[0], k[1], (kneeU - u) / (kneeU - u0)));
      const hx = Math.max(o.hx, thigh.hx * share(cut.x));
      const hz = Math.max(o.hz, thigh.hz * share(cut.z));
      const cx = mix(thigh.cx, side * ankle.x, down);
      const cz = mix(thigh.cz, ankle.z + 0.006, down);
      let nx = (x - o.cx) / o.hx;
      let nz = (z - o.cz) / o.hz;
      // loose cloth: long soft folds, gathering where the hem rests on the shoe
      const a = Math.atan2(nz, nx * side);
      const gather = smooth((0.34 - u) / 0.3);
      const kneeFold = Math.exp(-(((u - kneeU) / 0.1) ** 2));
      const f = cut.fold * (0.02 * Math.sin(a * 3 + u * 9 + side) * (0.4 + down)
        + 0.055 * gather * Math.sin(u * 78 + 1.7 * Math.sin(a + 0.6 * side) + side)
        + 0.03 * kneeFold * Math.sin(u * 62 + 2.2 * Math.cos(a - 0.5)));
      nx *= 1 + f * w; nz *= 1 + f * w;
      let X = mix(x, cx + nx * hx, w);
      const Z = mix(z, cz + nz * hz, w);
      X = side * Math.max(side * X, Math.min(side * x, 0.004)); // the legs never cross the middle
      const front = smooth(0.5 + nz * 0.6);
      P[i * 3] = X;
      P[i * 3 + 1] = y - mix(cut.drop[1], cut.drop[0], front) * smooth((0.5 - u) / (0.5 - u0));
      P[i * 3 + 2] = Z;
    }
  }
  // The leg carries the hem: a wide one that followed the foot would shear with every step.
  const swap = new Map(['Left', 'Right'].flatMap((s) => ['Foot', 'ToeBase'].map((f) => [bones.indexOf(s + f), bones.indexOf(`${s}Leg`)])));
  for (const i of own) for (let k = 0; k < 4; k++) if (swap.has(A.skinIndex[i * 4 + k])) A.skinIndex[i * 4 + k] = swap.get(A.skinIndex[i * 4 + k]);

  // ---- normals of the new shape, shared across texture seams
  const sum = new Map();
  const at = own.reduce((o, i) => o.set(i, spot(i)), new Map());
  const v = [0, 1, 2].map(() => new T.Vector3());
  for (const t of legs) {
    t.forEach((i, k) => v[k].set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]));
    const n = v[1].clone().sub(v[0]).cross(v[2].clone().sub(v[0]));
    for (const i of t) { const k = at.get(i); if (!sum.has(k)) sum.set(k, new T.Vector3()); sum.get(k).add(n); }
  }
  for (const n of sum.values()) n.normalize();
  for (const i of own) sum.get(at.get(i)).toArray(A.normal, i * 3);

  for (const n of names) {
    const a = g.attributes[n];
    const Type = n === 'skinIndex' ? Uint16Array : Float32Array;
    g.setAttribute(n, new T.BufferAttribute(new Type(A[n]), a.itemSize));
  }
  g.setIndex([...keep, ...legs].flat());
  g.computeBoundingSphere();
  mesh.userData.looseTrousers = true;
}
