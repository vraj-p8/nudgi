# Builds the rider's full-face helmet and exports src/renderer/shared/avatars/models/helmet.glb.
#
#   "C:\Program Files\Blender Foundation\Blender 5.2\blender.exe" --background --factory-startup --python scripts/build-helmet.py
#
# Contract (glTF axes, metres): root node `helmet`, origin = midpoint between the wearer's ears, x = wearer's left,
# y = up, z = face. Child node `visor` sits on the hinge axis (local X). Extras: helmet.baseY, helmet.gripL, helmet.gripR,
# visor.openDeg. Everything below is authored in that space and only converted to Blender's at the end.
#
# The shell is an analytic surface: a radius for every direction seen from the hinge centre. Outlines (eye port, vents,
# stripes, edges) are curves on it, a constrained triangulation cuts the surface along them, and vertex normals come from
# the surface itself, so reflections stay clean whatever the triangles look like.
import bpy
import math
import os
import numpy as np
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree
from mathutils.geometry import delaunay_2d_cdt

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
OUT_GLB = os.environ.get('NUDGI_HELMET_GLB_OUT', os.path.join(ROOT, 'src', 'renderer', 'shared', 'avatars', 'models', 'helmet.glb'))
os.makedirs(os.path.dirname(os.path.abspath(OUT_GLB)), exist_ok=True)

TAU = math.pi * 2
D = math.radians


