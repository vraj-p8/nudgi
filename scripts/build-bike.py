# Builds the buddy's motorcycle and exports src/renderer/shared/avatars/models/bike.glb: a blacked-out American roadster at real
# size, without any maker's marks. Node names, axes and positions follow docs/BIKE-ENTRANCE.md.
#
#   "C:\Program Files\Blender Foundation\Blender 5.2\blender.exe" --background --factory-startup --python scripts/build-bike.py
#
# Everything is authored in the contract's own space, in metres: x = rider's left, y = up, z = forward. Geometry is collected as
# closed shells (see emit) and only turned into Blender meshes at the end, one per moving part, after dropping faces that can
# never be seen (see cull). Colour is a per-vertex tint times baked ambient occlusion, because the app renders without shadows.
# The only textures are small painted reflections (see reflection_map), generated here as well.
import array
import bpy
import json
import math
import os
import random
import struct
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree
from mathutils.geometry import tessellate_polygon

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
OUT_GLB = os.environ.get('NUDGI_BIKE_GLB_OUT', os.path.join(ROOT, 'src', 'renderer', 'shared', 'avatars', 'models', 'bike.glb'))
OUT_BLEND = os.environ.get('NUDGI_BIKE_BLEND_OUT')
FAST = bool(os.environ.get('NUDGI_BIKE_FAST'))  # skips the occlusion bake while iterating

TAU = math.pi * 2
D = math.radians
X, Y, Z = Vector((1, 0, 0)), Vector((0, 1, 0)), Vector((0, 0, 1))
SIDES = (1, -1)  # left, right


def vec(*p):
    return Vector(p)


def lerp(a, b, t):
    return a + (b - a) * t


def smooth(t):
    t = min(max(t, 0.0), 1.0)
    return t * t * (3 - 2 * t)


# ------------------------------------------------------------------------------------------------ finishes
def linear(h):
    h = h.lstrip('#')
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(((v + 0.055) / 1.055) ** 2.4 if v > 0.04045 else v / 12.92 for v in c)


# material: metallic, roughness, clearcoat, emission colour, alpha, shine = contrast, softness and mean level of the reflection map.
# The app's studio is dark on the viewer's side, where polished metal turns black and black paint turns into a hole. So these
# finishes carry a small painted studio reflection (see reflection_map) as base colour, under the live highlights.
MATERIALS = {
    'bike_chrome': dict(metal=0.30, rough=0.10, shine=(1.0, 1.0, 0.60)),
    'bike_alu': dict(metal=0.30, rough=0.30, shine=(0.60, 2.4, 0.80)),
    'bike_paint': dict(metal=0.30, rough=0.34, coat=1.0, shine=(0.75, 2.2, 0.62)),
    'bike_satin': dict(metal=0.20, rough=0.40, shine=(0.95, 3.4, 0.62)),
    'bike_rubber': dict(metal=0.0, rough=0.72, shine=(0.60, 5.0, 0.66)),
    'bike_leather': dict(metal=0.0, rough=0.46, shine=(0.7, 4.0, 0.62)),
    'bike_glass': dict(metal=0.0, rough=0.04, coat=1.0, alpha=0.18),
    'bike_headlight': dict(metal=0.0, rough=0.2, emit='#FFF1D0', strength=1.0),
    'bike_taillight': dict(metal=0.0, rough=0.15, coat=1.0, emit='#C00D0D', strength=0.9),
}
# finish used by the modelling code: material + vertex tint. Blacks are never pure, or the bike drowns on a dark desktop.
FINISH = {
    'chrome': ('bike_chrome', '#FFFFFF'),
    'mirror': ('bike_chrome', '#A9B2BC'),
    'alu': ('bike_alu', '#F1F3F6'),          # machined faces
    'steel': ('bike_alu', '#DDE1E6'),        # brake discs
    'red': ('bike_paint', '#CC0F1C'),
    'gloss': ('bike_paint', '#3C3D42'),
    'amber': ('bike_paint', '#FF7A12'),
    'satin': ('bike_satin', '#67696E'),      # cases, covers, brackets
    'frame': ('bike_satin', '#525458'),
    'pipe': ('bike_satin', '#5A5C61'),       # exhaust coating
    'fin': ('bike_satin', '#4C4E52'),
    'finedge': ('bike_satin', '#C9CED5'),
    'rim': ('bike_satin', '#54575D'),
    'hole': ('bike_satin', '#0B0B0D'),
    'rubber': ('bike_rubber', '#3E4045'),
    'tread': ('bike_rubber', '#484A4F'),
    'groove': ('bike_rubber', '#111214'),
    'plate': ('bike_rubber', '#F4F3EC'),
    'print': ('bike_rubber', '#101C3D'),
    'dial': ('bike_rubber', '#131417'),
    'leather': ('bike_leather', '#3D3C40'),
    'seam': ('bike_leather', '#1C1C1E'),
    'glass': ('bike_glass', '#DCE8F2'),
    'headlight': ('bike_headlight', '#FFF6E0'),
    'taillight': ('bike_taillight', '#A00808'),
}
TINT = {k: linear(v[1]) for k, v in FINISH.items()}

# ------------------------------------------------------------------------------------------------ collecting shells
PARTS = {}  # part name -> list of (verts, faces, material, tints per vertex)
NODE = {}   # part name -> Matrix (contract space) of its glTF node
current = 'body'


def part(name, matrix=None):
    """Select the moving part that following shells belong to."""
    global current
    current = name
    PARTS.setdefault(name, [])
    if matrix is not None:
        NODE[name] = matrix


def emit(finish, verts, faces, tints=None):
    """Add one closed shell. Winding is fixed here from its signed volume, so generators need not care."""
    vol = 0.0
    o = verts[0]
    for f in faces:
        a = verts[f[0]] - o
        for i in range(1, len(f) - 1):
            vol += a.dot((verts[f[i]] - o).cross(verts[f[i + 1]] - o))
    if vol < 0:
        faces = [tuple(reversed(f)) for f in faces]
    mat, _ = FINISH[finish]
    base = TINT[finish]
    PARTS[current].append((verts, faces, mat, [TINT[t] if t else base for t in tints] if tints else [base] * len(verts)))


def frame(at, axis, up=None):
    """Matrix with local Z along axis and local X as close to `up` as possible."""
    z = Vector(axis).normalized()
    u = Vector(up) if up is not None else (Y if abs(z.y) < 0.9 else Z)
    x = (u - z * u.dot(z)).normalized()
    y = z.cross(x)
    m = Matrix((x, y, z)).transposed().to_4x4()
    m.translation = Vector(at)
    return m


# ------------------------------------------------------------------------------------------------ outlines
def fillet(pts, r, seg=4, closed=False):
    """Round the corners of a polyline (2D or 3D) with true arcs. r is one radius or one per point."""
    out, n = [], len(pts)
    pts = [Vector(p) for p in pts]
    for i, p in enumerate(pts):
        ri = r[i] if isinstance(r, (list, tuple)) else r
        if ri <= 0 or (not closed and i in (0, n - 1)):
            out.append(p.copy())
            continue
        u, v = pts[i - 1] - p, pts[(i + 1) % n] - p
        lu, lv = u.length, v.length
        u, v = u / lu, v / lv
        ang = math.acos(max(-1, min(1, u.dot(v))))
        if ang > math.pi - 0.02:
            out.append(p.copy())
            continue
        d = min(ri / math.tan(ang / 2), lu * 0.49, lv * 0.49)
        c = p + (u + v).normalized() * (d / math.cos(ang / 2))
        a, b = p + u * d - c, p + v * d - c
        w = math.pi - ang
        for k in range(seg + 1):
            t = k / seg
            out.append(c + a * (math.sin((1 - t) * w) / math.sin(w)) + b * (math.sin(t * w) / math.sin(w)))
    return out


def circle(r, n, start=0.0):
    return [Vector((math.cos(start + TAU * i / n) * r, math.sin(start + TAU * i / n) * r)) for i in range(n)]


def rrect(w, h, r, seg=4):
    a, b = w / 2, h / 2
    return fillet([(a, -b), (a, b), (-a, b), (-a, -b)], r, seg, True)


def superellipse(w, h, p, n):
    out = []
    for i in range(n):
        t = TAU * i / n
        c, s = math.cos(t), math.sin(t)
        out.append(Vector((math.copysign(abs(c) ** (2 / p), c) * w / 2, math.copysign(abs(s) ** (2 / p), s) * h / 2)))
    return out


def spline(pts, n):
    """Centripetal-ish Catmull-Rom through pts, n samples, for organic side profiles and cables."""
    P = [Vector(p) for p in pts]
    P = [P[0] * 2 - P[1]] + P + [P[-1] * 2 - P[-2]]
    out, spans = [], len(P) - 3
    for k in range(n):
        t = k / (n - 1) * spans
        i = min(int(t), spans - 1)
        t -= i
        a, b, c, d = P[i:i + 4]
        out.append(0.5 * ((2 * b) + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3))
    return out


def curve1(keys, t):
    """Smooth 1D interpolation through sorted (t, value) keys (monotone cubic, so it never overshoots)."""
    n = len(keys)
    if t <= keys[0][0]:
        return keys[0][1]
    if t >= keys[-1][0]:
        return keys[-1][1]
    i = next(k for k in range(n - 1) if t <= keys[k + 1][0])
    s = [(keys[k + 1][1] - keys[k][1]) / (keys[k + 1][0] - keys[k][0]) for k in range(n - 1)]
    m = []
    for k in range(n):
        if k == 0:
            m.append(s[0])
        elif k == n - 1:
            m.append(s[-1])
        else:
            m.append(0 if s[k - 1] * s[k] <= 0 else 2 * s[k - 1] * s[k] / (s[k - 1] + s[k]))
    h = keys[i + 1][0] - keys[i][0]
    u = (t - keys[i][0]) / h
    return ((2 * u ** 3 - 3 * u * u + 1) * keys[i][1] + (u ** 3 - 2 * u * u + u) * h * m[i]
            + (-2 * u ** 3 + 3 * u * u) * keys[i + 1][1] + (u ** 3 - u * u) * h * m[i + 1])


def area2(outline):
    return sum(outline[i - 1][0] * outline[i][1] - outline[i][0] * outline[i - 1][1] for i in range(len(outline)))


def hull(circles, n=40):
    """Outline around circles (x, y, r): covers, chain cases and lugs are nearly all this shape."""
    pts = sorted({(round(x + math.cos(TAU * i / n) * r, 6), round(y + math.sin(TAU * i / n) * r, 6)) for x, y, r in circles for i in range(n)})
    half = []
    for seq in (pts, list(reversed(pts))):
        h = []
        for p in seq:
            while len(h) > 1 and (h[-1][0] - h[-2][0]) * (p[1] - h[-2][1]) - (h[-1][1] - h[-2][1]) * (p[0] - h[-2][0]) <= 1e-9:
                h.pop()
            h.append(p)
        half += h[:-1]
    return [Vector(p) for p in half]


def inset(outline, d):
    """Offset a closed 2D outline inward by d (mitred)."""
    n = len(outline)
    sgn = 1 if area2(outline) > 0 else -1
    out = []
    for i in range(n):
        a, p, b = outline[i - 1], outline[i], outline[(i + 1) % n]
        e0, e1 = (p - a).normalized(), (b - p).normalized()
        n0, n1 = Vector((-e0.y, e0.x)) * sgn, Vector((-e1.y, e1.x)) * sgn
        m = n0 + n1
        k = max(m.length_squared, 0.2)
        out.append(p + m * (2 * d / k))
    return out


# ------------------------------------------------------------------------------------------------ solids
def loft(finish, loops, closed=False, tints=None):
    """Skin equal-length closed loops; ends are capped unless the loops close on themselves."""
    n = len(loops[0])
    verts = [v for loop in loops for v in loop]
    faces = []
    m = len(loops)
    for k in range(m if closed else m - 1):
        a, b = k * n, ((k + 1) % m) * n
        for i in range(n):
            j = (i + 1) % n
            faces.append((a + i, a + j, b + j, b + i))
    tn = [t for t in tints for _ in range(n)] if tints else None
    if not closed:
        for base, flip in ((0, True), ((m - 1) * n, False)):
            c = sum((verts[base + i] for i in range(n)), Vector((0, 0, 0))) / n
            verts.append(c)
            if tn:
                tn.append(tints[0] if flip else tints[-1])
            for i in range(n):
                j = (i + 1) % n
                f = (base + i, base + j, len(verts) - 1)
                faces.append(tuple(reversed(f)) if flip else f)
    emit(finish, verts, faces, tn)


def lathe(finish, prof, at, axis, seg=32, up=None, closed=False):
    """Revolve (h, r[, finish]) around axis. Open profiles are closed onto the axis, so the result is always solid."""
    M = frame(at, axis, up)
    prof = list(prof)
    tints = [p[2] if len(p) > 2 else None for p in prof]
    verts, tn, rings, faces = [], [], [], []
    for p, t in zip(prof, tints):
        h, r = p[0], p[1]
        if r < 1e-6:
            rings.append((len(verts), True))
            verts.append(M @ Vector((0, 0, h)))
            tn.append(t)
        else:
            rings.append((len(verts), False))
            for i in range(seg):
                a = TAU * i / seg
                verts.append(M @ Vector((math.cos(a) * r, math.sin(a) * r, h)))
                tn.append(t)
    pairs = list(zip(rings, rings[1:])) + ([(rings[-1], rings[0])] if closed else [])
    for (a, pa), (b, pb) in pairs:
        for i in range(seg):
            j = (i + 1) % seg
            if pa and pb:
                continue
            if pa:
                faces.append((a, b + j, b + i))
            elif pb:
                faces.append((a + i, a + j, b))
            else:
                faces.append((a + i, a + j, b + j, b + i))
    if not closed:
        for (a, pole), p, t, flip in ((rings[0], prof[0], tints[0], True), (rings[-1], prof[-1], tints[-1], False)):
            if pole:
                continue
            c = len(verts)
            verts.append(M @ Vector((0, 0, p[0])))
            tn.append(t)
            for i in range(seg):
                f = (a + i, a + (i + 1) % seg, c)
                faces.append(tuple(reversed(f)) if flip else f)
    emit(finish, verts, faces, tn if any(tints) else None)


def rod(finish, a, b, r, seg=12, bevel=None, r2=None):
    """Straight cylinder (or cone) from a to b with chamfered ends."""
    a, b = Vector(a), Vector(b)
    L = (b - a).length
    r2 = r if r2 is None else r2
    c = min(r, r2, L) * 0.25 if bevel is None else bevel
    prof = [(0, r - c), (c, r), (L - c, r2), (L, r2 - c)] if c > 0 else [(0, r), (L, r2)]
    if L > r * 5 and r > 0.006:  # rings along the way: occlusion is baked per vertex and the ends are usually buried
        n = min(8, max(3, int(L / (r * 3))))
        mid = len(prof) // 2
        prof[mid:mid] = [(lerp(c, L - c, k / n), lerp(r, r2, k / n)) for k in range(1, n)]
    lathe(finish, prof, a, b - a, seg)


def path_frames(pts):
    """Rotation-minimising frames along a path."""
    n = len(pts)
    tan = [(pts[min(i + 1, n - 1)] - pts[max(i - 1, 0)]).normalized() for i in range(n)]
    ref = Y if abs(tan[0].y) < 0.9 else X
    nx = (ref - tan[0] * ref.dot(tan[0])).normalized()
    out = []
    for i in range(n):
        if i:
            q = tan[i - 1].rotation_difference(tan[i])
            nx = (q @ nx)
            nx = (nx - tan[i] * nx.dot(tan[i])).normalized()
        out.append((nx.copy(), tan[i].cross(nx), tan[i]))
    return out


