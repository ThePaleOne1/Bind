"""Snap variant: when the card is locally brighter than its surround, only accept bright-inside steps
(rejects the sleeve rim, a dark->bright step sitting a few px outside the card). usage: sign_exp.py coarse refine"""
import sys, os, math, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval(sys.argv[1]); sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider']); run = lambda x: sess.run(None, {'patch': x})[0]

def snap2(grey, quad_px, mode='cond', margin=0.12, rng=0.008, thresh=0.02, inner=0.03, nsamp=25, guard=0.03):
    H, W = grey.shape
    def g(x, y):
        xi = 0 if x < 0 else W - 1 if x >= W - 1 else int(round(x)); yi = 0 if y < 0 else H - 1 if y >= H - 1 else int(round(y))
        return grey[yi, xi]
    P = quad_px; cw = (np.hypot(*(P[1] - P[0])) + np.hypot(*(P[2] - P[3]))) / 2; cx, cy = P.mean(0); step = max(0.0015, 0.5 / cw); lines = []
    for s in range(4):
        a, b = P[s], P[(s + 1) % 4]; nx, ny = -(b[1] - a[1]), b[0] - a[0]; nl = math.hypot(nx, ny); nx /= nl; ny /= nl; mx, my = (a + b) / 2
        if (cx - mx) * nx + (cy - my) * ny < 0: nx, ny = -nx, -ny
        pts = []
        for t in np.linspace(inner, 1 - inner, nsamp):
            px, py = a + (b - a) * t
            if mode == 'always': want = 1
            else:
                ins = np.mean([g(px + nx * k * cw, py + ny * k * cw) for k in (0.015, 0.02, 0.025, 0.03)]); out = np.mean([g(px - nx * k * cw, py - ny * k * cw) for k in (0.015, 0.02, 0.025, 0.03)])
                want = 1 if ins - out > margin else (-1 if (mode == 'both' and out - ins > margin) else 0)
            best, bo = 0, None; o = -rng
            while o <= rng + 1e-12:
                d = g(px + nx * (o + 0.003) * cw, py + ny * (o + 0.003) * cw) - g(px + nx * (o - 0.003) * cw, py + ny * (o - 0.003) * cw)
                if want and d * want < 0: d = 0
                v = abs(d) * (1 - 0.3 * abs(o) / rng)
                if v > best: best, bo = v, o
                o += step
            if bo is not None and best >= thresh: pts.append((px + nx * bo * cw, py + ny * bo * cw, bo))
        l = math.hypot(*(b - a))
        if len(pts) < 4: lines.append((a[0], a[1], (b[0] - a[0]) / l, (b[1] - a[1]) / l)); continue
        os_ = sorted(p[2] for p in pts); mo = os_[len(os_) // 2]; u = [p for p in pts if abs(p[2] - mo) <= rng * 0.5]
        if len(u) < 4: u = pts
        u = np.array(u)[:, :2]; sx, sy = u.mean(0); dx, dy = u[:, 0] - sx, u[:, 1] - sy
        ang = 0.5 * math.atan2(2 * (dx * dy).sum(), (dx * dx).sum() - (dy * dy).sum()); lines.append((sx, sy, math.cos(ang), math.sin(ang)))
    def meet(L1, L2):
        den = L1[2] * L2[3] - L1[3] * L2[2]
        if abs(den) < 1e-9: return None
        t = ((L2[0] - L1[0]) * L2[3] - (L2[1] - L1[1]) * L2[2]) / den; return np.array([L1[0] + L1[2] * t, L1[1] + L1[3] * t])
    c = [meet(lines[3], lines[0]), meet(lines[0], lines[1]), meet(lines[1], lines[2]), meet(lines[2], lines[3])]
    if any(p is None for p in c): return quad_px
    c = np.array(c)
    if any(np.hypot(*(c[i] - P[i])) > cw * guard for i in range(4)): return quad_px
    return c

grp = lambda k: 'black' if k.split('/')[0] in ('cxk1rg', 'kqczd2') else ('tan' if k.split('/')[0] in ('axi158', 'qpc46l', 'm2x7bz') else 'hand')
A = [(r, refine_pts(run, r['im'], r['coarse'])) for r in real]
def score(tag, F):
    s = f'{tag:22s}'
    for name in ('black', 'tan', 'hand', 'all'):
        E = np.array([px_err(F(r, a), r['truth'], r['W'], r['H']) for r, a in A if name == 'all' or grp(r['key']) == name])
        s += f" | {name} n={len(E):3d} pass {(E.max(1) <= 3).sum():3d} ≤5 {(E.max(1) <= 5).sum():3d} med {np.median(E):.2f}"
    print(s)
score('current', lambda r, a: snap(r['grey'], a))
for mode in ('always', 'cond', 'both'):
    for m in ((0.08, 0.12, 0.2) if mode != 'always' else (0,)):
        score(f'{mode} margin={m}', lambda r, a, mode=mode, m=m: snap2(r['grey'], a, mode=mode, margin=m))
