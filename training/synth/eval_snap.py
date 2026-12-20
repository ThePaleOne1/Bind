"""Evaluate a corner model (+ the snap stage, ported from corners.ts) on the hand-marked corpus frames.
usage: eval_snap.py model.onnx [model2.onnx ...]"""
import sys, os, io, json, math
import numpy as np, onnxruntime as ort
from PIL import Image
sys.stdout.reconfigure(encoding='utf-8')
CORPUS = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
IW, IH, OW, OH = 192, 256, 96, 128
JIG = ('m2x7bz', 'z8icmf', 'qpc46l')

BAD_LABELS = set()
def load_real():
    labels = json.load(io.open(os.path.join(CORPUS, 'labels.json'), encoding='utf-8'))['labels']
    out = []
    for k, v in labels.items():
        if not v.get('verified') or k in BAD_LABELS: continue
        b, f = k.split('/'); p = os.path.join(CORPUS, b, f)
        if not os.path.exists(p): continue
        im = Image.open(p).convert('RGB')
        out.append((k, im, np.array(v['quad'], dtype=np.float64), 'jig' if b in JIG else 'hand', bool(v.get('cropped'))))
    return out

def net_corners(sess, im):
    x = np.asarray(im.resize((IW, IH), Image.BILINEAR), dtype=np.float32).transpose(2, 0, 1)[None] / 255
    heat = sess.run(None, {'frame': x})[0][0]
    pts, conf = [], []
    for c in range(4):
        h = heat[c]; py, px = np.unravel_index(np.argmax(h), h.shape); pk = h[py, px]
        y0, y1 = max(0, py - 3), min(OH - 1, py + 3); x0, x1 = max(0, px - 3), min(OW - 1, px + 3)
        win = h[y0:y1 + 1, x0:x1 + 1]; w = np.exp(40 * (win - pk))
        ys, xs = np.mgrid[y0:y1 + 1, x0:x1 + 1]
        pts.append(((w * (xs + 0.5)).sum() / w.sum() / OW, (w * (ys + 0.5)).sum() / w.sum() / OH)); conf.append(float(pk))
    return np.array(pts), conf

def snap(grey, quad_px, rng=0.008, thresh=0.02, inner=0.03, nsamp=25, guard=0.03):
    """quad_px: (4,2) pixels. grey: HxW float array."""
    H, W = grey.shape
    def g(x, y):
        xi = 0 if x < 0 else W - 1 if x >= W - 1 else int(round(x)); yi = 0 if y < 0 else H - 1 if y >= H - 1 else int(round(y))
        return grey[yi, xi]
    P = quad_px
    cw = (np.hypot(*(P[1] - P[0])) + np.hypot(*(P[2] - P[3]))) / 2
    cx, cy = P.mean(0)
    step = max(0.0015, 0.5 / cw)
    lines = []
    for s in range(4):
        a, b = P[s], P[(s + 1) % 4]
        nx, ny = -(b[1] - a[1]), b[0] - a[0]; nl = math.hypot(nx, ny); nx /= nl; ny /= nl
        mx, my = (a + b) / 2
        if (cx - mx) * nx + (cy - my) * ny < 0: nx, ny = -nx, -ny
        pts = []
        for t in np.linspace(inner, 1 - inner, nsamp):
            px, py = a + (b - a) * t
            best, bo = 0, None
            o = -rng
            while o <= rng + 1e-12:
                d = g(px + nx * (o + 0.003) * cw, py + ny * (o + 0.003) * cw) - g(px + nx * (o - 0.003) * cw, py + ny * (o - 0.003) * cw)
                v = abs(d) * (1 - 0.3 * abs(o) / rng)
                if v > best: best, bo = v, o
                o += step
            if bo is not None and best >= thresh: pts.append((px + nx * bo * cw, py + ny * bo * cw, bo))
        l = math.hypot(*(b - a))
        if len(pts) < 4: lines.append((a[0], a[1], (b[0] - a[0]) / l, (b[1] - a[1]) / l)); continue
        os_ = sorted(p[2] for p in pts); mo = os_[len(os_) // 2]
        u = [p for p in pts if abs(p[2] - mo) <= rng * 0.5]
        if len(u) < 4: u = pts
        u = np.array(u)[:, :2]; sx, sy = u.mean(0)
        dx, dy = u[:, 0] - sx, u[:, 1] - sy
        ang = 0.5 * math.atan2(2 * (dx * dy).sum(), (dx * dx).sum() - (dy * dy).sum())
        lines.append((sx, sy, math.cos(ang), math.sin(ang)))
    def meet(L1, L2):
        den = L1[2] * L2[3] - L1[3] * L2[2]
        if abs(den) < 1e-9: return None
        t = ((L2[0] - L1[0]) * L2[3] - (L2[1] - L1[1]) * L2[2]) / den
        return np.array([L1[0] + L1[2] * t, L1[1] + L1[3] * t])
    c = [meet(lines[3], lines[0]), meet(lines[0], lines[1]), meet(lines[1], lines[2]), meet(lines[2], lines[3])]
    if any(p is None for p in c): return quad_px
    c = np.array(c)
    if any(np.hypot(*(c[i] - P[i])) > cw * guard for i in range(4)): return quad_px
    return c

def to_grey(im):
    a = np.asarray(im, dtype=np.float64) / 255
    return a[..., 0] * 0.299 + a[..., 1] * 0.587 + a[..., 2] * 0.114

def px_err(pred_f, truth_f):
    d = pred_f - truth_f
    return np.sqrt((d[:, 0] * 540) ** 2 + (d[:, 1] * 720) ** 2)

def report(tag, errs, rigs):
    E = np.array(errs); R = np.array(rigs)
    def line(sel, name):
        e = E[sel]; a = e.flatten()
        return f'   {name:4s} n={len(e):3d} median {np.median(a):.2f}px  corners≤3 {np.mean(a <= 3) * 100:3.0f}%  frames all≤3 {np.sum((e <= 3).all(1)):2d}/{len(e)}  all≤5 {np.sum((e <= 5).all(1)):2d}  worst-corner median {np.median(e.max(1)):.1f}px'
    print(tag); print(line(np.ones(len(E), bool), 'all')); print(line(R == 'jig', 'jig')); print(line(R == 'hand', 'hand'))

if __name__ == '__main__':
    data = load_real()
    greys = [(k, to_grey(im)) for k, im, *_ in data]
    for mp in sys.argv[1:]:
        sess = ort.InferenceSession(mp, providers=['CPUExecutionProvider'])
        raw, snapped, rigs = [], [], []
        for (k, im, truth, rig, cropped), (_, grey) in zip(data, greys):
            W, H = im.size
            q, conf = net_corners(sess, im)
            raw.append(px_err(q, truth)); rigs.append(rig)
            qp = q * [W, H]
            sq = snap(grey, qp) / [W, H]
            snapped.append(px_err(sq, truth))
        report(f'{os.path.basename(mp)} raw', raw, rigs)
        report(f'{os.path.basename(mp)} +snap', snapped, rigs)