def tube(finish, pts, r, seg=12, bend=0.0, bseg=6, bore=0.0, up=None, squash=1.0):
    """Round tube along a path. r may be a callable of 0..1 length. bore = wall thickness of a hollow far end."""
    P = fillet(pts, bend, bseg) if bend else [Vector(p) for p in pts]
    if bend and not callable(r):  # split long straights, see rod
        Q = [P[0]]
        for a, b in zip(P, P[1:]):
            n = min(6, max(1, round((b - a).length / (r * 5))))
            Q += [a.lerp(b, (k + 1) / n) for k in range(n)]
        P = Q
    fr = path_frames(P)
    acc = [0.0]
    for a, b in zip(P, P[1:]):
        acc.append(acc[-1] + (b - a).length)
    rad = [r(s / acc[-1]) if callable(r) else r for s in acc]

    def ring(i, rr, off=0.0):
        nx, ny, t = fr[i]
        return [P[i] + t * off + (nx * math.cos(TAU * k / seg) * squash + ny * math.sin(TAU * k / seg)) * rr for k in range(seg)]
    c = rad[0] * 0.2
    loops = [ring(0, rad[0] - c)] + [ring(0, rad[0], c)] + [ring(i, rad[i]) for i in range(1, len(P) - 1)]
    e = len(P) - 1
    if bore:
        loops += [ring(e, rad[e], -bore * 0.4), ring(e, rad[e] - bore * 0.3), ring(e, rad[e] - bore), ring(e, rad[e] - bore * 1.2, -0.004),
                  ring(e, rad[e] - bore * 1.3, -rad[e] * 2.2)]
    else:
        c = rad[e] * 0.2
        loops += [ring(e, rad[e], -c), ring(e, rad[e] - c)]
    loft(finish, loops)


def plate(finish, outline, t, M, bevel=0.0015, holes=(), bseg=1, edge=None):
    """Extrude a 2D outline (with holes) by t along local Z of M, with rounded rims. edge = other tint for the rim."""
    loops = [[Vector(p) for p in outline]]
    for h in holes:  # holes must wind against the outline for their walls to face the right way
        h = [Vector(p) for p in h]
        loops.append(list(reversed(h)) if (area2(h) > 0) == (area2(outline) > 0) else h)
    layers = []
    for k in range(bseg + 1):
        a = math.pi / 2 * k / bseg
        layers.append((bevel * (1 - math.cos(a)) if bseg > 1 else bevel * k, bevel * (1 - math.sin(a))))
    layers = [(z, ins) for z, ins in layers] + [(t - z, ins) for z, ins in reversed(layers)]
    if bevel <= 0:
        layers = [(0, 0), (t, 0)]
    verts, faces, tn = [], [], []
    start = []
    for li, (z, ins) in enumerate(layers):
        start.append([])
        for hi, loop in enumerate(loops):
            start[-1].append(len(verts))
            pts = inset(loop, ins if hi == 0 else -ins) if ins > 1e-7 else loop
            verts += [M @ Vector((p.x, p.y, z)) for p in pts]
            tn += [None if li in (0, len(layers) - 1) else edge] * len(loop)
    for la, lb in zip(start, start[1:]):
        for hi, loop in enumerate(loops):
            n = len(loop)
            a, b = la[hi], lb[hi]
            for i in range(n):
                j = (i + 1) % n
                f = (a + i, a + j, b + j, b + i)
                faces.append(f)
    flat = [[Vector((p.x, p.y, 0)) for p in loop] for loop in loops]
    ntri = tessellate_polygon(flat)
    area = area2(loops[0])
    pts2 = [p for loop in flat for p in loop]
    for tri in ntri:
        a, b, c = (pts2[i] for i in tri)
        s = (b - a).cross(c - a).z
        if abs(s) < 1e-14:
            continue
        top = tri if (s > 0) == (area > 0) else tuple(reversed(tri))
        last = start[-1][0]
        faces.append(tuple(last + i for i in top))
        faces.append(tuple(reversed(top)))
    emit(finish, verts, faces, tn if edge else None)


def rbox(finish, center, size, r=0.005, seg=2, rot=None):
    """Rounded box: three stacked rounded rectangles blended by a quarter arc. size is along local x, y, z."""
    sx, sy, sz = size
    if max(size) < 0.045:
        seg = 1
    r = min(r, sx * 0.49, sy * 0.49, sz * 0.49)
    M = Matrix.Translation(Vector(center)) @ (rot.to_4x4() if rot else Matrix.Identity(4))
    loops = []
    arcs = [(math.sin(math.pi / 2 * k / seg), math.cos(math.pi / 2 * k / seg)) for k in range(seg + 1)]
    for sgn, seq in ((-1, list(reversed(arcs))), (1, arcs)):
        for s, c in seq:
            ins = r * (1 - c)
            z = sgn * (sz / 2 - r + r * s)
            out = rrect(sx - 2 * ins, sy - 2 * ins, max(r - ins, r * 0.04), seg)
            loops.append([M @ Vector((p.x, p.y, z)) for p in out])
    loft(finish, loops)


def bolt(at, axis, r=0.005, h=0.004, finish='alu', seg=6):
    """Button-head cap bolt."""
    lathe(finish, [(-0.001, r), (h * 0.5, r), (h, r * 0.62)], Vector(at), Vector(axis).normalized(), seg)