def linear(h):
    c = [int(h.lstrip('#')[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(((v + 0.055) / 1.055) ** 2.4 if v > 0.04045 else v / 12.92 for v in c)


# material: metallic, roughness, clearcoat, alpha (the lens varies its own share of it, see lens_alpha)
MATERIALS = {
    'gear_shell': (0.25, 0.34, 1.0, 1.0),
    'gear_red': (0.60, 0.34, 1.0, 1.0),
    'gear_metal': (0.72, 0.36, 0.0, 1.0),
    'gear_trim': (0.15, 0.50, 0.0, 1.0),
    'gear_liner': (0.0, 0.95, 0.0, 1.0),
    'gear_visor': (0.0, 0.05, 1.0, 0.85),
}
FINISH = {
    'black': ('gear_shell', '#303339'),
    'red': ('gear_red', '#A81117'),
    'silver': ('gear_metal', '#E9ECF0'),
    'steel': ('gear_metal', '#979DA6'),
    'satin': ('gear_trim', '#41444C'),
    'rubber': ('gear_trim', '#1B1C20'),
    'mesh': ('gear_metal', '#6F757E'),
    'void': ('gear_trim', '#060607'),
    'pad': ('gear_liner', '#3A3C44'),
    'pad_dark': ('gear_liner', '#24262B'),
    'strap': ('gear_liner', '#202226'),
    'piping': ('gear_liner', '#A3151C'),
    'lens': ('gear_visor', '#1E2127'),
}
TINT = {k: linear(v[1]) for k, v in FINISH.items()}

# ------------------------------------------------------------------------------------------------ the shell surface
C = np.array([0.0, 0.034, 0.010])  # hinge centre: every direction below is seen from here
W = 0.121                          # half width of the shell at the hinge
N_EXP = 2.22                       # 2 = ellipse, higher = squarer shoulders
BASE = -0.0965                     # bottom edge of the shell at the cheeks (the trim adds a little below)

# Side profile on the centre line, (y, z), from the crown over the face round to the back. The part below BASE only shapes
# how the sides tuck in.
PROFILE = [
    (0.1790, -0.004), (0.1690, 0.054), (0.1410, 0.100), (0.1050, 0.130), (0.0700, 0.1480), (0.0300, 0.1595),
    (-0.0100, 0.1655), (-0.0450, 0.1685), (-0.0720, 0.1680), (-0.1000, 0.1600), (-0.1500, 0.1100), (-0.1740, 0.0200),
    (-0.1450, -0.0750), (-0.0950, -0.1210), (-0.0500, -0.1430), (-0.0050, -0.1580), (0.0400, -0.1655), (0.0850, -0.1620),
    (0.1250, -0.1390), (0.1570, -0.0930), (0.1740, -0.0500),
]


def smooth_profile(points, order=7):
    """Low harmonics only: a curve without flats or bumps, which gloss paint would show at once."""
    a = np.array([math.atan2(y - C[1], z - C[2]) for y, z in points])
    r = np.array([math.hypot(y - C[1], z - C[2]) for y, z in points])

    def basis(q):
        q = np.asarray(q, float)[..., None] * np.arange(order + 1)
        return np.concatenate([np.cos(q), np.sin(q[..., 1:])], -1)
    k = np.arange(order + 1)
    A = np.vstack([basis(a), np.diag(np.concatenate([k ** 2, k[1:] ** 2]) * 0.004)])
    c = np.linalg.lstsq(A, np.append(r, np.zeros(A.shape[1])), rcond=None)[0]
    return lambda q: basis(q) @ c


P_OF = smooth_profile(PROFILE)


def unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def sstep(a, b, x):
    t = np.clip((np.asarray(x, float) - a) / (b - a), 0, 1)
    return t * t * t * (t * (6 * t - 15) + 10)


def bell(x, c, w):
    return np.exp(-((np.asarray(x, float) - c) / w) ** 2)


def r_smooth(d):
    rho = np.hypot(d[..., 1], d[..., 2])
    p = P_OF(np.arctan2(d[..., 1], d[..., 2]))
    return ((np.abs(d[..., 0]) / W) ** N_EXP + (rho / p) ** N_EXP) ** (-1 / N_EXP)


def azimuth(d):
    return np.arctan2(d[..., 0], d[..., 2])


# Visor outline heights by azimuth (0 = straight ahead, 90 = hinge).
HUB = 0.0235


def visor_top(g):
    return C[1] + HUB + 0.0295 * (1 - sstep(D(38), D(93), np.abs(g)))


def visor_bottom(g):
    return C[1] - HUB - 0.0475 * (1 - sstep(D(40), D(92), np.abs(g)))


LIP = 0.0058
LIP_ROWS = (-0.0012, -0.0024, -0.0036, -0.0052)


TAIL, TAIL_DROP = D(162), D(2.6)  # where the moulded spoiler breaks off, seen over the crown


def r_shell(d):
    """The painted shell: the smooth body, the chin bar that steps out below the visor, the spoiler lip at the back."""
    r = r_smooth(d)
    g = np.abs(azimuth(d))
    below = C[1] + r * d[..., 1] - visor_bottom(g)
    side = 1 - sstep(D(52), D(88), g)
    r = r + LIP * side * (1 - sstep(LIP_ROWS[-1], LIP_ROWS[0], below))
    a = np.arctan2(d[..., 1], d[..., 2]) % TAU
    end = TAIL - D(5) * (r * d[..., 0] / 0.05) ** 2
    rise = np.clip((a - D(112)) / (end - D(112)), 0, 1) ** 2.2
    drop = 1 - sstep(end, end + TAIL_DROP, a)
    return r + 0.0095 * rise * drop * (1 - sstep(0.026, 0.066, np.abs(r * d[..., 0]))) * (a < D(200))


SEAM_X, SEAM_Y = 0.040, 0.048


def r_liner(d):
    """What touches the head: thicker at the brow and the cheeks, puffed between the seams."""
    r = r_smooth(d)
    y, g = C[1] + r * d[..., 1], np.abs(azimuth(d))
    brow = bell(y, 0.092, 0.034) * (1 - sstep(D(40), D(105), g))
    cheek = bell(y, -0.054, 0.028) * bell(g, D(62), D(30))
    ear = bell(y, -0.012, 0.030) * bell(g, D(100), D(24))
    chin = (1 - sstep(D(20), D(55), g)) * (1 - sstep(-0.055, -0.03, y))
    x = np.abs(r * 0.8 * d[..., 0])
    puff = sstep(0, 0.022, np.abs(x - SEAM_X)) * np.maximum(sstep(0, 0.022, np.abs(y - SEAM_Y)), 1 - sstep(D(70), D(95), g))
    return r - 0.0240 - 0.0045 * puff - 0.016 * brow - 0.013 * cheek + 0.007 * ear + 0.004 * chin


class Surf:
    def __init__(self, radius, offset=0.0):
        self.radius, self.offset = radius, offset

    def _raw(self, d):
        return C + d * self.radius(d)[..., None]

    def normal(self, d, h=0.0035):
        a = unit(np.cross(d, np.where(np.abs(d[..., 1:2]) < 0.9, [[0.0, 1.0, 0.0]], [[0.0, 0.0, 1.0]])))
        b = np.cross(d, a)
        pa = self._raw(unit(d + a * h)) - self._raw(unit(d - a * h))
        pb = self._raw(unit(d + b * h)) - self._raw(unit(d - b * h))
        n = unit(np.cross(pa, pb))
        return n * np.sign((n * d).sum(-1, keepdims=True))

    def point(self, d):
        p = self._raw(d)
        return p + self.normal(d) * self.offset if self.offset else p

    def lifted(self, offset):
        return Surf(self.radius, self.offset + offset)


SHELL, SMOOTH, LINER = Surf(r_shell), Surf(r_smooth), Surf(r_liner)

# ------------------------------------------------------------------------------------------------ directions and curves
# Triangulation happens in a disk: distance from the centre = angle from straight up, so the whole open shell unrolls once.


def to_uv(d):
    t = np.arccos(np.clip(d[..., 1], -1, 1))
    g = azimuth(d)
    return np.stack([t * np.sin(g), t * np.cos(g)], -1)


def from_uv(q):
    t = np.hypot(q[..., 0], q[..., 1])
    g = np.arctan2(q[..., 0], q[..., 1])
    return np.stack([np.sin(t) * np.sin(g), np.cos(t), np.sin(t) * np.cos(g)], -1)


def bisect(f, lo, hi, n=46):
    """f decreasing; vectorised."""
    lo, hi = np.array(lo, float), np.array(hi, float)
    for _ in range(n):
        m = (lo + hi) / 2
        up = f(m) > 0
        lo, hi = np.where(up, m, lo), np.where(up, hi, m)
    return (lo + hi) / 2


def at_height(g, y, radius=r_smooth):
    """Directions with azimuth g whose surface point has height y."""
    g, y = np.broadcast_arrays(np.asarray(g, float), np.asarray(y, float))

    def make(t):
        return np.stack([np.sin(t) * np.sin(g), np.cos(t), np.sin(t) * np.cos(g)], -1)
    return make(bisect(lambda t: C[1] + radius(make(t)) * np.cos(t) - y, np.zeros_like(g), np.full_like(g, D(158))))


def at_x(a, x, radius=r_smooth):
    """Directions in the plane at angle a over the crown (0 = ahead, 90 = up, 180 = back) whose surface point has that x."""
    a, x = np.broadcast_arrays(np.asarray(a, float), np.asarray(x, float))

    def make(b):
        return np.stack([np.sin(b), np.cos(b) * np.sin(a), np.cos(b) * np.cos(a)], -1)
    return make(bisect(lambda b: np.abs(x) - radius(make(b)) * np.sin(b), np.zeros_like(a), np.full_like(a, D(86))) * np.where(x < 0, -1, 1))


def at_side(z, y, s=1, radius=r_smooth):
    """Directions to surface points seen at (z, y) from the side s."""
    z, y = np.broadcast_arrays(np.asarray(z, float), np.asarray(y, float))
    r = np.hypot(z - C[2], y - C[1])
    a = np.arctan2(y - C[1], z - C[2])

    def make(b):
        return np.stack([np.sin(b) * s, np.cos(b) * np.sin(a), np.cos(b) * np.cos(a)], -1)
    return make(bisect(lambda b: radius(make(b)) * np.cos(b) - r, np.full_like(r, 0.0), np.full_like(r, D(90))))


def resample(d, surf, n, closed=True):
    """The same curve with n even steps along its real length."""
    p = surf.point(d)
    if closed:
        d, p = np.vstack([d, d[:1]]), np.vstack([p, p[:1]])
    s = np.append(0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1)))
    q = np.linspace(0, s[-1], n + 1)[:-1] if closed else np.linspace(0, s[-1], n)
    return unit(np.stack([np.interp(q, s, d[:, k]) for k in range(3)], -1))


def superloop(n, m):
    t = np.linspace(0, TAU, n, endpoint=False)
    c, s = np.cos(t), np.sin(t)
    return np.sign(c) * np.abs(c) ** (2 / m), np.sign(s) * np.abs(s) ** (2 / m)


# ------------------------------------------------------------------------------------------------ collecting geometry
PARTS = {'helmet': [], 'visor': []}
current = 'helmet'


def emit(finish, verts, faces, normals, tint=None):
    PARTS[current].append((np.asarray(verts, float), [tuple(int(i) for i in f) for f in faces], FINISH[finish][0],
                           np.broadcast_to(TINT[finish] if tint is None else tint, (len(verts), 3)), np.asarray(normals, float)))


def loft(finish, rows, hint, closed=True, tint=None, cap=False):
    """Quads between rows of equal length. hint = vectors (or one per row/column) the surface should face."""
    g = np.asarray(rows, float)
    r, c = g.shape[:2]
    dr = np.gradient(g, axis=0)
    dc = (np.roll(g, -1, 1) - np.roll(g, 1, 1)) if closed else np.gradient(g, axis=1)
    n = np.cross(dr, dc)
    ln = np.linalg.norm(n, axis=-1, keepdims=True)
    n = np.where(ln > 1e-14, n / np.maximum(ln, 1e-14), 0)
    flip = (n * np.broadcast_to(hint, n.shape)).sum() < 0
    if flip:
        n = -n
    faces = []
    tip = np.ptp(g, axis=1).max(-1) < 1e-9  # rows that are a single point
    for i in range(r - 1):
        for j in range(c if closed else c - 1):
            k = (j + 1) % c
            q = (i * c + j, (i + 1) * c + j, (i + 1) * c + k, i * c + k)
            if tip[i + 1]:
                q = (q[0], q[1], q[3])
            faces.append(q[::-1] if flip else q)
    emit(finish, g.reshape(-1, 3), faces, n.reshape(-1, 3), None if tint is None else np.repeat(np.asarray(tint), c, 0))


def inside(poly, q):
    x, y = q[:, 0], q[:, 1]
    ax, ay = poly[:, 0], poly[:, 1]
    bx, by = np.roll(ax, -1), np.roll(ay, -1)
    hit = np.zeros(len(q), bool)
    for x0, y0, x1, y1 in zip(ax, ay, bx, by):
        cross = (y0 > y) != (y1 > y)
        if cross.any():
            hit ^= cross & (x < (x1 - x0) * (y - y0) / ((y1 - y0) or 1e-30) + x0)
    return hit


def skin(surf, outline, regions, step, finish, rows=(), flip=False, normal_surf=None):
    """Triangulates surf inside outline. regions: [(closed curve, finish or None for a hole)], first match wins.
    rows: open curves the triangles must follow."""
    loops = [outline] + [r[0] for r in regions]
    pts, edges = [], []
    for k, l in enumerate(loops + list(rows)):
        b = len(pts)
        pts += list(to_uv(l))
        m = len(l)
        edges += [(b + i, b + (i + 1) % m) for i in range(m if k < len(loops) else m - 1)]
    fixed3 = surf.point(from_uv(np.array(pts)))
    ring = []
    dt = step / 0.155
    for i in range(int(D(150) / dt) + 1):
        t = i * dt
        n = max(1, round(TAU * math.sin(t) / dt)) if i else 1
        g = (np.arange(n) + (i % 2) * 0.5) / n * TAU
        ring += [(t * math.sin(a), t * math.cos(a)) for a in g]
    ring = np.array(ring)
    poly = [to_uv(l) for l in loops]
    ring = ring[inside(poly[0], ring)]
    p3 = surf.point(from_uv(ring))
    near = np.array([np.linalg.norm(fixed3 - p, axis=1).min() for p in p3])
    ring = ring[near > step * 0.52]
    vs = [Vector(p) for p in np.vstack([pts, ring])]
    out = delaunay_2d_cdt(vs, edges, [], 0, 1e-7)
    uv = np.array([tuple(v) for v in out[0]])
    tri = np.array([f for f in out[2] if len(f) == 3])
    mid = uv[tri].mean(1)
    keep = inside(poly[0], mid)
    label = np.full(len(tri), 0)
    for k in range(len(regions) - 1, -1, -1):
        label[inside(poly[k + 1], mid)] = k + 1
    d = from_uv(uv)
    v3, n3 = surf.point(d), (normal_surf or surf).normal(d)
    if flip:
        n3 = -n3
    for k in range(len(regions) + 1):
        name = finish if k == 0 else regions[k - 1][1]
        t = tri[keep & (label == k)]
        if name is None or not len(t):
            continue
        a = v3[t]
        out_n = np.cross(a[:, 1] - a[:, 0], a[:, 2] - a[:, 0])
        bad = (out_n * n3[t].sum(1)).sum(1) < 0
        t[bad] = t[bad][:, ::-1]
        used, inv = np.unique(t, return_inverse=True)
        emit(name, v3[used], inv.reshape(t.shape), n3[used])


def frame(d, surf):
    """Points, normals and the sideways direction (left of travel) along a closed curve."""
    p, n = surf.point(d), surf.normal(d)
    t = unit(np.roll(p, -1, 0) - np.roll(p, 1, 0))
    return p, n, unit(np.cross(n, t))


def piping(finish, d, surf, profile, hint=None, out=1):
    """Sweeps a profile [(sideways, up)] along a closed curve on surf."""
    p, n, s = frame(d, surf)
    rows = [p + s * a * out + n * b for a, b in profile]
    loft(finish, rows, n if hint is None else hint)
    return rows


# ------------------------------------------------------------------------------------------------ outlines
def port_loop(gm, top, bottom, lift, taper, m=3.1, radius=r_smooth, n=400):
    cx, cy = superloop(n, m)
    g = cx * gm
    k = (g / gm) ** 2
    mid, half = (top + bottom) / 2 + lift * k, (top - bottom) / 2 * (1 - taper * k)
    return at_height(g, mid + half * cy, radius)


N_PORT = 84
PORT = resample(port_loop(D(70), 0.0750, -0.0265, 0.0045, 0.22), SMOOTH, N_PORT)
PORT_IN = resample(port_loop(D(67), 0.0700, -0.0215, 0.0040, 0.22, radius=r_liner), LINER, N_PORT)


def edge_height(g):
    """Bottom edge: level under the cheeks so it stands, a little higher at the chin, rising to the back."""
    g = np.abs(g)
    return BASE + 0.0030 * (1 - sstep(D(0), D(40), g)) + 0.047 * sstep(D(98), D(178), g)


N_EDGE = 84
_g = np.linspace(-math.pi, math.pi, 720, endpoint=False)
EDGE = resample(at_height(_g, edge_height(_g), r_shell), SHELL, N_EDGE)
EDGE_UP = at_height(azimuth(EDGE), edge_height(azimuth(EDGE)) + 0.0070, r_shell)
EDGE_IN = at_height(azimuth(EDGE), edge_height(azimuth(EDGE)) + 0.0125, r_liner)


def stripe(x0, x1, a0, a1, taper=0.0, n=32, radius=r_smooth):
    """A strip over the crown between two distances from the centre line."""
    a = np.linspace(a0, a1, n)
    k = 1 - taper * sstep(D(70), D(165), a)
    return np.vstack([at_x(a, x0 * k, radius), at_x(a[::-1], x1 * k[::-1], radius)])


def band(g0, low, high, radius=r_smooth, n=66):
    """A strip round the back from azimuth g0 to 360 - g0, between two heights given as functions of the azimuth."""
    g = np.linspace(g0, TAU - g0, n)
    m = np.minimum(g, TAU - g)
    return np.vstack([at_height(g, low(m), radius), at_height(g[::-1], high(m)[::-1], radius)])


class Patch:
    """Flat local coordinates (a = along the surface to the wearer's left, b = up) around a point of a surface."""

    def __init__(self, surf, g, y, turn=0.0):
        self.surf, self.g, self.y, self.turn = surf, g, y, turn
        d = at_height(g, y, surf.radius)[None]
        p, n = surf.point(d)[0], surf.normal(d)[0]
        self.n, self.rh, self.k = n, math.hypot(p[0] - C[0], p[2] - C[2]), math.sqrt(1 - n[1] ** 2)

    def __call__(self, a, b):
        a, b = np.asarray(a, float), np.asarray(b, float)
        c, s = math.cos(self.turn), math.sin(self.turn)
        return at_height(self.g + (a * c - b * s) / self.rh, self.y + (a * s + b * c) * self.k, self.surf.radius)

    def loop(self, w, h, m, n, scale=1.0):
        x, y = superloop(n, m)
        return self(x * w * scale, y * h * scale)


# paint: a stripe pair over the crown onto the spoiler, and a band that grows out of the side vents and wraps the back
PAINT = []
for s in (1, -1):
    for x0, x1, f in ((0.0065, 0.0305, 'red'), (0.0338, 0.0359, 'silver')):
        PAINT.append((stripe(x0 * s, x1 * s, D(12), TAIL + D(0.2), 0.16), f))


def belt(g):
    return -0.0560 + 0.0360 * sstep(D(58), D(172), g)


def belt_half(g):
    return 0.0125 * sstep(D(44), D(112), g) + 0.0004


PAINT.append((band(D(50), lambda g: belt(g) - belt_half(g), lambda g: belt(g) + belt_half(g)), 'red'))
PAINT.append((band(D(54), lambda g: belt(g) + belt_half(g) + 0.0032, lambda g: belt(g) + belt_half(g) + 0.0034 + 0.0019 * sstep(D(54), D(68), g)), 'silver'))

# vents: azimuth, height, turn, half width, half height, squareness, depth, segments
VENTS = [(Patch(SHELL, 0, -0.0635), 0.0300, 0.0090, 4.2, 0.0090, 44, 'mesh')]
for s in (1, -1):
    VENTS.append((Patch(SHELL, D(36.5) * s, -0.0605, D(9) * s), 0.0150, 0.0052, 3.2, 0.0080, 26, 'fin'))
    VENTS.append((Patch(SHELL, D(28) * s, 0.1060, D(-19) * s), 0.0140, 0.0036, 3.0, 0.0060, 22, ''))
    VENTS.append((Patch(SHELL, math.pi - D(9.6) * s, 0.0640, D(4) * s), 0.0150, 0.0044, 3.2, 0.0070, 24, 'fin'))
VENT_LOOPS = [p.loop(w, h, m, n) for p, w, h, m, _, n, _ in VENTS]

# ------------------------------------------------------------------------------------------------ helmet: shell and edges
ROWS = []
for e in LIP_ROWS:
    g = np.linspace(D(-86), D(86), 46)
    ROWS.append(at_height(g, visor_bottom(g) + e))
for e in (-D(5), -D(1.6), 0, 0.28 * TAIL_DROP, 0.5 * TAIL_DROP, 0.72 * TAIL_DROP, TAIL_DROP):
    x = np.linspace(-0.064, 0.064, 21)
    ROWS.append(at_x(TAIL - D(5) * (x / 0.05) ** 2 + e, x))
skin(SHELL, EDGE_UP, [(PORT, None)] + [(l, None) for l in VENT_LOOPS] + PAINT, 0.0138, 'black', rows=ROWS)


def bar(finish, pts, side, up, w, h):
    """A thin strip with a raised middle along pts."""
    rows = [pts - side * w - up * h, pts - side * w * 0.6, pts + side * w * 0.6, pts + side * w - up * h]
    loft(finish, rows, up, closed=False)


def vent(patch, w, h, m, depth, n, kind, loop):
    surf = patch.surf
    p, nn, s = frame(loop, surf)
    c = p.mean(0)
    out = np.sign((s * (p - c)).sum())
    big = kind == 'mesh'
    e = 1.5 if big else 1.0
    piping('steel' if big else 'satin', loop, surf, [(0.0016 * e, -0.0004), (0.0011 * e, 0.0007 * e), (-0.0003, 0.0007 * e), (-0.0009 * e, -0.0010)], out=out)
    rim = p - s * out * 0.0008 * e - nn * 0.0008
    deep = c + (p - c) * 0.86 - patch.n * depth
    loft('void', [rim, deep], c - p)
    loft('void', [deep, np.repeat((c - patch.n * depth)[None], n, 0)], patch.n)
    if kind == 'fin':
        a = np.linspace(-w * 0.97, w * 0.97, 5)
        d = patch(a, a * 0)
        bar('satin', surf.point(d) - surf.normal(d) * 0.0016, np.array([0, 1.0, 0]), surf.normal(d), 0.0009, 0.004)
    if big:
        for t in (1, -1):
            for o in np.arange(-w - h, w + h + 1e-6, 0.0062):
                k = np.linspace(-h, h, 40)
                a = o + k * t
                ok = np.abs(a / w) ** m + np.abs(k / h) ** m < 1
                if ok.sum() < 4:
                    continue
                k = np.linspace(k[ok][0], k[ok][-1], 3)
                d = patch(o + k * t, k)
                bar('mesh', surf.point(d) - surf.normal(d) * (0.0020 + 0.0005 * t), unit(np.array([1.0, -t, 0.0])), surf.normal(d), 0.00075, 0.0008)


for v, l in zip(VENTS, VENT_LOOPS):
    vent(*v, l)

# eye port: rubber gasket, then the padded wall down to the liner
p, n, s = frame(PORT, SMOOTH)
centre = np.array([0, 0.02, 0.10])
out = np.sign((s * (p - centre)).sum())
piping('rubber', PORT, SMOOTH, [(0.0036, -0.0006), (0.0030, 0.0015), (0.0004, 0.0023), (-0.0024, 0.0010), (-0.0030, -0.0065)], out=out)
a = p - s * out * 0.0026 - n * 0.0060
b = LINER.point(PORT_IN)
into = unit(centre + [0, 0, -0.03] - p)
loft('pad', [a + (b - a) * k + into * 0.0055 * math.sin(math.pi * k) ** 0.7 for k in np.linspace(0, 1, 5)], into)

# bottom edge: satin trim that wraps the shell, then the neck roll
p, n, s = frame(EDGE, SHELL)
up = np.sign(s[:, 1].sum())
trim = piping('satin', EDGE, SHELL, [(0.0102, -0.0010), (0.0099, 0.0013), (0.0010, 0.0020), (-0.0026, 0.0006), (-0.0032, -0.0022), (-0.0010, -0.0100)], out=up,
              hint=n * 0.6 - [0, 0.4, 0])
BASE_Y = float(min(r[:, 1].min() for r in trim))
b = LINER.point(EDGE_IN)
a = trim[-1]
loft('pad_dark', [a + (b - a) * k + np.array([0, -0.0075, 0]) * math.sin(math.pi * k) ** 0.8 for k in np.linspace(0, 1, 5)], [0, -1, 0])

# liner: quilted panels with dark seams
SEAMS = [(stripe(s * (SEAM_X - 0.0014), s * (SEAM_X + 0.0014), D(16), D(204), n=22, radius=r_liner), 'pad_dark') for s in (1, -1)]
SEAMS.append((band(D(84), lambda g: g * 0 + SEAM_Y - 0.0014, lambda g: g * 0 + SEAM_Y + 0.0014, r_liner, 32), 'pad_dark'))
skin(LINER, EDGE_IN, [(PORT_IN, None)] + SEAMS, 0.0235, 'pad', flip=True)


def pod(finish, patch, w, h, m, n, profile, sign=1, tints=None):
    """A raised pad: rows of shrinking outlines at given heights above the surface."""
    rows = []
    for scale, up in profile:
        d = patch.loop(w, h, m, n, scale)
        rows.append(patch.surf.point(d) + patch.surf.normal(d) * up * sign)
    loft(finish, rows, patch.n * sign, tint=tints)


for s in (1, -1):
    cheek = Patch(LINER, D(66) * s, -0.0485, D(3) * s)
    pod('piping', cheek, 0.0480, 0.0290, 2.8, 30, [(1.03, -0.001), (1.0, 0.0022), (0.96, 0.0010)], -1)
    pod('pad', cheek, 0.0480, 0.0290, 2.8, 30, [(0.97, -0.001), (0.95, 0.0045), (0.82, 0.0078), (0.50, 0.0090), (0.0, 0.0092)], -1)

# chin strap under the jaw, with a pair of D-rings on the wearer's left
t = np.linspace(-1, 1, 15)
path = np.stack([0.0790 * t, -0.0976 + 0.0471 * np.abs(t) ** 2.4, 0.0580 - 0.0240 * np.abs(t) ** 1.5], -1)
along = unit(np.gradient(path, axis=0))
across = unit(np.cross(along, np.cross([[0, 0, 1.0]], along)))
across = unit(np.array([[0, 0, 1.0]]) - along * along[:, 2:3])
face = np.cross(across, along)
face *= np.sign(-face[7, 1])
cx, cy = superloop(8, 5)
rows = [path[i] + across[i] * cx[:, None] * 0.0098 + face[i] * cy[:, None] * 0.0011 for i in range(len(t))]
loft('strap', rows, np.stack([across[i] * cx[:, None] * 0.2 + face[i] * cy[:, None] for i in range(len(t))]))
for i, off in ((10, 0.0026), (11, 0.0032)):
    q = np.linspace(0, TAU, 15, endpoint=False)
    x, y = np.maximum(np.cos(q), -0.45) * 0.0125, np.sin(q) * 0.0135
    ring = path[i] + face[i] * off + along[i] * x[:, None] + across[i] * y[:, None]
    tan = unit(np.roll(ring, -1, 0) - np.roll(ring, 1, 0))
    side = np.cross(tan, face[i])
    tube = [ring + (side * math.cos(v) + face[i] * math.sin(v)) * 0.0014 for v in np.linspace(0, TAU, 6)]
    loft('silver', tube, np.stack([r - ring for r in tube]))

# ------------------------------------------------------------------------------------------------ visor
current = 'visor'
GAP, THICK = 0.0030, 0.0018


def visor_loop():
    g = np.linspace(D(-88), D(88), 260)
    t = np.linspace(D(88), D(-88), 60)
    top, low = at_height(g[::-1], visor_top(g)), at_height(g, visor_bottom(g))
    back = [at_side(C[2] - HUB * np.cos(t), C[1] + HUB * np.sin(t), s) for s in (1, -1)]
    return np.vstack([low, back[0][::-1], top, back[1]])


VISOR = resample(visor_loop(), SMOOTH, 112)
LENS_IN, LENS_OUT = SMOOTH.lifted(GAP), SMOOTH.lifted(GAP + THICK)
skin(LENS_IN, VISOR, [], 0.017, 'lens', flip=True)
skin(LENS_OUT, VISOR, [], 0.017, 'lens')
p, n, s = frame(VISOR, LENS_OUT)
vo = np.sign((s * (p - [0, C[1], 0.05])).sum())
piping('satin', VISOR, LENS_OUT, [(-0.0026, -0.0002), (-0.0018, 0.0007), (0.0008, 0.0003), (0.0008, -0.0019), (-0.0024, -0.0020)], out=vo)
pod('satin', Patch(LENS_OUT, 0, float(visor_bottom(0.0)) + 0.0042), 0.0120, 0.0034, 3.5, 20, [(1.1, -0.001), (1.0, 0.0030), (0.86, 0.0044), (0.0, 0.0040)])


def lathe(finish, profile, s, n=32, x0=0.0):
    """Revolves [(radius, height)] around the hinge axis on side s."""
    t = np.linspace(0, TAU, n, endpoint=False)
    rows = [np.stack([np.full(n, s * (x0 + h)), C[1] + r * np.sin(t), C[2] + r * np.cos(t)], -1) for r, h in profile]
    loft(finish, rows, [s, 0, 0])


XH = W + GAP + THICK
for s in (1, -1):
    lathe('satin', [(0.0256, -0.0036), (0.0256, 0.0006)], s, 36, XH)
    lathe('silver', [(0.0256, 0.0004), (0.0251, 0.0018), (0.0238, 0.0023), (0.0228, 0.0016)], s, 36, XH)
    lathe('satin', [(0.0229, 0.0012), (0.0205, 0.0020), (0.0130, 0.0024), (0.0108, 0.0012)], s, 32, XH)
    lathe('steel', [(0.0096, 0.0006), (0.0094, 0.0026), (0.0080, 0.0034), (0.0, 0.0037)], s, 22, XH)
    q = D(35)
    u, v = np.array([0, math.cos(q), math.sin(q)]) * 0.0078, np.array([0, -math.sin(q), math.cos(q)]) * 0.0012
    o = np.array([s * (XH + 0.0040), C[1], C[2]])
    f = (0, 1, 2, 3)
    emit('void', [o - u - v, o + u - v, o + u + v, o - u + v], [f if s * np.cross(2 * u, 2 * v)[0] > 0 else f[::-1]], [[s, 0, 0]] * 4)


# ------------------------------------------------------------------------------------------------ Blender meshes
for obj in list(bpy.context.scene.objects):
    bpy.data.objects.remove(obj, do_unlink=True)


def make_material(name, metal, rough, coat, alpha):
    m = bpy.data.materials.new(name)
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (1, 1, 1, 1)
    b.inputs['Metallic'].default_value = metal
    b.inputs['Roughness'].default_value = rough
    if coat:
        b.inputs['Coat Weight'].default_value = coat
        b.inputs['Coat Roughness'].default_value = 0.04
    else:
        b.inputs['Coat Roughness'].default_value = 0.0
    if alpha < 1:
        b.inputs['Alpha'].default_value = alpha
        b.inputs['Specular IOR Level'].default_value = 0.499  # off its default, or the exporter skips the IOR
        b.inputs['IOR'].default_value = 2.2  # blending dims reflections with the rest of the glass: make up for it
        m.surface_render_method = 'BLENDED'
    m.use_backface_culling = True
    return m


def gather(name, skip=()):
    vs, fs, b = [], [], 0
    for v, f, mat, _, _ in PARTS[name]:
        if mat in skip:
            continue
        vs += [Vector(q) for q in v]
        fs += [tuple(b + i for i in t) for t in f]
        b += len(v)
    return vs, fs


def occlusion(name):
    """How open each vertex is to the light: the app renders without shadows, so vents and padding need it baked."""
    vs, fs = gather('helmet')
    if name == 'visor':
        a, b = gather('visor', ('gear_visor',))
        fs += [tuple(len(vs) + i for i in f) for f in b]
        vs += a
    tree = BVHTree.FromPolygons(vs, fs)
    rays = []
    for i in range(48):
        u, a = (i + 0.5) / 48, TAU * i * 0.618034
        rays.append((math.sqrt(u) * math.cos(a), math.sqrt(u) * math.sin(a), math.sqrt(1 - u)))
    out = []
    for v, _, mat, _, nn in PARTS[name]:
        for p, n in zip(v, nn):
            if mat == 'gear_visor':
                out.append(1.0)
                continue
            n = Vector(n)
            if n.length < 0.5:
                n = Vector(p).normalized()
            t = n.orthogonal().normalized()
            b = n.cross(t)
            o = Vector(p) + n * 0.0012
            occ = 0.0
            for x, y, z in rays:
                h = tree.ray_cast(o, t * x + b * y + n * z, 0.22)
                if h[0] is not None:
                    occ += 1 - 0.7 * (h[3] / 0.22) ** 0.5
            out.append(1 - occ / len(rays))
    return np.array(out)


MATS = {k: make_material(k, *v) for k, v in MATERIALS.items()}
TO_BL = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], float)  # row vectors: (x, y, z) -> (x, -z, y)


