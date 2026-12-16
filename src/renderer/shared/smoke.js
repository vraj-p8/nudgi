// Tyre and exhaust smoke. Lives on the stage, not in the buddy's canvas, so a cloud stays where it was made and thins
// out after the bike has gone. Two 2D canvases: most puffs drift behind the buddy, a few in front.
//
//   const smoke = createSmoke(host);
//   smoke.emit({ x, y, vx, vy, n, spread, size, grow, life, alpha, front, tint })   host px, y up from the host's bottom edge;
//                                                                            tint 'exhaust' = finer and bluer than tyre smoke
//   smoke.step(dt); smoke.draw();                                            driven by the buddy's clock
//   smoke.active; smoke.clear(); smoke.destroy();

const MAX = 240;
const TEX = 128;
const rand = (a, b) => a + Math.random() * (b - a);
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

// Value-noise fBm on a wrapped lattice.
function noiseField() {
  const N = 64;
  const g = Float32Array.from({ length: N * N }, Math.random);
  const at = (x, y) => g[((y % N) + N) % N * N + ((x % N) + N) % N];
  const value = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const u = smooth(x - xi), v = smooth(y - yi);
    const a = at(xi, yi) + (at(xi + 1, yi) - at(xi, yi)) * u;
    const b = at(xi, yi + 1) + (at(xi + 1, yi + 1) - at(xi, yi + 1)) * u;
    return a + (b - a) * v;
  };
  return (x, y) => value(x, y) * 0.5 + value(x * 2.1, y * 2.1) * 0.27 + value(x * 4.3, y * 4.3) * 0.15 + value(x * 8.7, y * 8.7) * 0.08;
}

// Billowy puffs with the light baked in (warm from the upper left, darker underneath), so smoke keeps some volume and
// stays visible on both light and dark desktops.
const TINTS = { tyre: [112, 134, 117, 127, 126, 117], exhaust: [90, 120, 101, 122, 121, 118] }; // r, g, b: shade + light
const sets = {};
function puffTextures(tint) {
  if (sets[tint]) return sets[tint];
  const [r0, r1, g0, g1, b0, b1] = TINTS[tint];
  sets[tint] = Array.from({ length: 6 }, () => {
    const noise = noiseField();
    const density = (x, y) => {
      const u = x / TEX * 2 - 1, v = y / TEX * 2 - 1;
      const warp = (noise(u * 2.2 + 9, v * 2.2 + 9) - 0.5) * 0.75;
      const r = Math.hypot(u, v) + warp;
      const edge = 1 - smooth((r - 0.12) / 0.72);
      const border = 1 - smooth((Math.hypot(u, v) - 0.72) / 0.26); // never touches the texture edge
      return edge * border * (0.35 + 0.95 * noise(u * 3.1 + 20, v * 3.1 + 20));
    };
    const c = document.createElement('canvas');
    c.width = c.height = TEX;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(TEX, TEX);
    for (let y = 0; y < TEX; y++) {
      for (let x = 0; x < TEX; x++) {
        const d = density(x, y);
        // density falling toward the light means this texel faces it
        const lit = Math.max(0, Math.min(1, 0.56 + (d - density(x - 5, y - 8)) * 1.25 - (y / TEX - 0.5) * 0.3));
        const i = (y * TEX + x) * 4;
        img.data[i] = r0 + r1 * lit;
        img.data[i + 1] = g0 + g1 * lit;
        img.data[i + 2] = b0 + b1 * lit;
        img.data[i + 3] = 255 * Math.max(0, Math.min(1, d * 0.95));
      }
    }
    ctx.putImageData(img, 0, 0);
    return c;
  });
  return sets[tint];
}

export function createSmoke(host) {
  let layers = null;
  let parts = [];

  function mount() {
    if (layers) return;
    layers = [false, true].map((front) => {
      const c = document.createElement('canvas');
      c.className = 'nb-smoke';
      c.setAttribute('aria-hidden', 'true');
      c.style.cssText = `position:absolute;left:0;bottom:0;pointer-events:none;z-index:${front ? 1 : 0}`;
      if (front) host.append(c);
      else host.prepend(c);
      return { c, ctx: c.getContext('2d'), front, dirty: false };
    });
  }

  function fit(l) {
    const w = host.clientWidth, h = Math.min(host.clientHeight, 560);
    if (l.c.width === w && l.c.height === h) return;
    l.c.width = w;
    l.c.height = h; // one canvas pixel per CSS pixel: smoke has no detail that needs more
    l.c.style.width = `${w}px`;
    l.c.style.height = `${h}px`;
  }

  return {
    get active() { return parts.length > 0; },

    emit({ x, y = 0, vx = 0, vy = 0, n = 1, spread = 6, size = 26, grow = 90, life = 1.6, alpha = 0.5, front = 0.15, tint = 'tyre' }) {
      mount();
      for (let i = 0; i < n && parts.length < MAX; i++) {
        parts.push({
          x: x + rand(-spread, spread), y: Math.max(0, y + rand(-spread, spread) * 0.5),
          vx: vx * rand(0.65, 1.25) + rand(-14, 14), vy: vy * rand(0.6, 1.3) + rand(0, 12),
          size: size * rand(0.75, 1.3), grow: grow * rand(0.75, 1.3), life: life * rand(0.75, 1.3), age: 0,
          alpha: alpha * rand(0.7, 1.1), rot: rand(0, 6.28), spin: rand(-0.55, 0.55), ph: rand(0, 6.28),
          tint, tex: Math.floor(rand(0, 6)), flip: Math.random() < 0.5 ? -1 : 1, front: Math.random() < front,
        });
      }
    },

    step(dt) {
      if (!parts.length || dt <= 0) return;
      for (const p of parts) {
        p.age += dt;
        const drag = Math.exp(-dt * 2.1);
        p.vx = p.vx * drag + Math.sin(p.ph + p.age * 2.3) * 16 * dt;
        p.vy = p.vy * drag + (20 + Math.cos(p.ph + p.age * 1.9) * 14) * dt; // warm air rises
        p.x += p.vx * dt;
        p.y = Math.max(0, p.y + p.vy * dt);
        p.rot += p.spin * dt * Math.exp(-p.age * 0.6);
      }
      parts = parts.filter((p) => p.age < p.life);
    },

    draw() {
      if (!layers) return;
      for (const l of layers) {
        fit(l);
        const { ctx } = l;
        if (l.dirty) ctx.clearRect(0, 0, l.c.width, l.c.height);
        l.dirty = false;
        for (const p of parts) {
          if (p.front !== l.front) continue;
          const t = p.age / p.life;
          const s = p.size + p.grow * Math.sqrt(p.age); // expands fast, then slowly
          ctx.globalAlpha = p.alpha * smooth(t / 0.1) * (1 - smooth(t)) * (l.front ? 0.6 : 1);
          ctx.setTransform(Math.cos(p.rot) * p.flip, Math.sin(p.rot) * p.flip, -Math.sin(p.rot), Math.cos(p.rot),
            p.x, l.c.height - Math.max(p.y, s * 0.3)); // a cloud rests on the ground, it does not sink into it
          ctx.drawImage(puffTextures(p.tint)[p.tex], -s, -s, s * 2, s * 2);
          l.dirty = true;
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
      }
    },

    clear() {
      parts = [];
      for (const l of layers || []) l.ctx.clearRect(0, 0, l.c.width, l.c.height);
    },

    destroy() {
      parts = [];
      for (const l of layers || []) l.c.remove();
      layers = null;
    },
  };
}