def ball(finish, at, r, seg=12, squash=1.0, axis=Y):
    n = max(4, seg // 2)
    lathe(finish, [(-math.cos(math.pi * k / n) * r * squash, math.sin(math.pi * k / n) * r) for k in range(n + 1)], at, axis, seg)


def ring(finish, at, axis, R, r, seg=32, rseg=8):
    """Torus."""
    lathe(finish, [(math.sin(TAU * k / rseg) * r, R + math.cos(TAU * k / rseg) * r) for k in range(rseg)], at, axis, seg, closed=True)


def stack(finish, M, layers, seg=4):
    """Rounded rectangles (h, width along local x, depth along local y, corner radius) stacked along local Z."""
    loft(finish, [[M @ Vector((p.x, p.y, h)) for p in rrect(w, d, r, seg)] for h, w, d, r in layers])


def pillow(finish, outline, t, M, r, seg=4, bulge=0.0, back=0.004):
    """Cover with rounded rims whose face is arched from top to bottom, so one soft gradient runs along it."""
    ys = [p[1] for p in outline]
    mid, half = (max(ys) + min(ys)) / 2, (max(ys) - min(ys)) / 2
    layers = [(0, back), (back, 0)] + [(t - r + r * math.sin(math.pi / 2 * k / seg), r * (1 - math.cos(math.pi / 2 * k / seg))) for k in range(seg + 1)]
    loops = [[(p.x, p.y, z) for p in (inset(outline, i) if i > 0 else outline)] for z, i in layers]
    c = sum((Vector(p) for p in outline), Vector((0, 0))) / len(outline)
    last = inset(outline, r)
    for k in (0.75, 0.5, 0.25):
        loops.append([(*(c + (p - c) * k), t) for p in last])
    loft(finish, [[M @ Vector((x, y, z - bulge * ((y - mid) / half) ** 2 * (z / t))) for x, y, z in loop] for loop in loops])


def ribbon(finish, pts, normals, width, height, closed=False, sink=0.0015):
    """Thin raised strip lying on a surface: pinstripes, trims, straps."""
    n, loops = len(pts), []
    for i in range(n):
        a = pts[i - 1] if (i or closed) else pts[i]
        b = pts[(i + 1) % n] if (i < n - 1 or closed) else pts[i]
        t = (b - a).normalized()
        nn = normals[i].normalized()
        s = nn.cross(t).normalized() * (width / 2)
        e = s * 0.25
        loops.append([pts[i] - s - nn * sink, pts[i] + s - nn * sink, pts[i] + s + nn * height * 0.6, pts[i] + s - e + nn * height,
                      pts[i] - s + e + nn * height, pts[i] - s + nn * height * 0.6])
    loft(finish, loops, closed=closed)


# ------------------------------------------------------------------------------------------------ layout (contract)
RAKE = D(30)
R_FRONT, R_REAR = 0.331, 0.323
AXLE_F, AXLE_R = vec(0, R_FRONT, 1.075), vec(0, R_REAR, -0.44)
UP = vec(0, math.cos(RAKE), -math.sin(RAKE))   # steering axis
FWD = vec(0, math.sin(RAKE), math.cos(RAKE))   # square to it, forward
R3 = Matrix((X, UP, FWD)).transposed()         # rotation of parts that sit square on the fork
NECK = -0.064                                  # steering axis behind the fork legs: about 117 mm of trail
HEAD = AXLE_F + FWD * NECK + UP * 0.56
STEER = R3.to_4x4()
STEER.translation = HEAD
GRIP = vec(0.355, 1.030, 0.500)
GRIP_DIR = vec(0.93, -0.12, -0.35).normalized()
BOARD = vec(0.285, 0.305, 0.235)
SEAT = vec(0, 0.745, 0)
STAND = vec(0.118, 0.160, 0.405)
LEAN = 9.0
CRANK = vec(0, 0.330, 0.3745)
FORK_X = 0.088                                 # half the distance between the fork legs


def fork(x, up, fwd):
    """Point given along the steering axes, measured from the front axle."""
    return AXLE_F + vec(x, 0, 0) + UP * up + FWD * fwd


part('body', Matrix.Identity(4))
part('wheel_rear', Matrix.Translation(AXLE_R))
part('steer', STEER)
WF = STEER.copy()
WF.translation = AXLE_F
part('wheel_front', WF)
part('kickstand', Matrix.Translation(STAND))

# ------------------------------------------------------------------------------------------------ wheels
def tyre(A, R, rim, w, pitches):
    """Black-wall tyre. The tread is cut by slanted grooves of real depth, so they also notch the silhouette."""
    H = R - rim
    half = [  # x / w, height in the sidewall 0..1, groove depth weight
        (0.36, 0.00, 0), (0.43, 0.12, 0), (0.456, 0.17, 0), (0.452, 0.19, 0), (0.492, 0.40, 0), (0.497, 0.58, 0), (0.472, 0.745, 0.15),
        (0.430, 0.845, 1), (0.340, 0.925, 1), (0.200, 0.982, 1), (0.085, 0.999, 1), (0.050, 1.00, 0)]
    rows = [(x * w, h, g) for x, h, g in half] + [(-x * w, h, g) for x, h, g in reversed(half)]
    at = (0.0, 0.025, 0.125, 0.150, 0.580)
    n = len(at)
    cols = pitches * n
    verts, tints, faces = [], [], []
    for x, h, g in rows:
        for j in range(cols):
            p, q = divmod(j, n)
            cut = q in (1, 2)
            s = min(1.0, abs(x) / (0.46 * w))
            a = TAU * (p + at[q] + 1.05 * (1 - s) ** 1.4) / pitches
            r = rim + H * h - (0.0055 * g if cut else 0)
            verts.append(A + vec(x, math.cos(a) * r, math.sin(a) * r))
            tints.append('groove' if cut and g > 0.5 else None)
    m = len(rows)
    for i in range(m):
        for j in range(cols):
            a, b = i * cols + j, i * cols + (j + 1) % cols
            c, d = (i + 1) % m * cols + (j + 1) % cols, (i + 1) % m * cols + j
            faces.append((a, b, c, d))
    emit('tread', verts, faces, tints)


def wheel(A, R, rim, w, rw, hub, pitches):
    """Cast nine-spoke wheel: rim, tapering spokes with machined tips on both faces, hub."""
    tyre(A, R, rim, w, pitches)
    side = [(rw, rim + 0.0125), (rw + 0.003, rim + 0.0105), (rw + 0.0035, rim + 0.0055), (rw + 0.001, rim + 0.001), (rw - 0.006, rim - 0.004), (rw - 0.009, rim - 0.014), (rw - 0.015, rim - 0.022), (0.0, rim - 0.0245)]
    lathe('rim', side + [(-x, r) for x, r in reversed(side[:-1])], A, X, 52, closed=True)
    lathe('alu', [(rw + 0.0032, rim + 0.0062), (rw + 0.0040, rim + 0.0058), (rw + 0.0034, rim + 0.0040), (rw + 0.0026, rim + 0.0042)], A, X, 52, closed=True)
    lathe('alu', [(-rw - 0.0032, rim + 0.0062), (-rw - 0.0040, rim + 0.0058), (-rw - 0.0034, rim + 0.0040), (-rw - 0.0026, rim + 0.0042)], A, X, 52, closed=True)
    ri = rim - 0.022
    for i in range(9):
        a = TAU * i / 9
        u, v = vec(0, math.cos(a), math.sin(a)), vec(0, -math.sin(a), math.cos(a))
        loops = []
        for t, hw, hd in ((0.034, 0.0190, hub * 0.62), (0.062, 0.0140, hub * 0.52), (0.5 * ri, 0.0105, rw * 0.66), (0.80 * ri, 0.0092, rw * 0.56), (0.93 * ri, 0.0112, rw * 0.60), (ri + 0.002, 0.0150, rw * 0.66)):
            f = 0.48
            loops.append([A + u * t + v * y + X * x for x, y in ((hd, -hw * f), (hd, hw * f), (hd * 0.45, hw), (-hd * 0.45, hw), (-hd, hw * f), (-hd, -hw * f), (-hd * 0.45, -hw), (hd * 0.45, -hw))])
        loft('rim', loops)
        tip = [(0.66 * ri, -0.0020), (0.90 * ri, -0.0042), (ri - 0.005, -0.0080), (ri + 0.0060, -0.0135), (ri + 0.0060, 0.0135), (ri - 0.005, 0.0080), (0.90 * ri, 0.0042), (0.66 * ri, 0.0020)]
        for s in SIDES:
            def depth(t):
                k = (t - 0.80 * ri) / (0.20 * ri)
                return lerp(rw * 0.56, rw * 0.66, max(0, k)) if k > 0 else lerp(rw * 0.66, rw * 0.56, (t - 0.5 * ri) / (0.3 * ri))
            face = [A + u * t + v * y + X * s * (depth(t) + 0.0012) for t, y in tip]
            back = [p - X * s * 0.004 for p in face]
            loft('alu', [back, face])
    lathe('rim', [(-hub, 0), (-hub, 0.020), (-hub + 0.004, 0.024), (-hub * 0.72, 0.030), (-hub * 0.66, 0.046), (-hub * 0.5, 0.048), (0, 0.042), (hub * 0.5, 0.048), (hub * 0.66, 0.046), (hub * 0.72, 0.030), (hub - 0.004, 0.024), (hub, 0.020), (hub, 0)], A, X, 32)


def disc(A, x, r, s, inner=0.62, arms=5):
    """Drilled brake rotor with a carrier, on side s."""
    M = frame(A + vec(x - 0.0025, 0, 0), X, Y)
    holes = [[Vector((math.cos(TAU * i / 48), math.sin(TAU * i / 48))) * r * (inner + 0.030 * math.cos(TAU * i / 48 * arms * 2)) for i in range(48)]]
    for i in range(12):
        for k, q in enumerate((0.74, 0.83, 0.92)):
            a = TAU * (i + k * 0.30) / 12
            holes.append([Vector((math.cos(a) * r * q, math.sin(a) * r * q)) + c for c in circle(0.0042, 6)])
    plate('steel', circle(r, 56), 0.005, M, 0.0008, holes)
    star = []
    for i in range(60):
        a = TAU * i / 60
        star.append(Vector((math.cos(a), math.sin(a))) * r * (0.40 + (inner - 0.335) * smooth((math.cos(a * arms) + 0.35) * 1.2)))
    plate('satin', star, 0.008, frame(A + vec(x - 0.004, 0, 0), X, Y), 0.001)
    for i in range(arms):
        a = TAU * i / arms
        bolt(A + vec(x + s * 0.004, math.cos(a) * r * (inner + 0.02), math.sin(a) * r * (inner + 0.02)), X * s, 0.0062, 0.004)
        a += TAU / arms / 2
        bolt(A + vec(x + s * 0.004, math.cos(a) * r * 0.27, math.sin(a) * r * 0.27), X * s, 0.0050, 0.004)


part('wheel_front')
wheel(AXLE_F, R_FRONT, 0.2405, 0.104, 0.034, 0.050, 18)
disc(AXLE_F, 0.051, 0.147, 1)

part('wheel_rear')
wheel(AXLE_R, R_REAR, 0.2040, 0.150, 0.046, 0.066, 17)
disc(AXLE_R, 0.078, 0.130, 1, 0.56, 6)
# final drive pulley, right: toothed rim behind a ring of machined metal, five windows
PULLEY_R, BELT_X = 0.148, -0.096
gear = []
for i in range(60):
    for q, r in ((0.0, 0.0), (0.5, 0.004)):
        a = TAU * (i + q) / 60
        gear.append(Vector((math.cos(a), math.sin(a))) * (PULLEY_R - 0.006 + r))
windows = [fillet([Vector((math.cos(a + da), math.sin(a + da))) * r for da, r in ((-0.36, 0.056), (0.36, 0.056), (0.45, 0.112), (-0.45, 0.112))], 0.010, 3, True)
           for a in (TAU * i / 5 for i in range(5))]
plate('satin', gear, 0.026, frame(AXLE_R + vec(BELT_X - 0.013, 0, 0), X, Y), 0.001, windows)
lathe('alu', [(-0.001, 0.1300), (0.0016, 0.1295), (0.0016, 0.1205), (-0.001, 0.1200)], AXLE_R + vec(BELT_X - 0.0135, 0, 0), -X, 64, closed=True)
for i in range(20):
    a = TAU * i / 20
    bolt(AXLE_R + vec(BELT_X - 0.0145, math.cos(a) * 0.1250, math.sin(a) * 0.1250), -X, 0.0022, 0.0012, 'hole', 6)
for i in range(5):
    a = TAU * (i + 0.5) / 5
    bolt(AXLE_R + vec(BELT_X - 0.013, math.cos(a) * 0.040, math.sin(a) * 0.040), -X, 0.0065, 0.005)
rod('satin', AXLE_R - X * 0.05, AXLE_R - X * 0.116, 0.027, 24)
# ------------------------------------------------------------------------------------------------ fenders
class Fender:
    """Fender around an axle. Angles in degrees from straight ahead, going up and over.
    R(a) = crown radius, skirt(a) = radius of the lower edge, W(a) = half width, crown = corner radius, arch = extra height of the middle."""

    def __init__(self, at, R, skirt, W, crown, arch):
        self.at, self.R, self.skirt, self.W, self.crown, self.arch = at, R, skirt, W, crown, arch

    def section(self, a):
        """Outer half section from the lower edge to the crown centre as (x, r)."""
        R, q, w = curve1(self.R, a), curve1(self.skirt, a), curve1(self.W, a)
        c = min(self.crown, (R - q) * 0.85, w * 0.9)
        lo = R - c - self.arch
        pts = [(w + 0.0010, q), (w + 0.0016, q + 0.003), (w, q + 0.007)]
        if lo - q > 0.012:
            pts += [(w, lerp(q + 0.007, lo, k / 2)) for k in (1, 2)]
        else:
            pts += [(w, lerp(q + 0.007, max(lo, q + 0.008), k / 2)) for k in (1, 2)]
        lo = pts[-1][1]
        for k in range(1, 9):  # one superellipse from the skirt to the crown line, so highlights run across without a crease
            t = math.pi / 2 * k / 8
            pts.append((w * math.cos(t) ** (2 / 2.5) if k < 8 else 0.0, lo + (R - lo) * math.sin(t) ** (2 / 2.5)))
        return pts

    def point(self, a, x, r):
        return self.at + vec(x, math.sin(D(a)) * r, math.cos(D(a)) * r)

    def side(self, a, r):
        """Half width of the outer surface at radius r."""
        s = self.section(a)
        for (x0, r0), (x1, r1) in zip(s, s[1:]):
            if r0 <= r <= r1 and r1 > r0:
                return lerp(x0, x1, (r - r0) / (r1 - r0))
        return s[0][0] if r < s[0][1] else 0.0

    def build(self, finish, a0, a1, n, t=0.0030):
        loops = []
        for i in range(n + 1):
            half = self.section(lerp(a0, a1, i / n))
            outer = half + [(-x, r) for x, r in reversed(half[:-1])]
            inner = []
            for k, (x, r) in enumerate(outer):
                p, q = outer[max(k - 1, 0)], outer[min(k + 1, len(outer) - 1)]
                d = math.hypot(q[0] - p[0], q[1] - p[1]) or 1
                inner.append((x - (q[1] - p[1]) / d * t, r + (q[0] - p[0]) / d * t))
            loops.append([self.point(lerp(a0, a1, i / n), x, r) for x, r in outer + inner[::-1]])
        loft(finish, loops)


part('steer')
FF = Fender(AXLE_F, R=[(78, 0.366), (100, 0.364), (140, 0.362), (168, 0.366)],
            skirt=[(78, 0.357), (83, 0.341), (90, 0.331), (100, 0.326), (140, 0.322), (160, 0.322), (166, 0.330), (168, 0.342)],
            W=[(78, 0.026), (80, 0.040), (84, 0.054), (92, 0.061), (160, 0.061), (165, 0.056), (168, 0.044)], crown=0.034, arch=0.008)
FF.build('red', 78, 168, 25)
# drilled fender brackets, one plate per side that carries the fender on the sliders
for s in SIDES:
    M = Matrix.Translation(fork(0.0585 * s - 0.0015, 0, 0)) @ Matrix((UP, FWD, X)).transposed().to_4x4()
    outline = fillet([(0.206, -0.044), (0.206, 0.046), (0.326, 0.044), (0.334, 0.0), (0.330, -0.046)], 0.006, 2, True)
    plate('red', outline, 0.003, M, 0.0006, [[Vector((u, f)) + c for c in circle(0.0062, 8)] for u in (0.234, 0.261, 0.288) for f in (-0.033, 0.034)])
    for f in (-0.036, 0.037):
        bolt(fork(0.060 * s, 0.215, f), X * s, 0.0060, 0.005)
    rbox('satin', fork(0.066 * s, 0.215, 0), (0.012, 0.016, 0.080), 0.004, 1, rot=R3)

part('body')
RF = Fender(AXLE_R, R=[(50, 0.402), (70, 0.408), (90, 0.411), (110, 0.400), (125, 0.386), (135, 0.374)],
            skirt=[(50, 0.375), (62, 0.350), (75, 0.326), (95, 0.308), (112, 0.302), (126, 0.312), (132, 0.328), (135, 0.346)],
            W=[(50, 0.094), (125, 0.096), (130, 0.094), (133, 0.086), (135, 0.070)], crown=0.052, arch=0.020)
RF.build('red', 50, 135, 26)
IF = Fender(AXLE_R, R=[(20, 0.350), (135, 0.350)], skirt=[(20, 0.318), (60, 0.290), (120, 0.300), (135, 0.320)], W=[(20, 0.088), (135, 0.088)], crown=0.04, arch=0.010)
IF.build('hole', 18, 124, 11)
# ------------------------------------------------------------------------------------------------ front end
part('steer')
for s in SIDES:
    x = FORK_X * s
    # black slider with axle boss, rubber gaiter, exposed chrome tube, cap
    lathe('satin', [(-0.036, 0), (-0.036, 0.012), (-0.032, 0.018), (-0.018, 0.0235), (0.015, 0.0265), (0.06, 0.0255), (0.10, 0.0245), (0.335, 0.0250), (0.338, 0.0275), (0.356, 0.0275), (0.360, 0.024)], fork(x, 0, 0), UP, 20)
    bel = [(0.350, 0.0285), (0.358, 0.0300)]
    for i in range(6):
        h = 0.362 + i * 0.0232
        k = 1 - 0.018 * i
        bel += [(h, 0.0262), (h + 0.0090, 0.0372 * k), (h + 0.0120, 0.0372 * k), (h + 0.0215, 0.0262)]
    lathe('rubber', bel + [(0.505, 0.0270), (0.512, 0.0270)], fork(x, 0, 0), UP, 20)
    rod('chrome', fork(x, 0.50, 0), fork(x, 0.742, 0), 0.0195, 24)
    lathe('satin', [(0.740, 0.0165), (0.746, 0.0175), (0.752, 0.0165), (0.753, 0)], fork(x, 0, 0), UP, 20)
    # axle nut, reflector, brake hose guide
    rod('satin', AXLE_F + X * s * 0.044, AXLE_F + X * s * (FORK_X + 0.026), 0.0125, 16)
    bolt(AXLE_F + X * s * (FORK_X + 0.025), X * s, 0.0165, 0.008, 'alu', 6)
    bolt(AXLE_F + X * s * (FORK_X + 0.032), X * s, 0.0075, 0.003, 'hole', 10)
    rbox('satin', fork(x + s * 0.0245, 0.150, 0), (0.008, 0.138, 0.030), 0.003, rot=R3)
    rbox('amber', fork(x + s * 0.0275, 0.150, 0), (0.007, 0.126, 0.021), 0.003, rot=R3)
tube('satin', [fork(-FORK_X, 0.030, -0.020), fork(-0.066, 0.030, -0.026)], 0.012, 8)

# caliper, left, behind the slider: two black halves round the rotor, polished oval cap
CAL = fork(0.051, 0.112, -0.094)
CR = R3 @ Matrix.Rotation(D(8), 3, 'X')
rbox('satin', CAL + X * 0.022, (0.034, 0.112, 0.062), 0.013, 3, rot=CR)
rbox('satin', CAL - X * 0.017, (0.022, 0.100, 0.052), 0.008, 2, rot=CR)
rbox('satin', CAL + CR @ vec(0.002, 0, -0.027), (0.030, 0.076, 0.016), 0.004, 1, rot=CR)
CM = Matrix.Translation(CAL + X * 0.0385) @ Matrix((CR @ Y, CR @ Z, X)).transposed().to_4x4()
oval = hull([(-0.016, 0.002, 0.0175), (0.016, 0.002, 0.0175)], 24)
plate('chrome', oval, 0.004, CM, 0.0012, [inset(oval, 0.0065)])
plate('satin', inset(oval, 0.006), 0.0025, CM, 0)
for u, f in ((0.046, -0.018), (-0.046, -0.018), (0.046, 0.018), (-0.044, 0.020)):
    bolt(CAL + CR @ vec(0.038, u, f), X, 0.0058, 0.004)
plate('satin', hull([(0.062, -0.028, 0.012), (0.165, -0.028, 0.012), (0.150, -0.064, 0.012), (0.080, -0.064, 0.012)], 20), 0.010, Matrix.Translation(fork(0.066, 0, 0)) @ Matrix((UP, FWD, X)).transposed().to_4x4(), 0.002)
for u in (0.078, 0.152):
    bolt(fork(0.076, u, -0.060), X, 0.0065, 0.005)

# steering stem and triple trees
rod('satin', fork(0, 0.500, NECK), fork(0, 0.735, NECK), 0.018, 20)
for u, t in ((0.505, 0.034), (0.716, 0.024)):
    M = Matrix((X, FWD, UP)).transposed().to_4x4()
    M.translation = fork(0, u, 0)
    plate('satin', hull([(FORK_X, 0, 0.031), (-FORK_X, 0, 0.031), (0.030, NECK, 0.030), (-0.030, NECK, 0.030)], 26), t, M, 0.004, bseg=2)
for s in SIDES:
    for f in (-0.012, 0.012):
        bolt(fork((FORK_X + 0.030) * s, 0.522, f), X * s, 0.0052, 0.004)

# headlight: black bucket, chrome trim ring, reflector with bulb shield, bulging lens
LAMP = vec(0, 0.947, 0.812)
lathe('satin', [(-0.098, 0), (-0.096, 0.020), (-0.084, 0.042), (-0.060, 0.061), (-0.030, 0.0715), (0.0, 0.0750), (0.006, 0.0750), (0.006, 0.0728), (-0.030, 0.0660), (-0.034, 0)], LAMP, Z, 36)
lathe('chrome', [(-0.004, 0.0735), (-0.003, 0.0800), (0.004, 0.0828), (0.013, 0.0822), (0.019, 0.0785), (0.020, 0.0740), (0.016, 0.0712), (0.006, 0.0712)], LAMP, Z, 36, closed=True)
lathe('chrome', [(0.0120, 0.0720), (0.0110, 0.0705), (0.000, 0.0600), (-0.012, 0.0440), (-0.019, 0.0280), (-0.022, 0.0140), (-0.022, 0), (-0.026, 0), (-0.026, 0.0300), (0.004, 0.0720)], LAMP, Z, 36, closed=True)
lathe('headlight', [(-0.020, 0.0), (-0.020, 0.0230), (-0.010, 0.0230), (0.000, 0.0170), (0.004, 0.0080), (0.005, 0)], LAMP, Z, 20)
lathe('glass', [(0.0130, 0), (0.0130, 0.0715), (0.0180, 0.0715), (0.0245, 0.0580), (0.0295, 0.0380), (0.0320, 0.0180), (0.0325, 0)], LAMP, Z, 36)
for s in SIDES:  # ears to the fork tubes
    rbox('satin', vec(0.080 * s, LAMP.y - 0.004, LAMP.z - 0.048), (0.010, 0.040, 0.075), 0.004, 1)
    bolt(vec(0.085 * s, LAMP.y - 0.002, LAMP.z - 0.022), X * s, 0.0075, 0.005)


def brow(u, k):
    """Visor over the lamp: an arched sheet that runs from the triple tree out over the trim ring."""
    a = D(lerp(-74, 74, u))
    z = lerp(0.688, 0.822, k)
    r = lerp(0.046, 0.0845, smooth(k * 1.9))
    return vec(math.sin(a) * r * lerp(1.55, 1.0, smooth(k * 1.5)), LAMP.y + math.cos(a) * r + 0.004 * math.sin(math.pi * k), z - 0.034 * k * (1 - math.cos(a)))


NU, NK = 18, 9
top = [[brow(i / NU, j / NK) for i in range(NU + 1)] for j in range(NK + 1)]
loops = []
for j in range(NK + 1):
    under = [p + vec(-p.x * 0.035, -0.0030, 0) for p in top[j]]
    loops.append(top[j] + under[::-1])
loft('gloss', loops)

# speedometer: black cup on the riser clamp, dial turned up to the rider
SN = vec(0, 0.44, -0.90).normalized()
SC = vec(0, 1.090, 0.712)
lathe('satin', [(-0.032, 0), (-0.032, 0.030), (-0.028, 0.0375), (-0.020, 0.0400), (0.016, 0.0425), (0.019, 0.0445), (0.026, 0.0445), (0.029, 0.0420), (0.029, 0.0385), (0.023, 0.0375), (0.0225, 0)], SC, SN, 32, X)
DM = frame(SC + SN * 0.0228, SN, Y)  # local X = 12 o'clock


def dial_point(deg, r, h=0.0006):
    """Clockwise from 12 o'clock as the rider reads it."""
    a = D(deg)
    return DM @ Vector((math.cos(a) * r, math.sin(a) * r * DIAL_SIGN, h))


DIAL_SIGN = 1 if (DM.to_3x3() @ Y).x < 0 else -1  # the rider looks forward, so his right is -x
lathe('dial', [(0, 0.0372), (0.0006, 0.0372), (0.0006, 0)], SC + SN * 0.0222, SN, 36, X)
for i in range(17):
    major = i % 2 == 0
    p, q = dial_point(-128 + i * 16, 0.0350), dial_point(-128 + i * 16, 0.0285 if major else 0.0315)
    ribbon('plate', [p, q], [SN, SN], 0.0018 if major else 0.0010, 0.0005, sink=0.0006)
rbox('plate', DM @ Vector((-0.014, 0, 0.0005)), (0.008, 0.022, 0.0006), 0.0002, 1, rot=DM.to_3x3())
rod('taillight', dial_point(-128 + 70, 0, 0.0022), dial_point(-128 + 70, 0.030, 0.0022), 0.0011, 5, 0.0)
lathe('satin', [(0.0, 0.0055), (0.0032, 0.0050), (0.0038, 0.0)], SC + SN * 0.0228, SN, 14)
lathe('glass', [(0.0262, 0), (0.0262, 0.0390), (0.0274, 0.0390), (0.0292, 0.0200), (0.0296, 0)], SC, SN, 28, X)
rbox('satin', vec(0, 1.052, 0.700), (0.072, 0.044, 0.034), 0.006, 2, rot=Matrix.Rotation(D(26), 3, 'X'))

# ------------------------------------------------------------------------------------------------ bars and controls
BAR = vec(0, 1.033, 0.676)
rbox('satin', BAR + Y * 0.008, (0.122, 0.034, 0.042), 0.010, 3, rot=Matrix.Rotation(D(-14), 3, 'X'))
for s in SIDES:
    def P(x, y, z):
        return vec(x * s, y, z)
    o, g = P(GRIP_DIR.x, GRIP_DIR.y, GRIP_DIR.z), P(GRIP.x, GRIP.y, GRIP.z)
    fw = (Z - o * Z.dot(o)).normalized()   # forward, square to the grip
    upw = fw.cross(o) if fw.cross(o).y > 0 else o.cross(fw)
    G3 = Matrix((o, upw, fw)).transposed()
    # riser and bar
    lathe('satin', [(0, 0.0185), (0.004, 0.0195), (0.040, 0.0170), (0.072, 0.0170)], P(0.042, 0.958, 0.668), vec(0, 1, 0.10), 18)
    for k in (-0.013, 0.013):
        bolt(P(0.046, 1.0545, 0.672 + k), vec(0, 1, -0.25), 0.0052, 0.005)
    inner = g - o * 0.118
    tube('gloss', [BAR, P(0.072, 1.033, 0.676), P(0.160, 1.064, 0.646), inner, g + o * 0.058], 0.0127, 13, bend=0.045, bseg=5)
    # grip: ribbed rubber with a closed end
    ribs = []
    for i in range(7):
        h = -0.052 + i * 0.0155
        ribs += [(h, 0.0166), (h + 0.0014, 0.0182), (h + 0.0120, 0.0182), (h + 0.0134, 0.0166)]
    lathe('rubber', [(-0.060, 0.0200), (-0.057, 0.0212), (-0.054, 0.0200)] + ribs + [(0.0575, 0.0180), (0.0615, 0.0170), (0.0635, 0.0130), (0.0640, 0)], g, o, 14)
    # switch housing with buttons, lever perch, lever
    H = frame(g - o * 0.081, o, upw)
    stack('satin', H, [(-0.0195, 0.038, 0.034, 0.013), (-0.016, 0.046, 0.041, 0.016), (0.0155, 0.046, 0.041, 0.016), (0.0195, 0.038, 0.034, 0.013)])
    for u, w in ((0.010, 'alu'), (-0.002, 'rubber'), (-0.013, 'rubber')):
        rbox(w, g - o * (0.081 - u * 0.6) + upw * (u * 0.9) - fw * 0.0215, (0.009, 0.008, 0.007), 0.002, 1, rot=G3)
    C = g - o * 0.113
    stack('satin', frame(C, o, upw), [(-0.0115, 0.030, 0.032, 0.010), (-0.009, 0.036, 0.038, 0.012), (0.009, 0.036, 0.038, 0.012), (0.0115, 0.030, 0.032, 0.010)])
    piv = C + fw * 0.036 + o * 0.006
    rbox('satin', C + fw * 0.024 + o * 0.003, (0.026, 0.020, 0.034), 0.006, 2, rot=G3)
    rod('satin', piv - upw * 0.012, piv + upw * 0.012, 0.010, 14)
    bolt(piv + upw * 0.011, upw, 0.0055, 0.003, 'alu')
    lev = spline([piv, piv + o * 0.040 + fw * 0.016, piv + o * 0.095 + fw * 0.014, piv + o * 0.140 + fw * 0.004, piv + o * 0.172 + fw * 0.008], 13)
    tube('gloss', lev, lambda t: lerp(0.0082, 0.0060, t), 10, squash=0.72)
    ball('gloss', lev[-1], 0.0088, 10)
    # mirror: teardrop head on a bent stem
    stem0, head = C + upw * 0.016, P(0.335, 1.160, 0.588)
    tube('gloss', spline([stem0, stem0 + Y * 0.030 + o * 0.004, P(0.268, 1.112, 0.585), P(0.300, 1.140, 0.592), head + vec(-0.018 * s, -0.004, 0.010)], 13), 0.0052, 8)
    mn = P(-0.10, -0.02, -1).normalized()
    MM = Matrix.Translation(head) @ Matrix((X * s, mn.cross(X * s) * (1 if mn.cross(X * s).y > 0 else -1), mn)).transposed().to_4x4()
    glassy = fillet([(-0.062, -0.026), (0.048, -0.040), (0.068, -0.012), (0.060, 0.036), (-0.040, 0.040), (-0.068, 0.020)], [0.024, 0.026, 0.026, 0.026, 0.030, 0.024], 4, True)
    loops = []
    for h, i in ((-0.026, 0.030), (-0.0245, 0.020), (-0.019, 0.009), (-0.010, 0.0025), (0.0, 0.0), (0.0035, 0.0012), (0.0040, 0.0035), (0.0020, 0.0040)):
        loops.append([MM @ Vector((p.x, p.y, h)) for p in (inset(glassy, i) if i else glassy)])
    loft('gloss', loops)
    plate('mirror', inset(glassy, 0.0038), 0.002, MM @ Matrix.Translation((0, 0, 0.0008)), 0.0004)
    # bullet turn signal hung below the perch
    T = P(0.225, 1.006, 0.648)
    lathe('gloss', [(-0.048, 0), (-0.046, 0.009), (-0.036, 0.0185), (-0.018, 0.0255), (0.004, 0.0280), (0.009, 0.0288), (0.013, 0.0275)], T, Z, 24)
    lathe('amber', [(0.010, 0), (0.010, 0.0265), (0.018, 0.0258), (0.0235, 0.0200), (0.026, 0.0100), (0.0265, 0)], T, Z, 20)
    tube('satin', [T + vec(0, 0.015, -0.015), T + vec(0.004 * s, 0.036, -0.026), C + vec(-0.006 * s, -0.008, 0.012)], 0.0065, 8, bend=0.012)
# brake reservoir, right
o, g = vec(-GRIP_DIR.x, GRIP_DIR.y, GRIP_DIR.z), vec(-GRIP.x, GRIP.y, GRIP.z)
RC = g - o * 0.122 + vec(0, 0.032, 0.040)
rot = Matrix((vec(o.x, 0, o.z).normalized(), Y, vec(o.x, 0, o.z).normalized().cross(Y))).transposed()
rbox('satin', RC, (0.062, 0.034, 0.042), 0.006, 2, rot=rot)
rbox('satin', RC + Y * 0.020, (0.068, 0.008, 0.048), 0.003, 1, rot=rot)
for k in (-0.024, 0.024):
    bolt(RC + Y * 0.0235 + rot @ vec(k, 0, 0), Y, 0.0040, 0.003)
# cables: throttle and brake on the right, clutch on the left, all gathering behind the lamp
for s in SIDES:
    c0 = vec(GRIP.x * s, GRIP.y, GRIP.z) - vec(GRIP_DIR.x * s, GRIP_DIR.y, GRIP_DIR.z) * 0.108
    tube('rubber', spline([c0 + vec(0, -0.014, 0.020), vec(0.205 * s, 0.990, 0.640), vec(0.125 * s, 0.935, 0.700), vec(0.060 * s, 0.890, 0.716), fork(0.040 * s, 0.56, -0.026)], 16), 0.0042, 7)
    tube('rubber', spline([c0 + vec(-0.012 * s, -0.018, 0.004), vec(0.175 * s, 1.008, 0.655), vec(0.100 * s, 0.965, 0.690), vec(0.048 * s, 0.915, 0.694), fork(0.028 * s, 0.60, -0.034)], 14), 0.0036, 6)
tube('rubber', spline([fork(0.040, 0.56, -0.030), fork(0.070, 0.50, -0.050), fork(0.100, 0.40, -0.064), fork(0.104, 0.28, -0.060), fork(0.092, 0.20, -0.082), CAL + CR @ vec(0.016, 0.058, -0.006)], 20), 0.0046, 8)
rbox('satin', fork(0.098, 0.405, -0.052), (0.014, 0.020, 0.022), 0.003, 1, rot=R3)
# ------------------------------------------------------------------------------------------------ engine
part('body')
HALF_V = D(22.5)
cz, cy = CRANK.z, CRANK.y


def jug(q):
    """Matrix of one cylinder: local Z up its axis, X to the rider's left, Y away from the other cylinder. q = 1 front, -1 rear."""
    a = vec(0, math.cos(HALF_V), q * math.sin(HALF_V))
    o = vec(0, -math.sin(HALF_V), q * math.cos(HALF_V))
    m = Matrix((X, o, a)).transposed().to_4x4()
    m.translation = CRANK
    return m


def zy(x):
    """Frame for covers drawn as (z, y) outlines, extruded towards the rider's left from x."""
    m = Matrix((Z, Y, X)).transposed().to_4x4()
    m.translation = vec(x, 0, 0)
    return m


def right(outline, finish, x, t, bevel, bseg=2, **k):
    """Cover on the right side: its back at x, t thick towards the rider's right."""
    plate(finish, outline, t, Matrix.Scale(-1, 4, X) @ zy(-x), bevel, bseg=bseg, **k)


def fin_outline(wx, out, inn, r):
    """Rounded fin, cut back on the side that faces the other cylinder."""
    return fillet([(wx, -inn), (wx, out), (-wx, out), (-wx, -inn)], r, 3, True)


for q in (1, -1):
    J = jug(q)
    J3 = J.to_3x3()
    plate('satin', fin_outline(0.070, 0.064, 0.044, 0.026), 0.014, J @ Matrix.Translation((0, 0, 0.112)), 0.002)
    stack('fin', J, [(0.12, 0.112, 0.086, 0.04), (0.240, 0.118, 0.104, 0.04)], 4)
    for i in range(11):  # barrel fins
        h = 0.1320 + i * 0.0103
        reach = min(0.080, h * math.tan(HALF_V) - 0.0030)
        k = i / 10
        plate('fin', fin_outline(0.073 + 0.006 * k, 0.070 + 0.011 * k, reach, 0.028), 0.0036, J @ Matrix.Translation((0, 0, h)), 0.0010, edge='finedge')
    stack('fin', J, [(0.244, 0.128, 0.130, 0.03), (0.344, 0.128, 0.140, 0.03)], 4)
    for i in range(7):  # head fins
        h = 0.2500 + i * 0.0118
        reach = min(0.087, h * math.tan(HALF_V) - 0.0030)
        plate('fin', fin_outline(0.080, 0.085 + 0.0012 * i, reach, 0.018), 0.0042, J @ Matrix.Translation((0, 0, h)), 0.0011, edge='finedge')
    for x in (-1, 1):  # head bosses and bolts between the fins
        for y in (-0.030, 0.042):
            rod('satin', J @ Vector((0.060 * x, y, 0.292)), J @ Vector((0.086 * x, y, 0.292)), 0.0125, 12)
            bolt(J @ Vector((0.0855 * x, y, 0.292)), X * x, 0.0075, 0.005)
    # rocker box: machined lower rail, black cover with ribs and bolts
    R = J @ Matrix.Translation((0, 0.004, 0.330))
    stack('satin', R, [(0.0, 0.138, 0.176, 0.020), (0.0135, 0.138, 0.178, 0.020)], 4)
    stack('alu', R, [(0.0130, 0.140, 0.182, 0.020), (0.0145, 0.1435, 0.1855, 0.022), (0.0385, 0.1435, 0.1855, 0.022), (0.0400, 0.140, 0.182, 0.021)], 5)
    stack('satin', R, [(0.0400, 0.142, 0.184, 0.021), (0.0415, 0.145, 0.187, 0.023), (0.0500, 0.145, 0.187, 0.023), (0.0525, 0.141, 0.182, 0.023), (0.0535, 0.130, 0.160, 0.020),
                       (0.0740, 0.120, 0.146, 0.020), (0.0800, 0.110, 0.136, 0.018), (0.0825, 0.094, 0.120, 0.016)], 4)
    for k in range(5):
        rbox('satin', R @ Vector((0, -0.044 + k * 0.022, 0.0815)), (0.090, 0.005, 0.006), 0.002, 1, rot=J3)
    for x in (-0.0620, 0.0620):
        for y in (-0.080, 0.080):
            bolt(R @ Vector((x, y, 0.0525)), J3 @ Z, 0.0062, 0.006)
        for y in (-0.036, 0.0, 0.036):
            bolt(R @ Vector((x * 1.17, y, 0.0455)), X * x, 0.0040, 0.003)
    # spark plug and lead, left: the lead climbs to the coil under the tank
    sp = J @ Vector((0.074, 0.006, 0.272))
    sd = (J3 @ Vector((1, 0.10, 0.45))).normalized()
    rod('plate', sp, sp + sd * 0.020, 0.0055, 8)
    rod('rubber', sp + sd * 0.015, sp + sd * 0.050, 0.0088, 10)
    tube('rubber', spline([sp + sd * 0.045, sp + sd * 0.066 + Y * 0.012, J @ Vector((0.098, -0.010, 0.372)), vec(0.062, 0.744, cz + 0.085 * q), vec(0.030, 0.752, cz + 0.060 * q)], 14), 0.0046, 7)
    # pushrod tubes in pairs on their tappet blocks, right
    for z0, z1, lo in ((0.0950, 0.1390, 0.450), (0.0500, 0.1060, 0.446)):
        a, b = vec(-0.092, lo, cz + z0 * q), vec(-0.083, 0.640, cz + z1 * q)
        ax, L = (b - a).normalized(), (b - a).length
        lathe('chrome', [(-0.004, 0.0140), (0.013, 0.0140), (0.015, 0.0118), (L * 0.46, 0.0118), (L * 0.465, 0.0136), (L * 0.53, 0.0136), (L * 0.535, 0.0100), (L, 0.0100)], a, ax, 12)
    tb = vec(-0.086, 0.424, cz + 0.0725 * q)
    tr = Matrix.Rotation(D(14) * q, 3, 'X')
    rbox('satin', tb, (0.040, 0.044, 0.078), 0.008, 2, rot=tr)
    rbox('alu', tb + tr @ vec(0, 0.0235, 0), (0.044, 0.012, 0.084), 0.004, 2, rot=tr)
    for k in (-0.030, 0.030):
        bolt(tb + tr @ vec(-0.0200, 0.004, k), -X, 0.0052, 0.004)
    # exhaust flange on the outer face
    PORT = J @ Vector((-0.045, 0.082, 0.262))
    lathe('satin', [(-0.02, 0.028), (0.006, 0.028), (0.008, 0.025)], PORT, J3 @ Vector((-0.45, 1, 0)), 20)
bolt(jug(1) @ Vector((-0.060, 0.090, 0.315)), -X + Z * 0.5, 0.009, 0.010, 'alu', 6)

# unit-construction cases: one block for crank and gearbox, split line in the middle
case = fillet([(0.015, 0.205), (0.015, 0.395), (0.130, 0.432), (cz - 0.06, 0.440), (cz + 0.11, 0.440), (0.545, 0.400), (0.548, 0.300), (0.500, 0.205), (0.420, 0.172), (0.110, 0.172)],
              [0.03, 0.03, 0.05, 0.02, 0.03, 0.04, 0.06, 0.07, 0.06, 0.05], 5, True)
plate('satin', case, 0.084, zy(-0.087), 0.008, bseg=2)
plate('satin', case, 0.080, zy(0.001), 0.008, bseg=2)
plate('hole', inset(case, 0.003), 0.008, zy(-0.005), 0)
for z, y in ((0.546, 0.345), (0.470, 0.186), (0.300, 0.174), (0.140, 0.174), (0.018, 0.300), (cz, 0.442)):
    rod('satin', vec(-0.022, y, z), vec(0.022, y, z), 0.0115, 12)
    for s in SIDES:
        bolt(vec(0.0215 * s, y, z), X * s, 0.0068, 0.005)
for i in range(6):
    rbox('satin', vec(0, 0.172, 0.170 + i * 0.045), (0.150, 0.014, 0.006), 0.002, 1)

# right: gearcase cover with the sprocket cover behind it, timer cover, round cover in front
gear_l = fillet([(0.236, 0.424), (0.236, 0.256), (0.205, 0.264), (0.052, 0.300), (0.046, 0.330), (0.052, 0.424)], [0.004, 0.004, 0.03, 0.02, 0.02, 0.02], 4, True)
gear_r = fillet([(0.2385, 0.424), (0.2385, 0.254), (0.345, 0.246), (0.480, 0.250), (0.545, 0.300), (0.566, 0.370), (0.520, 0.424)], [0.004, 0.004, 0.02, 0.05, 0.05, 0.04, 0.04], 5, True)
right(gear_l, 'satin', -0.084, 0.026, 0.006, 3)
right(gear_r, 'satin', -0.084, 0.030, 0.006, 3)
right(inset(gear_l, 0.016), 'satin', -0.108, 0.005, 0.003)
for z, y in ((0.2245, 0.386), (0.170, 0.412), (0.100, 0.408), (0.066, 0.345), (0.110, 0.302), (0.190, 0.277), (0.228, 0.310)):
    bolt(vec(-0.1095, y, z), -X, 0.0056, 0.0045)
for z, y in ((0.252, 0.386), (0.270, 0.412), (0.3105, 0.413), (0.4100, 0.413), (0.4600, 0.405), (0.4560, 0.270), (0.5240, 0.303), (0.350, 0.262), (0.262, 0.270)):
    bolt(vec(-0.1135, y, z), -X, 0.0056, 0.0045)
TC = vec(-0.113, 0.355, 0.364)
lathe('satin', [(-0.004, 0.052), (0.002, 0.051), (0.007, 0.047), (0.009, 0.043), (0.009, 0)], TC, -X, 40)
lathe('alu', [(0.007, 0.0300), (0.0105, 0.0296), (0.0118, 0.0280), (0.0118, 0.0165), (0.0110, 0.0155), (0.0110, 0)], TC, -X, 36)
lathe('satin', [(0.0105, 0.0050), (0.0125, 0.0045), (0.013, 0)], TC, -X, 10)
for a in (D(90), D(270)):
    bolt(TC + vec(-0.0105, math.cos(a) * 0.0225, math.sin(a) * 0.0225), -X, 0.0026, 0.0016, 'hole', 6)
OC = vec(-0.096, 0.402, 0.536)
lathe('satin', [(-0.02, 0.048), (0.016, 0.048), (0.021, 0.046), (0.023, 0.042), (0.023, 0.034), (0.0215, 0.033), (0.0215, 0)], OC, -X, 36)
for i in range(5):
    a = TAU * (i + 0.15) / 5
    bolt(OC + vec(-0.022, math.cos(a) * 0.0395, math.sin(a) * 0.0395), -X, 0.0046, 0.004)
rod('satin', vec(-0.10, 0.402, 0.536), vec(0.02, 0.402, 0.536), 0.040, 28)

# air cleaner, right: deep black bowl, ribbed face, one machined bolt; intake behind it
AC = vec(-0.108, 0.608, 0.376)
tube('satin', [jug(1) @ Vector((0, -0.070, 0.290)), vec(0, 0.596, cz), jug(-1) @ Vector((0, -0.070, 0.290))], 0.024, 14, bend=0.03)
rbox('satin', vec(-0.052, 0.596, cz), (0.090, 0.066, 0.066), 0.010, 2)
rbox('satin', vec(-0.098, 0.508, 0.372), (0.014, 0.050, 0.100), 0.004, 1)
lathe('satin', [(0, 0.082), (0.002, 0.090), (0.010, 0.094), (0.012, 0.096)], AC, -X, 36)
lathe('gloss', [(0.010, 0.0930), (0.011, 0.0985), (0.016, 0.1010), (0.050, 0.1010), (0.062, 0.0992), (0.0720, 0.0945), (0.0775, 0.0880), (0.0785, 0.0825), (0.0765, 0.0785), (0.0735, 0.0770), (0.0735, 0)], AC, -X, 52)
for y in (0.054, 0.039, 0.024, -0.024, -0.036, -0.048, -0.060):  # bars across the face, shorter towards the rim
    L = math.sqrt(0.074 ** 2 - y * y) - 0.006
    prof = fillet([(-L, -0.0046), (L, -0.0046), (L, 0.0046), (-L, 0.0046)], 0.0044, 3, True)
    right([Vector((p.x + AC.z, p.y + AC.y + y)) for p in prof], 'gloss', AC.x - 0.0725, 0.0065, 0.0026, 3)
    right([Vector((p.x * 0.985 + AC.z, p.y * 0.36 + AC.y + y + 0.0024)) for p in prof], 'finedge', AC.x - 0.0782, 0.0012, 0.0005, 1)
lathe('gloss', [(0.072, 0.019), (0.076, 0.018), (0.078, 0.013), (0.078, 0)], AC, -X, 28)
lathe('alu', [(0.0775, 0.0090), (0.0815, 0.0086), (0.0830, 0.0066), (0.0800, 0.0040), (0.0800, 0)], AC, -X, 18)

# left: primary drive. Case, outer cover with a raised contour, machined inspection plate, bright derby cover
DC = vec(0.137, 0.312, 0.158)
prim = hull([(0.4016, 0.312, 0.096), (0.168, 0.312, 0.1135), (0.172, 0.392, 0.066), (0.300, 0.350, 0.074)], 52)
plate('satin', prim, 0.040, zy(0.076), 0.003, bseg=2)
plate('satin', inset(prim, 0.0020), 0.030, zy(0.1085), 0.010, bseg=3)
lump = hull([(0.4016, 0.312, 0.070), (0.265, 0.322, 0.062), (0.200, 0.318, 0.060)], 48)
plate('satin', lump, 0.012, zy(0.1330), 0.008, bseg=3)
plate('satin', hull([(0.398, 0.312, 0.044), (0.345, 0.314, 0.040)], 40), 0.006, zy(0.1435), 0.003, bseg=2)
lathe('satin', [(-0.006, 0.0945), (0.004, 0.0930), (0.008, 0.0895), (0.008, 0.083)], DC, X, 44)
lathe('alu', [(0.004, 0.0855), (0.0100, 0.0850), (0.0125, 0.0825), (0.0135, 0.0760), (0.0165, 0.0600), (0.0185, 0.0360), (0.0195, 0)], DC, X, 44)
for i in range(6):
    a = TAU * (i + 0.5) / 6
    bolt(DC + vec(0.0125, math.cos(a) * 0.0755, math.sin(a) * 0.0755), X, 0.0056, 0.0035, 'hole')
plate('satin', hull([(0.268, 0.3815, 0.020), (0.313, 0.3815, 0.020)], 28), 0.012, zy(0.1300), 0.003, bseg=2)
plate('alu', hull([(0.270, 0.3815, 0.0150), (0.311, 0.3815, 0.0150)], 28), 0.0060, zy(0.1400), 0.0018, bseg=2)
for k in (0.272, 0.309):
    bolt(vec(0.1455, 0.3815, k), X, 0.0048, 0.0025, 'hole')
pe = inset(prim, 0.0085)
acc, total = 0.0, sum((pe[i] - pe[i - 1]).length for i in range(len(pe)))
marks = [total * (i + 0.5) / 15 for i in range(15)]
for i in range(len(pe)):  # cover screws, evenly spaced along the edge, where the derby cover leaves room
    L = (pe[i] - pe[i - 1]).length
    while marks and acc + L >= marks[0]:
        p = pe[i - 1].lerp(pe[i], (marks.pop(0) - acc) / L)
        if (p - Vector((DC.z, DC.y))).length > 0.099:
            rod('satin', vec(0.122, p.y, p.x), vec(0.1375, p.y, p.x), 0.0088, 12)
            bolt(vec(0.1370, p.y, p.x), X, 0.0058, 0.0055)
    acc += L
# oil filter, front left, on its boss
rod('satin', vec(0.020, 0.406, 0.534), vec(0.052, 0.406, 0.534), 0.034, 24)
lathe('gloss', [(0.0, 0.034), (0.003, 0.0395), (0.008, 0.0415), (0.066, 0.0415), (0.074, 0.0390), (0.077, 0.0340), (0.077, 0.022), (0.0745, 0.020), (0.0745, 0)], vec(0.048, 0.406, 0.534), X, 36)
# top motor mount with machined link, coil above it
rbox('satin', vec(0.010, 0.716, cz), (0.090, 0.036, 0.074), 0.006, 2)
rbox('alu', vec(0.064, 0.690, cz), (0.010, 0.074, 0.030), 0.004, 2)
for y in (0.668, 0.712):
    bolt(vec(0.069, y, cz), X, 0.0075, 0.006)
rod('satin', vec(0.030, 0.655, cz), vec(0.066, 0.655, cz), 0.020, 18)
tube('rubber', spline([vec(0.060, 0.650, cz + 0.010), vec(0.085, 0.618, cz + 0.004), vec(0.072, 0.575, cz - 0.004), vec(0.052, 0.500, cz)], 12), 0.0065, 8)
rbox('satin', vec(0.0, 0.752, cz + 0.010), (0.110, 0.044, 0.150), 0.008, 2)
# horn: round black disc on the front downtubes
lathe('gloss', [(-0.022, 0.020), (-0.010, 0.036), (-0.004, 0.0420), (0.004, 0.0430), (0.008, 0.0410), (0.009, 0.034), (0.006, 0.030), (0.006, 0.012), (0.010, 0.010), (0.010, 0)], vec(0, 0.500, 0.676), vec(0, 0.10, 1), 32)
for r in (0.018, 0.026):
    ring('finedge', vec(0, 0.5006, 0.6824), vec(0, 0.10, 1), r, 0.0010, 28, 5)
# oil lines and wiring around the cases
for k in range(3):
    tube('rubber', spline([vec(-0.070, 0.452 + k * 0.016, 0.120 - k * 0.010), vec(-0.098, 0.460 + k * 0.018, 0.080), vec(-0.100, 0.505 + k * 0.014, 0.050), vec(-0.084, 0.560, 0.030 + k * 0.012)], 12), 0.0062, 7)
    rbox('alu', vec(-0.0985, 0.478 + k * 0.017, 0.064 - k * 0.004), (0.014, 0.006, 0.014), 0.002, 1, rot=Matrix.Rotation(D(-40), 3, 'X'))
for s in SIDES:
    tube('rubber', spline([vec(0.030 * s, 0.820, 0.640), vec(0.056 * s, 0.752, 0.580), vec(0.060 * s, 0.742, 0.440), vec(0.050 * s, 0.742, 0.260), vec(0.060 * s, 0.690, 0.110), vec(0.070 * s, 0.600, 0.060)], 18), 0.0055, 7)
    tube('rubber', spline([vec(0.046 * s, 0.780, 0.655), vec(0.060 * s, 0.640, 0.640), vec(0.058 * s, 0.470, 0.622), vec(0.066 * s, 0.350, 0.590), vec(0.060 * s, 0.300, 0.530)], 14), 0.0050, 7)
# ------------------------------------------------------------------------------------------------ exhaust
def muffler(A, B, r):
    """Shorty muffler: cone in, straight body with a rolled seam, tapered tail with a hollow outlet. Returns the pose of its mouth."""
    L = (B - A).length
    lathe('pipe', [(0.0, 0.0275), (0.006, 0.0285), (0.070, r * 0.95), (0.088, r), (L - 0.160, r), (L - 0.157, r * 0.975), (L - 0.150, r * 0.965), (L - 0.002, 0.0290), (L, 0.0280),
                   (L - 0.001, 0.0255), (L - 0.012, 0.0250, 'hole'), (L - 0.09, 0.0240, 'hole')], A, B - A, 26)
    lathe('hole', [(0, 0.0238), (0.002, 0.0238)], A.lerp(B, (L - 0.075) / L), B - A, 20)
    return frame(B, B - A, Y)


def shield(path, t0, t1, r):
    """Heat shield rolled around a stretch of header."""
    i0, i1 = int(t0 * (len(path) - 1)), int(t1 * (len(path) - 1))
    tube('pipe', path[i0:i1 + 1], lambda t: r - 0.0040 * max(0, 1 - min(t, 1 - t) / 0.05), 18)


def bullet_holes(path, ts, r):
    """Countersunk holes in the shield, on the side that faces the viewer."""
    acc = [0.0]
    for a, b in zip(path, path[1:]):
        acc.append(acc[-1] + (b - a).length)
    for t in ts:
        i = next(k for k in range(len(path) - 1) if acc[k + 1] >= t * acc[-1])
        at = path[i].lerp(path[i + 1], (t * acc[-1] - acc[i]) / (acc[i + 1] - acc[i]))
        tan = (path[min(i + 2, len(path) - 1)] - path[max(i - 1, 0)]).normalized()
        n = -X + Y * 0.22
        n = (n - tan * n.dot(tan)).normalized()
        lathe('finedge', [(-0.004, 0.0072), (0.0006, 0.0072), (0.0008, 0.0064), (-0.001, 0.0056)], at + n * r, n, 10)
        lathe('hole', [(-0.004, 0.0056), (0.0003, 0.0056)], at + n * r, n, 8)


MX = -0.215
OUTLETS = []
for raw, bends, body, tail, spans, holes in (
        ([(-0.050, 0.545, 0.590), (-0.085, 0.552, 0.634), (-0.145, 0.420, 0.640), (-0.185, 0.212, 0.560), (MX + 0.010, 0.2125, 0.440), (MX, 0.2105, 0.372)], [0, 0.030, 0.10, 0.085, 0.12, 0],
         (0.2105, 0.376), (0.1985, -0.115), ((0.14, 0.52), (0.58, 0.97)), (0.20, 0.29, 0.38, 0.47)),
        ([(-0.050, 0.540, 0.160), (-0.095, 0.548, 0.186), (-0.140, 0.440, 0.128), (-0.185, 0.302, -0.006), (MX + 0.004, 0.2500, -0.075), (MX, 0.2480, -0.196)], [0, 0.026, 0.09, 0.20, 0.075, 0],
         (0.2480, -0.192), (0.2366, -0.672), ((0.14, 0.96),), (0.22, 0.31, 0.40))):
    path = fillet([vec(*p) for p in raw], bends, 8)
    dense = [path[0]]
    for a, b in zip(path, path[1:]):  # subdivide the straights so the shields can start anywhere
        n = max(1, round((b - a).length / 0.036))
        dense += [a.lerp(b, (k + 1) / n) for k in range(n)]
    tube('pipe', dense[:int(spans[0][0] * len(dense)) + 2], 0.0215, 16)
    tube('pipe', dense[int(spans[-1][1] * (len(dense) - 1)) - 2:], 0.0215, 16)
    if len(spans) > 1:
        tube('pipe', dense[int(spans[0][1] * (len(dense) - 1)) - 2:int(spans[1][0] * len(dense)) + 3], 0.0215, 16)
    for t0, t1 in spans:
        shield(dense, t0, t1, 0.0290)
    bullet_holes(dense, holes, 0.0290)
    OUTLETS.append(muffler(vec(MX, *body), vec(MX, *tail), 0.0425))
    c = vec(MX, *body) + Z * 0.004
    lathe('satin', [(-0.009, 0.0292), (-0.008, 0.0318), (0.008, 0.0318), (0.009, 0.0292)], c, Z, 24)
    rod('alu', c - Y * 0.0345 - X * 0.012, c - Y * 0.0345 + X * 0.014, 0.0042, 8)
# crossover and hangers tie both mufflers to the frame
tube('pipe', [vec(MX + 0.020, 0.205, 0.285), vec(-0.150, 0.176, 0.260), vec(-0.100, 0.176, 0.240)], 0.016, 12, bend=0.03)
tube('satin', spline([vec(MX + 0.016, 0.168, 0.300), vec(MX + 0.026, 0.158, 0.100), vec(MX + 0.026, 0.163, -0.040), vec(MX + 0.016, 0.196, -0.170), vec(MX + 0.016, 0.204, -0.420)], 18), 0.0070, 8)
for y, z in ((0.185, 0.215), (0.185, 0.020)):
    rbox('satin', vec(-0.150, y - 0.016, z), (0.120, 0.018, 0.034), 0.004, 1)
for y, z in ((0.250, -0.255), (0.246, -0.440)):
    rbox('satin', vec(-0.165, y + 0.022, z), (0.070, 0.060, 0.022), 0.005, 1)
# ------------------------------------------------------------------------------------------------ frame
def side_of(p, s):
    return vec(p[0] * s, p[1], p[2])


rod('frame', fork(0, 0.535, NECK), fork(0, 0.712, NECK), 0.029, 24)
tube('frame', [fork(0, 0.66, NECK), vec(0, 0.800, 0.560), vec(0, 0.762, 0.330), vec(0, 0.720, 0.130), vec(0, 0.640, 0.010)], 0.023, 14, bend=0.10)
for s in SIDES:
    rail = [(0.012, 0.800, 0.706), (0.040, 0.690, 0.678), (0.058, 0.300, 0.615), (0.092, 0.172, 0.500), (0.100, 0.160, 0.380), (0.104, 0.160, 0.060), (0.100, 0.230, -0.010), (0.092, 0.420, -0.030), (0.086, 0.655, 0.020), (0.030, 0.712, 0.110)]
    tube('frame', [side_of(p, s) for p in rail], 0.0155, 10, bend=[0, 0.05, 0.16, 0.10, 0.2, 0.08, 0.06, 0.2, 0.08, 0])
    tube('frame', [side_of(p, s) for p in ((0.086, 0.640, 0.016), (0.104, 0.628, -0.120), (0.110, 0.618, -0.300), (0.110, 0.600, -0.470))], 0.0120, 10, bend=0.08)
    # neck gusset with its lightening slot and bolts
    plate('frame', fillet([(0.692, 0.720), (0.660, 0.905), (0.618, 0.885), (0.560, 0.800), (0.560, 0.752), (0.640, 0.735)], 0.012, 3, True), 0.006, zy(0.036 * s - 0.003), 0.0015,
          [hull([(0.652, 0.782, 0.007), (0.645, 0.825, 0.007)], 14)])
    bolt(vec(0.039 * s, 0.827, 0.628), X * s, 0.0088, 0.006, 'alu')
    bolt(vec(0.039 * s, 0.764, 0.600), X * s, 0.0062, 0.005)
    # swingarm: square tube, axle block with adjuster, pivot plate on the frame
    arm = [vec(0.126 * s, lerp(0.318, 0.323, t), lerp(0.000, -0.405, t)) for t in (0, 0.33, 0.66, 1)]
    loft('satin', [[p + vec(q.x, q.y, 0) for q in rrect(0.026, 0.044, 0.007, 3)] for p in arm])
    plate('satin', hull([(-0.440, 0.323, 0.0290), (-0.392, 0.323, 0.0240)], 32), 0.030, zy(0.126 * s - 0.015), 0.004, bseg=2)
    plate('satin', hull([(0.000, 0.318, 0.044), (0.022, 0.395, 0.026), (0.020, 0.235, 0.026)], 32), 0.016, zy(0.108 * s - 0.008), 0.004, bseg=2)
    for y, z, x, r in ((0.318, 0.000, 0.139, 0.0105), (0.398, 0.022, 0.116, 0.0072), (0.234, 0.020, 0.116, 0.0072)):
        bolt(vec(x * s, y, z), X * s, r, 0.006, 'alu')
    lathe('alu', [(0, 0.0185), (0.006, 0.0185), (0.0075, 0.0155), (0.016, 0.0155), (0.018, 0.0115), (0.018, 0)], vec(0.141 * s, 0.323, -0.440), X * s, 6)
    lathe('satin', [(0.0178, 0.0080), (0.0200, 0.0070), (0.0200, 0)], vec(0.141 * s, 0.323, -0.440), X * s, 12)
    rod('satin', vec(0.060 * s, 0.323, -0.440), vec(0.130 * s, 0.323, -0.440), 0.0125, 12)
    rod('alu', vec(0.126 * s, 0.323, -0.467), vec(0.126 * s, 0.323, -0.484), 0.0052, 8)

    # coil-over shock
    hi, lo = vec(0.163 * s, 0.600, -0.277), vec(0.163 * s, 0.350, -0.434)
    d = (hi - lo).normalized()
    L = (hi - lo).length
    for p in (hi, lo):
        rod('satin', p - X * 0.017, p + X * 0.017, 0.0155, 18)
        bolt(p + X * s * 0.0165, X * s, 0.0105, 0.006, 'alu', 6)
    lathe('satin', [(0.010, 0.010), (0.020, 0.0130), (0.034, 0.0150), (0.038, 0.0280), (0.046, 0.0295), (0.050, 0.0280), (0.052, 0.0170), (0.120, 0.0165), (0.122, 0.010)], lo, d, 20)
    rod('chrome', lo + d * 0.118, lo + d * (L - 0.060), 0.0068, 12)
    lathe('satin', [(L - 0.098, 0.0180), (L - 0.096, 0.0285), (L - 0.090, 0.0295), (L - 0.060, 0.0290), (L - 0.044, 0.0240), (L - 0.030, 0.0165), (L - 0.012, 0.0120)], lo, d, 20)
    lathe('alu', [(L - 0.084, 0.0285), (L - 0.0835, 0.0302), (L - 0.0685, 0.0302), (L - 0.068, 0.0285)], lo, d, 24)
    F = frame(lo, d, X)
    coils, n = 7.5, 76
    pts = []
    for i in range(n + 1):
        a = TAU * coils * i / n
        pts.append(F @ Vector((math.cos(a) * 0.0272, math.sin(a) * 0.0272, lerp(0.051, L - 0.101, i / n))))
    tube('gloss', pts, 0.0044, 5)
for x0, y, z in ((0.104, 0.160, 0.440), (0.104, 0.160, 0.220), (0.102, 0.200, 0.010), (0.092, 0.440, -0.028), (0.108, 0.618, -0.200)):
    rod('frame', vec(-x0, y, z), vec(x0, y, z), 0.0120, 12)
rod('frame', vec(-0.130, 0.318, 0.000), vec(0.130, 0.318, 0.000), 0.018, 16)
for s in SIDES:  # shock studs, fender struts, bullet stop and turn lights on short stalks
    rod('satin', vec(0.105 * s, 0.600, -0.277), vec(0.165 * s, 0.600, -0.277), 0.010, 12)
    rod('satin', vec(0.120 * s, 0.350, -0.434), vec(0.165 * s, 0.350, -0.434), 0.010, 12)
    strut = fillet([(-0.212, 0.648), (-0.205, 0.600), (-0.262, 0.570), (-0.315, 0.588), (-0.585, 0.586), (-0.592, 0.612), (-0.520, 0.618)], [0.02, 0.03, 0.02, 0.05, 0.010, 0.010, 0.2], 4, True)
    plate('gloss', strut, 0.014, zy(0.118 if s > 0 else -0.132), 0.004, bseg=2)
    for z, y in ((-0.385, 0.605), (-0.500, 0.602)):
        bolt(vec(0.132 * s, y, z), X * s, 0.0078, 0.005)
    T = vec(0.205 * s, 0.603, -0.572)
    rod('alu', vec(0.125 * s, 0.603, -0.560), vec(0.185 * s, 0.603, -0.560), 0.0078, 12)
    lathe('gloss', [(-0.058, 0), (-0.056, 0.008), (-0.044, 0.0180), (-0.024, 0.0265), (0.0, 0.0305), (0.006, 0.0315), (0.010, 0.0300)], T, -Z, 24)
    lathe('taillight', [(0.007, 0), (0.007, 0.0285), (0.016, 0.0275), (0.022, 0.0215), (0.025, 0.0110), (0.0255, 0)], T, -Z, 20)

# electrics box, battery and oil tank between the covers
rbox('frame', vec(0, 0.545, -0.030), (0.180, 0.170, 0.170), 0.020, 2)
rbox('frame', vec(0, 0.500, 0.060), (0.130, 0.120, 0.080), 0.012, 2)
rbox('satin', vec(0, 0.380, -0.045), (0.150, 0.150, 0.060), 0.010, 2)
cover_l = fillet([(0.104, 0.644), (0.118, 0.585), (0.060, 0.470), (-0.060, 0.474), (-0.282, 0.572), (-0.218, 0.638)], [0.022, 0.05, 0.036, 0.10, 0.020, 0.06], 5, True)
pillow('gloss', cover_l, 0.052, zy(0.096), 0.012, 4, 0.020, 0.004)
cover_r = fillet([(0.092, 0.650), (0.096, 0.560), (0.050, 0.480), (-0.050, 0.482), (-0.160, 0.522), (-0.232, 0.578), (-0.212, 0.630)], [0.022, 0.06, 0.040, 0.06, 0.08, 0.022, 0.030], 5, True)
pillow('gloss', cover_r, 0.052, Matrix.Scale(-1, 4, X) @ zy(0.096), 0.012, 4, 0.020, 0.004)
tab = fillet([(0.044, 0.643), (0.012, 0.620), (-0.026, 0.622), (-0.040, 0.643)], [0.006, 0.012, 0.012, 0.006], 4, True)
right(tab, 'alu', -0.128, 0.008, 0.0015)  # latch on the oil tank
for s, z, y in ((1, 0.070, 0.618), (1, -0.180, 0.602), (-1, -0.170, 0.600)):
    bolt(vec(0.1400 * s, y, z), X * s, 0.0070, 0.005, 'satin')
# drive belt and its drilled guard, right
PF, PR, rf, rr = vec(0, 0.318, 0.020), AXLE_R, 0.048, PULLEY_R
outer = hull([(PF.z, PF.y, rf + 0.004), (PR.z, PR.y, rr + 0.003)], 64)
inner = hull([(PF.z, PF.y, rf), (PR.z, PR.y, rr - 0.0005)], 64)
plate('rubber', outer, 0.022, zy(BELT_X - 0.011), 0.001, [inner])


def around(a, r):
    return Vector((AXLE_R.z + math.cos(D(a)) * r, AXLE_R.y + math.sin(D(a)) * r))


guard = [around(a, 0.166) for a in range(156, 74, -6)] + [Vector(p) for p in ((-0.300, 0.4760), (0.010, 0.4460), (0.012, 0.4050), (-0.150, 0.4130), (-0.318, 0.4260))] + [around(a, 0.134) for a in range(52, 158, 8)]
right(guard, 'satin', -0.112, 0.004, 0.001, 1,
      holes=[[Vector(c) + p for p in circle(0.0100, 10)] for c in ((-0.505, 0.4580), (-0.445, 0.4730), (-0.385, 0.4690), (-0.325, 0.4560), (-0.268, 0.4480), (-0.212, 0.4420), (-0.156, 0.4350), (-0.100, 0.4290))])
rod('satin', vec(-0.100, 0.436, -0.010), vec(-0.114, 0.436, -0.010), 0.012, 12)
bolt(vec(-0.1155, 0.428, -0.006), -X, 0.0075, 0.005, 'alu')
# rear caliper, left, under the shock
RC3 = Matrix.Rotation(D(52), 3, 'X')
RCAL = AXLE_R + vec(0.078, 0.084, 0.080)
rbox('satin', RCAL + X * 0.020, (0.028, 0.050, 0.092), 0.010, 3, rot=RC3)
rbox('satin', RCAL - X * 0.016, (0.020, 0.046, 0.086), 0.008, 2, rot=RC3)
rbox('satin', RCAL + RC3 @ vec(0.002, 0.022, 0), (0.030, 0.012, 0.070), 0.004, 1, rot=RC3)
for k in (-0.030, 0.030):
    bolt(RCAL + RC3 @ vec(0.034, 0, k), X, 0.0070, 0.005, 'alu')
plate('satin', hull([(-0.440, 0.323, 0.026), (-0.350, 0.390, 0.016)], 24), 0.008, zy(0.104), 0.002)
tube('rubber', spline([RCAL + RC3 @ vec(0.026, 0.020, 0.040), RCAL + vec(0.040, 0.030, 0.090), vec(0.128, 0.372, -0.200), vec(0.118, 0.360, -0.060), vec(0.098, 0.300, 0.020)], 16), 0.0044, 7)

# ------------------------------------------------------------------------------------------------ foot controls
for s in SIDES:
    # bracket from the lower rail, peg hinge, ribbed peg with an end cap and a lean feeler
    plate('satin', hull([(BOARD.z, 0.172, 0.022), (BOARD.z + 0.004, 0.292, 0.018)], 24), 0.012, zy(0.156 * s - 0.006), 0.003, bseg=2)
    tube('satin', [vec(0.100 * s, 0.160, BOARD.z + 0.020), vec(0.158 * s, 0.168, BOARD.z + 0.006)], 0.0135, 10)
    tube('satin', [vec(0.100 * s, 0.160, BOARD.z - 0.030), vec(0.158 * s, 0.172, BOARD.z - 0.004)], 0.0110, 10)
    for y, z in ((0.168, 0.008), (0.188, -0.008)):
        bolt(vec(0.162 * s, y, BOARD.z + z), X * s, 0.0060, 0.005)
    c = vec(0, BOARD.y - 0.0150, BOARD.z)
    rbox('satin', c + X * 0.190 * s, (0.056, 0.026, 0.030), 0.008, 2)
    rod('alu', c + vec(0.200 * s, 0, -0.018), c + vec(0.200 * s, 0, 0.018), 0.0062, 10)
    prof = [(0.212, 0.0120), (0.216, 0.0152)]
    for i in range(7):
        h = 0.2185 + i * 0.0168
        prof += [(h, 0.0132), (h + 0.0016, 0.0152), (h + 0.0136, 0.0152), (h + 0.0152, 0.0132)]
    lathe('rubber', prof, c, X * s, 14)
    lathe('satin', [(0.336, 0.0150), (0.3385, 0.0158), (0.3440, 0.0152), (0.3465, 0.0120), (0.3470, 0)], c, X * s, 18)
    rod('satin', c + vec(0.325 * s, -0.012, 0), c + vec(0.335 * s, -0.042, 0), 0.0034, 8)
# gear lever, left: shaft out of the primary, lever forward to the toe peg, link behind
LP = vec(0.168, 0.330, 0.310)
rod('satin', vec(0.135, LP.y, LP.z), LP + X * 0.006, 0.0085, 14)
bolt(LP + X * 0.006, X, 0.0072, 0.004, 'alu')
plate('satin', hull([(LP.z, LP.y, 0.0130), (0.385, 0.318, 0.0095)], 24), 0.009, zy(0.160), 0.003, bseg=2)
lathe('rubber', [(0, 0.0090), (0.002, 0.0112), (0.044, 0.0112), (0.047, 0.0090)], vec(0.168, 0.318, 0.386), X, 16)
bolt(vec(0.2145, 0.318, 0.386), X, 0.0062, 0.003, 'alu')
rod('alu', vec(0.170, 0.342, 0.304), vec(0.166, 0.300, 0.246), 0.0042, 8)
# brake pedal, right, with its rod to the master cylinder
BP = vec(-0.172, 0.286, BOARD.z + 0.010)
rod('satin', vec(-0.150, BP.y, BP.z), BP - X * 0.012, 0.0115, 14)
tube('gloss', spline([BP, vec(-0.182, 0.296, 0.300), vec(-0.196, 0.292, 0.350), vec(-0.212, 0.296, 0.385)], 12), lambda t: lerp(0.0090, 0.0075, t), 10, squash=0.8)
rbox('satin', vec(-0.226, 0.301, 0.392), (0.060, 0.012, 0.034), 0.004, 2, rot=Matrix.Rotation(D(-8), 3, 'X'))
for k in range(4):
    rbox('rubber', vec(-0.226, 0.3075, 0.3815 + k * 0.0072), (0.054, 0.003, 0.0036), 0.001, 1, rot=Matrix.Rotation(D(-8), 3, 'X'))
rod('alu', vec(-0.160, 0.268, 0.228), vec(-0.142, 0.262, 0.060), 0.0046, 8)
rbox('satin', vec(-0.138, 0.262, 0.036), (0.030, 0.034, 0.060), 0.006, 2)

# ------------------------------------------------------------------------------------------------ kickstand
part('kickstand')
PHI = D(LEAN)
FOOT = vec(0.228, 0.228 * math.tan(PHI) + 0.004, STAND.z + 0.160)  # where the foot has to be once deployed and leaned
DEPLOY = -150.0
back = Matrix.Rotation(D(-DEPLOY), 3, 'X')


def folded(p):
    """The stand is authored deployed, then swung about its pivot to the rest pose."""
    return STAND + back @ (Vector(p) - STAND)


sd = (FOOT - STAND).normalized()
tube('satin', [folded(p) for p in spline([STAND + sd * 0.004, STAND + sd * 0.07 + X * 0.004, STAND.lerp(FOOT, 0.74) + X * 0.010, FOOT + Y * 0.004], 14)], lambda t: lerp(0.0130, 0.0088, t), 14)
gn, fw = back @ vec(-math.sin(PHI), math.cos(PHI), 0), back @ Z  # ground normal and forward as seen by the leaned bike
plate('satin', hull([(0.024, 0.0, 0.015), (-0.024, 0.002, 0.014), (0.0, 0.0, 0.020)], 28), 0.006,
      Matrix.Translation(folded(FOOT) - gn * 0.004) @ Matrix((fw, gn.cross(fw), gn)).transposed().to_4x4(), 0.0015)
rod('satin', STAND - X * 0.020, STAND + X * 0.018, 0.0140, 16)
bolt(STAND + X * 0.017, X, 0.0095, 0.006, 'alu', 6)
part('body')
rbox('frame', STAND + vec(-0.016, -0.002, 0), (0.020, 0.040, 0.060), 0.006, 2)
F = frame(STAND + vec(0.006, 0.020, -0.012), vec(0.10, -0.06, -1), X)  # return spring
tube('finedge', [F @ Vector((math.cos(TAU * 9 * i / 60) * 0.0068, math.sin(TAU * 9 * i / 60) * 0.0068, 0.100 * i / 60)) for i in range(61)], 0.0016, 5)
# ------------------------------------------------------------------------------------------------ tank
part('body')
TANK = dict(  # keys along z: half width, top and bottom of the side profile
    w=[(0.133, 0.018), (0.150, 0.044), (0.200, 0.069), (0.300, 0.097), (0.400, 0.118), (0.500, 0.130), (0.555, 0.128), (0.582, 0.112), (0.598, 0.082), (0.606, 0.040)],
    top=[(0.133, 0.792), (0.140, 0.808), (0.153, 0.836), (0.180, 0.872), (0.212, 0.908), (0.270, 0.944), (0.330, 0.969), (0.400, 0.990), (0.470, 1.003), (0.530, 1.007), (0.572, 0.999), (0.594, 0.975), (0.606, 0.930)],
    bot=[(0.133, 0.782), (0.143, 0.769), (0.165, 0.7625), (0.250, 0.770), (0.350, 0.781), (0.450, 0.793), (0.540, 0.803), (0.575, 0.815), (0.596, 0.845), (0.606, 0.890)])


def tank_point(z, t):
    """Surface point; t = angle around the section, 0 = left side, 90 = top centre, 180 = right."""
    w, hi, lo = (curve1(TANK[k], z) for k in ('w', 'top', 'bot'))
    eq = lerp(lo, hi, 0.36)
    c, s = math.cos(D(t)), math.sin(D(t))
    p = 2.35 if s >= 0 else 4.2
    y = eq + (hi - eq if s >= 0 else eq - lo) * math.copysign(abs(s) ** (2 / p), s)
    return vec(math.copysign(abs(c) ** (2 / p), c) * w, y, z)


def tank_normal(z, t):
    a = tank_point(z, t + 1) - tank_point(z, t - 1)
    b = tank_point(z + 0.002, t) - tank_point(z - 0.002, t)
    n = a.cross(b).normalized()
    return n if n.dot(tank_point(z, t) - vec(0, 0.88, z)) > 0 else -n


def on_tank(z, y, s):
    """Point and normal where the tank side (s = 1 left) passes height y."""
    lo, hi = -80.0, 88.0
    for _ in range(40):
        m = (lo + hi) / 2
        if tank_point(z, m).y < y:
            lo = m
        else:
            hi = m
    p, n = tank_point(z, lo), tank_normal(z, lo)
    return vec(p.x * s, p.y, p.z), vec(n.x * s, n.y, n.z)


stations = [0.133 + 0.473 * (u - math.sin(TAU * u) / TAU * 0.85) for u in (i / 28 for i in range(29))]
loft('red', [[tank_point(z, 360 * j / 42) for j in range(42)] for z in stations])
# tunnel filler, weld flange along the bottom, rubber-mounted front and rear tabs
rbox('frame', vec(0, 0.772, 0.370), (0.110, 0.030, 0.300), 0.008, 1, rot=Matrix.Rotation(D(-6), 3, 'X'))
for s in SIDES:
    tube('gloss', [vec((curve1(TANK['w'], z) * 0.86) * s, curve1(TANK['bot'], z) - 0.0005, z) for z in [0.175 + 0.0395 * i for i in range(10)]], 0.0042, 6)
rbox('satin', vec(0, 0.802, 0.598), (0.090, 0.030, 0.034), 0.006, 2)
rbox('satin', vec(0, 0.758, 0.150), (0.060, 0.030, 0.040), 0.006, 2)
for s in SIDES:
    bolt(vec(0.045 * s, 0.802, 0.600), X * s, 0.0085, 0.006, 'alu')
    bolt(vec(0.030 * s, 0.758, 0.146), X * s, 0.0075, 0.005, 'alu')
# filler cap
CAP = tank_point(0.440, 90)
CN = tank_normal(0.440, 90)
lathe('gloss', [(-0.010, 0.0330), (0.001, 0.0330), (0.0025, 0.0318)], CAP, CN, 36)
lathe('alu', [(-0.004, 0.0290), (0.008, 0.0290), (0.0110, 0.0272), (0.0125, 0.0225), (0.0150, 0.0100), (0.0152, 0)], CAP, CN, 36)

# The rider's name is painted on these two patches at runtime (material bike_tank_name). They hug the tank side and their
# UVs run 0..1 left to right and bottom to top as seen from their own side.
NAME_Z, NAME_Y, NAME_W, NAME_H = 0.455, 0.892, 0.236, 0.088
DECALS = {}
for s, name in ((1, 'tank_name_l'), (-1, 'tank_name_r')):
    nu, nv = 16, 6
    verts, uvs, normals = [], [], []
    for j in range(nv + 1):
        for i in range(nu + 1):
            u, v = i / nu, j / nv
            y = NAME_Y + (v - 0.5) * NAME_H
            z = NAME_Z
            # walk along the surface instead of along z, so the lettering is not stretched where the tank curves in
            for _ in range(3):
                p0, _n = on_tank(NAME_Z, y, s)
                p1, _n = on_tank(z, y, s)
                want = (u - 0.5) * NAME_W * -s
                span = math.copysign(math.hypot(p1.x - p0.x, z - NAME_Z), z - NAME_Z) if abs(z - NAME_Z) > 1e-6 else 0.0
                z = NAME_Z + want if span == 0.0 else NAME_Z + (z - NAME_Z) * want / span
            p, n = on_tank(z, y, s)
            verts.append(p + n * 0.0008)
            normals.append(n)
            uvs.append((u, v))
    faces = [(j * (nu + 1) + i, j * (nu + 1) + i + 1, (j + 1) * (nu + 1) + i + 1, (j + 1) * (nu + 1) + i) for j in range(nv) for i in range(nu)]
    DECALS[name] = (verts, faces, uvs, normals)

# ------------------------------------------------------------------------------------------------ saddle
SADDLE = dict(
    w=[(-0.338, 0.050), (-0.330, 0.080), (-0.305, 0.112), (-0.250, 0.138), (-0.180, 0.146), (-0.100, 0.138), (-0.030, 0.120), (0.040, 0.094), (0.090, 0.072), (0.118, 0.060), (0.130, 0.046)],
    top=[(-0.338, 0.704), (-0.330, 0.730), (-0.310, 0.762), (-0.285, 0.782), (-0.255, 0.790), (-0.222, 0.785), (-0.185, 0.768), (-0.140, 0.748), (-0.090, 0.738), (-0.045, 0.738), (0.000, 0.746), (0.050, 0.772), (0.085, 0.797), (0.108, 0.810), (0.122, 0.808), (0.130, 0.794)],
    bot=[(-0.338, 0.688), (-0.320, 0.668), (-0.280, 0.652), (-0.150, 0.642), (0.000, 0.646), (0.080, 0.654), (0.115, 0.672), (0.130, 0.700)])
ROLL0, ROLL1, ROLLS = 0.112, -0.196, 9  # tuck-and-roll panel: from, to, number of rolls


def saddle_seam(z):
    """Angle on the section where the rolled panel ends (measured from the side)."""
    return lerp(12, 66, smooth((0.112 - z) / 0.36) ** 0.9)


def saddle_point(z, t, grow=0.0):
    """Surface point, same angles as tank_point, raised by grow; the rolls are pressed into the panel here."""
    w, hi, lo = (curve1(SADDLE[k], z) for k in ('w', 'top', 'bot'))
    mid = lerp(lo, hi, 0.46)
    c, s = math.cos(D(t)), math.sin(D(t))
    p = 2.5
    dish = 0.012 * smooth((0.06 - z) / 0.08) * smooth((z + 0.20) / 0.10)  # hollow where the rider sits
    x = math.copysign(abs(c) ** (2 / p), c) * w
    y = mid + ((hi - mid) if s > 0 else (mid - lo)) * math.copysign(abs(s) ** (2 / p), s)
    if s > 0:
        y += dish * (x / w) ** 2 * 1.5 * s
        a = abs(90 - t)
        if ROLL1 <= z <= ROLL0:
            f = (ROLL0 - z) / (ROLL0 - ROLL1) * ROLLS % 1.0
            k = smooth((90 - saddle_seam(z) - a) / 5)
            grow += (0.0075 * math.sin(math.pi * f) ** 0.55 - 0.0030) * k
    n = vec(c / w, s / max(hi - mid, 0.02), 0).normalized()
    return vec(x, y, z) + n * grow


zs = []
for r in range(ROLLS):
    zs += [lerp(ROLL0, ROLL1, (r + f) / ROLLS) for f in (0.0, 0.12, 0.34, 0.66, 0.88)]
zs = [0.130, 0.127, 0.121] + zs + [ROLL1, -0.205, -0.220, -0.238, -0.256, -0.274, -0.290, -0.304, -0.316, -0.326, -0.334, -0.338]
loft('leather', [[saddle_point(z, 360 * j / 32) for j in range(32)] for z in zs])
for s in SIDES:
    path = [(z, saddle_seam(z)) for z in [lerp(0.112, -0.196, i / 26) for i in range(27)]]
    path += [(lerp(-0.196, -0.214, i / 4), lerp(saddle_seam(-0.196), 90, (i / 4) ** 0.8)) for i in range(1, 5)]
    tube('seam', [saddle_point(z, t if s > 0 else 180 - t, 0.0012) for z, t in path], 0.0030, 5)
    tube('seam', [saddle_point(lerp(0.124, -0.330, i / 36), -14 if s > 0 else 194, 0.0008) for i in range(37)], 0.0034, 5)
rbox('frame', vec(0, 0.652, -0.110), (0.200, 0.024, 0.360), 0.010, 1)
bolt(RF.point(84, 0, 0.4125), RF.point(84, 0, 1) - RF.at, 0.0085, 0.006, 'alu')

# ------------------------------------------------------------------------------------------------ tail
# slim stop light on the fender edge
TA = 133.0
TLP = RF.point(TA, 0, 0.372)
tn = (RF.point(TA, 0, 1) - RF.at).normalized()
tt = vec(0, math.cos(D(TA)), -math.sin(D(TA)))  # along the fender, towards its edge
R_T = Matrix((X, tn, X.cross(tn))).transposed()
rbox('gloss', TLP + tt * 0.004, (0.128, 0.030, 0.020), 0.007, 3, rot=R_T)
rbox('taillight', TLP + tt * 0.016 - tn * 0.001, (0.112, 0.021, 0.014), 0.006, 3, rot=R_T)
bolt(RF.point(118, 0, 0.3945), RF.point(118, 0, 1) - RF.at, 0.0065, 0.004, 'alu')

# licence plate on the left, carried by an arm from the strut; it faces the rear
PX, PY, PZ = 0.222, 0.462, -0.566
tube('satin', [vec(0.126, 0.588, -0.540), vec(0.132, 0.500, -0.552), vec(0.132, 0.415, -0.556)], 0.0100, 10, bend=0.04)
rbox('satin', vec(0.150, 0.462, -0.556), (0.050, 0.070, 0.012), 0.004, 2)
PL = Matrix((-X, Y, -Z)).transposed().to_4x4()
PL.translation = vec(PX, PY, PZ)
rbox('satin', PL @ Vector((0, 0, -0.003)), (0.184, 0.108, 0.006), 0.0025, 1, rot=PL.to_3x3())
plate('plate', rrect(0.176, 0.100, 0.010, 4), 0.0025, PL, 0.0008)
for x in (-0.066, 0.066):
    bolt(PL @ Vector((x, 0.038, 0.0025)), -Z, 0.0045, 0.003)
rbox('satin', vec(PX, PY + 0.062, PZ - 0.008), (0.060, 0.014, 0.026), 0.004, 2)


def lettering(text, size, M, finish, depth):
    """Raised text from Blender's built-in font, centred on M's origin."""
    cu = bpy.data.curves.new('text', 'FONT')
    cu.body, cu.size, cu.align_x, cu.align_y, cu.resolution_u = text, size, 'CENTER', 'CENTER', 2
    cu.extrude, cu.offset = depth / 2, 0.0016
    ob = bpy.data.objects.new('text', cu)
    bpy.context.scene.collection.objects.link(ob)
    bpy.context.view_layer.update()
    me = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
    verts = [M @ Vector((v.co.x, v.co.y, v.co.z + depth / 2)) for v in me.vertices]
    emit(finish, verts, [tuple(p.vertices) for p in me.polygons])
    ob.to_mesh_clear()
    bpy.data.objects.remove(ob, do_unlink=True)


lettering('NUDGI', 0.050, PL @ Matrix.Translation((0, -0.006, 0.0023)), 'print', 0.0016)


# ------------------------------------------------------------------------------------------------ where the helmet stands
def tank_top(x, z):
    """Height of the paint under a point, or None beside the tank."""
    w, hi, lo = (curve1(TANK[k], z) for k in ('w', 'top', 'bot'))
    if not TANK['w'][0][0] < z < TANK['w'][-1][0] or abs(x) >= w:
        return None
    eq = lerp(lo, hi, 0.36)
    return eq + (hi - eq) * (1 - (abs(x) / w) ** 2.35) ** (1 / 2.35)


def settle(z0, w=0.25, d=0.30):
    """Put a helmet's base ring down around z0: for every pitch it touches at some height, and the lowest pose is the stable one."""
    best = None
    for k in range(81):
        rot = Matrix.Rotation(D(5 - k * 0.5), 3, 'X')
        touch = []
        for i in range(48):
            q = rot @ vec(math.cos(TAU * i / 48) * w / 2, 0, math.sin(TAU * i / 48) * d / 2)
            h = tank_top(q.x, q.z + z0)
            if h is not None:
                touch.append(h - q.y)
        if touch and (best is None or max(touch) < best[0]):
            best = (max(touch), rot)
    return best


REST_Z = 0.385  # the ring goes round the filler cap and stays clear of the bars
low, tilt = settle(REST_Z)
HELMET_REST = Matrix.Translation(vec(0, low, REST_Z)) @ tilt.to_4x4()
# ------------------------------------------------------------------------------------------------ meshes
for obj in list(bpy.context.scene.objects):
    bpy.data.objects.remove(obj, do_unlink=True)
TO_BL = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))  # contract space -> Blender