def lens_alpha(v):
    """Share of the material's alpha: clear in front of the eyes, a tinted band along the top, dark arms at the hinges."""
    g, y = np.abs(np.arctan2(v[:, 0], v[:, 2] - C[2])), v[:, 1]
    top = sstep(visor_top(g) - 0.026, visor_top(g) - 0.004, y) * 0.30
    return np.clip(0.36 + top + 0.64 * sstep(D(66), D(82), g), 0, 1)[:, None]


def build(name, origin):
    verts, faces, slots, tints, normals, used, b = [], [], [], [], [], [], 0
    for v, f, mat, t, n in PARTS[name]:
        if mat not in used:
            used.append(mat)
        verts.append((v - origin) @ TO_BL)
        normals.append(n @ TO_BL)
        tints.append(t)
        faces += [tuple(b + i for i in q) for q in f]
        slots += [used.index(mat)] * len(f)
        b += len(v)
    verts, normals, tints = np.vstack(verts), np.vstack(normals), np.vstack(tints)
    ao = occlusion(name)
    k = 0.10 + 0.90 * np.clip(ao * 1.12, 0, 1) ** 1.3
    paint = np.concatenate([np.full(len(v), m in ('gear_shell', 'gear_red')) for v, _, m, _, _ in PARTS[name]])
    k = np.where(paint, 0.82 + 0.18 * k, k)[:, None]  # gloss paint shows its own reflections, dark corners only look dirty
    alpha = np.vstack([np.full((len(v), 1), 1.0) if m != 'gear_visor' else lens_alpha(v) for v, _, m, _, _ in PARTS[name]])
    me = bpy.data.meshes.new(name + '_geo')
    me.from_pydata(verts.tolist(), [], faces)
    for m in used:
        me.materials.append(MATS[m])
    me.polygons.foreach_set('material_index', slots)
    me.polygons.foreach_set('use_smooth', [True] * len(faces))
    attr = me.color_attributes.new('Color', 'BYTE_COLOR', 'POINT')
    attr.data.foreach_set('color', np.hstack([tints * k, alpha]).ravel())
    me.color_attributes.active_color = attr
    me.color_attributes.render_color_index = 0
    me.update()
    me.normals_split_custom_set_from_vertices(normals.tolist())
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    return o