def reflection_map(name, contrast, soft, mean, size=128):
    """What polished metal shows in side profile, as a picture indexed by the surface normal (u = forward, v = up).

    The view direction is known (the bike is always seen from its side), so the mirrored direction follows from the normal
    alone: bright overhead softbox, dark horizon line, lit floor, dark cards left and right, everything behind the bike dark."""
    def step(a, b, t):
        return smooth((t - a) / (b - a))
    px = []
    for j in range(size):
        for i in range(size):
            z, y = (i + 0.5) / size * 2 - 1, (j + 0.5) / size * 2 - 1
            k = math.hypot(y, z)
            if k > 0.999:
                y, z = y / k * 0.999, z / k * 0.999
            x = math.sqrt(1 - y * y - z * z)
            ry, rz, rx = 2 * x * y, 2 * x * z, 2 * x * x - 1
            e = math.degrees(math.asin(max(-1, min(1, ry))))
            az = abs(math.degrees(math.atan2(rz, rx)))
            s = 2.5 * soft
            sky = 0.60 + 0.40 * step(4, 34, e) - 0.16 * step(60, 90, e)
            floor = 0.50 - 0.22 * step(20, 75, -e)
            v = lerp(floor, sky, step(-9 - s, -9 + s, e))
            v *= 1 - 0.86 * step(-18 - s, -16 + s, e) * (1 - step(-6 - s, -3 + s, e))         # horizon
            level = 1 - step(20, 50, abs(e))
            v *= 1 - 0.72 * level * step(33 - s, 40 + s, az) * (1 - step(52 - s, 60 + s, az))  # cards
            v = lerp(v, 1.0, 0.5 * level * step(62, 78, az) * (1 - step(100, 125, az)))
            v *= lerp(1.0, 0.22, step(0.05, 0.95, -rx))                                        # behind the bike
            v = min(1.0, lerp(mean, v + mean - 0.56, contrast))
            cool = step(-12, 12, e)
            px += [v * lerp(1.0, 0.955, cool), v * lerp(0.965, 0.985, cool), v * lerp(0.91, 1.0, cool), 1.0]
    img = bpy.data.images.new(name, size, size)
    img.colorspace_settings.name = 'sRGB'
    img.pixels.foreach_set([((1.055 * c ** (1 / 2.4) - 0.055) if c > 0.0031308 else c * 12.92) for c in px])
    img.pack()
    return img


def make_material(name, metal, rough, coat=0.0, emit=None, strength=0.0, alpha=1.0, shine=None):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    p = m.node_tree.nodes['Principled BSDF']
    p.inputs['Base Color'].default_value = (1, 1, 1, 1)
    p.inputs['Metallic'].default_value = metal
    p.inputs['Roughness'].default_value = rough
    p.inputs['Coat Weight'].default_value = coat
    p.inputs['Coat Roughness'].default_value = 0.04
    if shine:
        tex = m.node_tree.nodes.new('ShaderNodeTexImage')
        tex.image = reflection_map(name, *shine)
        tex.extension = 'EXTEND'
        m.node_tree.links.new(tex.outputs['Color'], p.inputs['Base Color'])
    if emit:
        p.inputs['Emission Color'].default_value = (*linear(emit), 1)
        p.inputs['Emission Strength'].default_value = strength
    if alpha < 1:
        p.inputs['Alpha'].default_value = alpha
        m.surface_render_method = 'BLENDED'
    m.use_backface_culling = True
    return m


def name_material():
    """Empty, fully transparent decal; the app replaces its texture with the owner's name."""
    m = bpy.data.materials.get('bike_tank_name')
    if m:
        return m
    m = make_material('bike_tank_name', 0.0, 0.35, coat=1.0)
    img = bpy.data.images.new('blank', 4, 4, alpha=True)
    img.pixels.foreach_set([1.0, 1.0, 1.0, 0.0] * 16)
    img.pack()
    tex = m.node_tree.nodes.new('ShaderNodeTexImage')
    tex.image = img
    p = m.node_tree.nodes['Principled BSDF']
    m.node_tree.links.new(tex.outputs['Color'], p.inputs['Base Color'])
    m.node_tree.links.new(tex.outputs['Alpha'], p.inputs['Alpha'])
    m.surface_render_method = 'BLENDED'
    return m