helmet = build('helmet', np.zeros(3))
visor = build('visor', C)
visor.parent = helmet
visor.location = C @ TO_BL

# ------------------------------------------------------------------------------------------------ extras and checks
OPEN = -60
vs, fs = gather('helmet')
shell_tree = BVHTree.FromPolygons(vs, fs)
vv, vf = gather('visor')
hit = []
for a in range(0, OPEN - 1, -2):
    m = Matrix.Translation(Vector(C)) @ Matrix.Rotation(D(a), 4, 'X') @ Matrix.Translation(-Vector(C))
    moved = [m @ v for v in vv]
    n = len(shell_tree.overlap(BVHTree.FromPolygons(moved, vf)))
    if n:
        hit.append((a, n))
low = min((m @ Vector(q)).y for q in PARTS['visor'][1][0] if abs(q[0]) < 0.03)


def grip(s):
    d = at_height(np.array([D(88) * s]), np.array([-0.072]), r_shell)
    return [round(float(c), 4) for c in SHELL.point(d)[0]]


helmet['baseY'] = round(BASE_Y, 4)
helmet['gripL'], helmet['gripR'] = grip(1), grip(-1)
visor['openDeg'] = OPEN

bpy.ops.export_scene.gltf(
    filepath=OUT_GLB, export_format='GLB', export_yup=True, export_apply=False, export_extras=True, export_animations=False,
    export_skins=False, export_morph=False, export_texcoords=False, export_normals=True, export_vertex_color='ACTIVE',
    export_all_vertex_colors=False, export_cameras=False, export_lights=False,
)
tris = {k: sum(len(f) - 2 for p in v for f in p[1]) for k, v in PARTS.items()}
by = {}
for v in PARTS.values():
    for p in v:
        by[p[2]] = by.get(p[2], 0) + sum(len(f) - 2 for f in p[1])
box = np.vstack([p[0] for v in PARTS.values() for p in v])
print('HELMET GLB', OUT_GLB, os.path.getsize(OUT_GLB), 'bytes')
print('HELMET TRIS', sum(tris.values()), tris, by)
print('HELMET CALLS', len(helmet.data.materials) + len(visor.data.materials))
print('HELMET SIZE', (box.max(0) - box.min(0)).round(4), 'min', box.min(0).round(4), 'max', box.max(0).round(4))
print('HELMET EXTRAS', dict(baseY=helmet['baseY'], gripL=list(helmet['gripL']), gripR=list(helmet['gripR']), openDeg=OPEN))
print('HELMET VISOR', 'clear' if not hit else f'touches {hit}', 'open edge y', round(low, 4))