def occlusion(objs):
    """Per-vertex ambient occlusion, each moving part against itself and whatever never moves relative to it."""
    rnd = random.Random(7)
    rays = []
    for i in range(40):  # cosine-weighted hemisphere
        u, a = (i + 0.5) / 40, TAU * i * 0.618034
        rays.append(Vector((math.sqrt(u) * math.cos(a), math.sqrt(u) * math.sin(a), math.sqrt(1 - u))))
    world = {}
    for name in objs:
        vs, fs = [], []
        for verts, faces, mat, _ in SOLID[name]:
            if mat in SEE_THROUGH:
                continue
            b = len(vs)
            vs += verts
            fs += [tuple(b + i for i in f) for f in faces]
        world[name] = (vs, fs)
    sees = {'body': ('body', 'wheel_rear'), 'steer': ('steer', 'wheel_front'), 'kickstand': ('kickstand',),
            'wheel_front': ('wheel_front',), 'wheel_rear': ('wheel_rear',)}
    out = {}
    for name, obj in objs.items():
        vs, fs = [], []
        for other in sees[name]:
            b = len(vs)
            vs += world[other][0]
            fs += [tuple(b + i for i in f) for f in world[other][1]]
        tree = BVHTree.FromPolygons(vs, fs)
        me = obj.data
        inv = (TO_BL @ NODE[name] @ TO_BL.inverted()).inverted()
        back = TO_BL.inverted() @ inv.inverted()
        rot = back.to_3x3()
        ao = []
        for v in me.vertices:
            p, n = back @ v.co, (rot @ v.normal).normalized()
            a = rnd.random() * TAU
            t = n.orthogonal().normalized()
            b = n.cross(t)
            tx, ty = t * math.cos(a) + b * math.sin(a), b * math.cos(a) - t * math.sin(a)
            o = p + n * 0.0015
            occ = 0.0
            for r in rays:
                d = tx * r.x + ty * r.y + n * r.z
                hit = tree.ray_cast(o, d, 0.4)
                if hit[0] is not None:
                    occ += 1 - (hit[3] / 0.4) ** 0.5 * 0.75
            ao.append(1 - occ / len(rays))
        out[name] = ao
    return out


def looked_at(tree, lo, hi, step=0.005):
    """Faces met by a fine raster of parallel view rays from all around, level and from above."""
    seen = set()
    c = (lo + hi) / 2
    R = (hi - lo).length / 2 + 0.05
    for az in (90, -90, 72, -72, 108, -108, 45, -45, 135, -135, 0, 180):
        for el in (4, 20):
            d = vec(math.cos(D(el)) * math.sin(D(az)), math.sin(D(el)), math.cos(D(el)) * math.cos(D(az)))
            u = Y.cross(d).normalized()
            v = d.cross(u)
            ru, rv = (sum(abs(a[i]) * (hi[i] - lo[i]) / 2 for i in range(3)) for a in (u, v))
            for i in range(-int(ru / step), int(ru / step) + 1):
                for j in range(-int(rv / step), int(rv / step) + 1):
                    hit = tree.ray_cast(c + d * R + u * (i * step) + v * (j * step), -d, R * 2)
                    if hit[2] is not None:
                        seen.add(hit[2])
    return seen


def cull(name):
    """Drop faces nobody can ever see: backs of covers, inner fin surfaces, buried tube ends, undersides of the body.

    Bolted-on detail is modelled as whole solids, so about half of all faces are buried. A face stays if any of a few points on
    it can see out of its own moving part; the body is never seen from below."""
    verts, faces = [], []
    for vs, fs, mat, _ in PARTS[name]:
        b = len(verts)
        verts += vs
        if mat not in SEE_THROUGH:
            faces += [tuple(b + i for i in f) for f in fs]
    tree = BVHTree.FromPolygons(verts, faces)
    lo, hi = (vec(*(pick(v[i] for v in verts) for i in range(3))) for pick in (min, max))
    looked = looked_at(tree, lo, hi)
    dirs = []
    for i in range(420):  # even sphere, with the side view the app uses sampled three times as densely
        y = 1 - 2 * (i + 0.5) / 420
        a = TAU * i * 0.618034
        d = vec(math.cos(a) * math.sqrt(1 - y * y), y, math.sin(a) * math.sqrt(1 - y * y))
        if name in ('body', 'steer', 'kickstand') and d.y < -0.18:
            continue
        if abs(d.x) > 0.75 or i % 3 == 0:
            dirs.append(d)
    out, dropped, index = [], 0, -1
    for vs, fs, mat, tn in PARTS[name]:
        if mat == 'bike_rubber' and name.startswith('wheel'):  # a tyre is seen whole, and slivers between its grooves must not open
            out.append((vs, fs, mat, tn))
            index += len(fs)
            continue
        keep = []
        for f in fs:
            if mat not in SEE_THROUGH:
                index += 1
                if index in looked:
                    keep.append(f)
                    continue
            c = sum((vs[i] for i in f), Vector()) / len(f)
            n = (vs[f[1]] - vs[f[0]]).cross(vs[f[2]] - vs[f[0]])
            if len(f) == 4:
                n += (vs[f[2]] - vs[f[0]]).cross(vs[f[3]] - vs[f[0]])
            if n.length < 1e-14:
                continue
            n.normalize()
            seen = 0  # a single lucky ray through a gap is not worth a face
            for p in [c] + [c.lerp(vs[i], 0.75) for i in f]:
                o = p + n * 0.0002
                for d in dirs:
                    if d.dot(n) > 0.06 and tree.ray_cast(o, d, 6.0)[0] is None:
                        seen += 1
                        if seen == 3:
                            break
                if seen == 3:
                    break
            if seen == 3:
                keep.append(f)
        dropped += len(fs) - len(keep)
        used = sorted({i for f in keep for i in f})
        at = {i: k for k, i in enumerate(used)}
        if used:
            out.append(([vs[i] for i in used], [tuple(at[i] for i in f) for f in keep], mat, [tn[i] for i in used]))
    PARTS[name] = out
    return dropped


SEE_THROUGH = ('bike_glass',)
UNSHADED = (TINT['plate'], TINT['amber'], TINT['mirror'])  # show their own colour, not the painted reflection


def build_mesh(name, mats):
    verts, faces, slots, tints, used = [], [], [], [], []
    inv = NODE[name].inverted()
    for vs, fs, mat, tn in PARTS[name]:
        if mat not in used:
            used.append(mat)
        b = len(verts)
        verts += [TO_BL @ (inv @ v) for v in vs]
        faces += [tuple(b + i for i in f) for f in fs]
        slots += [used.index(mat)] * len(fs)
        tints += tn
    me = bpy.data.meshes.new(name + '_geo')
    me.from_pydata(verts, [], faces)
    for m in used:
        me.materials.append(mats[m])
    me.polygons.foreach_set('material_index', slots)
    me.polygons.foreach_set('use_smooth', [True] * len(faces))
    me.update()
    me.set_sharp_from_angle(angle=D(56))
    obj = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(obj)
    mod = obj.modifiers.new('wn', 'WEIGHTED_NORMAL')
    mod.keep_sharp = True
    mod.weight = 70
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier='wn')
    uv = me.uv_layers.new(name='UV')  # indexes the reflection map, see reflection_map
    rot = (TO_BL @ NODE[name] @ TO_BL.inverted()).to_3x3()
    co = [v.co.copy() for v in me.vertices]
    flat = []
    for loop, cn in zip(me.loops, me.corner_normals):
        n = TO_BL.inverted().to_3x3() @ (rot @ Vector(cn.vector))
        if name.startswith('wheel'):  # wheels spin: shade by radial and tangential direction, so no highlight turns with them
            p = co[loop.vertex_index]
            rad = Vector((0, p.y, p.z)).normalized()
            n = vec(0, Vector(cn.vector).dot(rad) * 0.7, Vector(cn.vector).dot(X.cross(rad)) * 0.6)
        if tints[loop.vertex_index] in UNSHADED:
            n = vec(0, 0.6, 0)
        flat += [0.5 + 0.5 * n.z, 0.5 + 0.5 * n.y]
    uv.data.foreach_set('uv', flat)
    return obj, tints


MATS = {k: make_material(k, **v) for k, v in MATERIALS.items()}
OBJ, TINTS = {}, {}
zs = [v.z for n in ('body', 'wheel_rear', 'steer', 'wheel_front') for c in PARTS[n] for v in c[0]]
SOLID = {n: list(c) for n, c in PARTS.items()}  # whole solids still cast occlusion after culling
for name in PARTS:
    if PARTS[name]:
        if not FAST:
            print('BIKE CULL', name, cull(name))
        OBJ[name], TINTS[name] = build_mesh(name, MATS)
AO = occlusion(OBJ) if not FAST else {}
for name, obj in OBJ.items():
    me = obj.data
    attr = me.color_attributes.new('Color', 'BYTE_COLOR', 'POINT')
    flat = []
    for i, t in enumerate(TINTS[name]):
        k = AO[name][i] if AO and t != TINT['steel'] else 1.0  # drilled discs: occlusion at the holes would smear across the face
        k = 0.16 + 0.84 * smooth(k * 1.3)
        flat += [t[0] * k, t[1] * k, t[2] * k, 1.0]
    attr.data.foreach_set('color', flat)
    me.color_attributes.active_color = attr
    me.color_attributes.render_color_index = 0

# ------------------------------------------------------------------------------------------------ nodes
def empty(name, parent, matrix):
    o = bpy.data.objects.new(name, None)
    o.empty_display_size = 0.05
    bpy.context.scene.collection.objects.link(o)
    place(o, parent, matrix)
    return o


WORLD = {}


def place(obj, parent, matrix):
    """matrix is the node's pose in contract world space; glTF gets it relative to the parent."""
    WORLD[obj.name] = matrix
    obj.parent = parent
    local = WORLD[parent.name].inverted() @ matrix if parent else matrix
    obj.matrix_basis = TO_BL @ local @ TO_BL.inverted()


def along(at, x, up=Y):
    """Pose with local X along x."""
    x = Vector(x).normalized()
    y = (up - x * up.dot(x)).normalized()
    m = Matrix((x, y, x.cross(y))).transposed().to_4x4()
    m.translation = Vector(at)
    return m


bike = empty('bike', None, Matrix.Identity(4))
for name in ('body', 'wheel_rear', 'steer', 'kickstand'):
    place(OBJ[name], bike, NODE[name])
place(OBJ['wheel_front'], OBJ['steer'], NODE['wheel_front'])
empty('seat', bike, Matrix.Translation(SEAT))
for s, n in ((1, 'l'), (-1, 'r')):
    empty('grip_' + n, OBJ['steer'], along(vec(GRIP.x * s, GRIP.y, GRIP.z), vec(GRIP_DIR.x * s, GRIP_DIR.y, GRIP_DIR.z)))
    empty('board_' + n, bike, Matrix.Translation(vec(BOARD.x * s, BOARD.y, BOARD.z)))
for i, m in enumerate(OUTLETS):  # local +Z points out of the pipe
    empty(f'exhaust_{i + 1}', bike, m)
empty('helmet_rest', bike, HELMET_REST)
OBJ['kickstand']['deployDeg'] = DEPLOY
for name, (verts, faces, uvs, normals) in DECALS.items():
    me = bpy.data.meshes.new(name + '_geo')
    me.from_pydata([TO_BL @ v for v in verts], [], faces)
    me.materials.append(name_material())
    me.polygons.foreach_set('use_smooth', [True] * len(faces))
    uv = me.uv_layers.new(name='UV')
    for loop in me.loops:
        uv.data[loop.index].uv = uvs[loop.vertex_index]
    me.normals_split_custom_set_from_vertices([(TO_BL.to_3x3() @ n) for n in normals])
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    place(o, OBJ['body'], Matrix.Identity(4))
    o['aspect'] = round(NAME_W / NAME_H, 4)
bike['wheelR'] = [R_FRONT, R_REAR]
bike['noseZ'] = round(max(zs), 4)
bike['tailZ'] = round(min(zs), 4)
bike['leanDeg'] = LEAN



def compact(path):
    """Store colours as bytes and texture coordinates as 16-bit integers: plain glTF, a fifth smaller, no visible difference."""
    blob = open(path, 'rb').read()
    n = struct.unpack_from('<I', blob, 12)[0]
    doc = json.loads(blob[20:20 + n])
    data = blob[28 + n:]
    roles = {a: key.split('_')[0] for m in doc['meshes'] for pr in m['primitives'] for key, a in pr['attributes'].items()}
    chunks = {}
    for i, acc in enumerate(doc['accessors']):
        view = doc['bufferViews'][acc['bufferView']]
        raw = data[view.get('byteOffset', 0):view.get('byteOffset', 0) + view['byteLength']]
        if roles.get(i) == 'COLOR' and acc['componentType'] == 5123:
            v = array.array('H', raw)
            chunks[acc['bufferView']] = bytes((c + 128) // 257 for c in v)
            acc['componentType'] = 5121
        elif roles.get(i) == 'TEXCOORD' and acc['componentType'] == 5126:
            v = array.array('f', raw)
            chunks[acc['bufferView']] = array.array('H', (round(min(max(c, 0.0), 1.0) * 65535) for c in v)).tobytes()
            acc['componentType'], acc['normalized'] = 5123, True
            acc.pop('min', None), acc.pop('max', None)
    out = bytearray()
    for i, view in enumerate(doc['bufferViews']):
        raw = chunks.get(i, data[view.get('byteOffset', 0):view.get('byteOffset', 0) + view['byteLength']])
        view['byteOffset'], view['byteLength'] = len(out), len(raw)
        out += raw + b'\0' * (-len(raw) % 4)
    doc['buffers'][0]['byteLength'] = len(out)
    head = json.dumps(doc, separators=(',', ':')).encode()
    head += b' ' * (-len(head) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 28 + len(head) + len(out)) + struct.pack('<II', len(head), 0x4E4F534A) + head + struct.pack('<II', len(out), 0x004E4942) + out)


bpy.ops.export_scene.gltf(
    filepath=OUT_GLB, export_format='GLB', export_yup=True, export_apply=False, export_extras=True, export_animations=False,
    export_skins=False, export_morph=False, export_texcoords=True, export_normals=True, export_vertex_color='ACTIVE',
    export_all_vertex_colors=False, export_cameras=False, export_lights=False,
)
compact(OUT_GLB)
tris = {n: sum(len(f) - 2 for c in PARTS[n] for f in c[1]) for n in PARTS}
print('BIKE GLB', OUT_GLB, os.path.getsize(OUT_GLB), 'bytes')
print('BIKE TRIS', sum(tris.values()), tris)
print('BIKE CALLS', sum(len(o.data.materials) for o in OBJ.values()), {n: len(o.data.materials) for n, o in OBJ.items()})
print('BIKE EXTRAS', dict(noseZ=bike['noseZ'], tailZ=bike['tailZ'], leanDeg=LEAN, deployDeg=DEPLOY))
if OUT_BLEND:
    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(OUT_BLEND))
