"""Second-stage corner refiner. Given a coarse corner (from the heatmap network), looks at a 64x64
patch of the frame at full resolution around it and says exactly where the corner is. Every corner
is flipped into a top-left pose so one network serves all four. Trained on patches of the synthetic
frames (true corner anywhere within ±16 px of the patch centre), validated on the hand-marked corpus
frames starting from the coarse network's own corners.

usage: refine.py extract            -> patches.npz
       refine.py train [epochs] [resume]
       refine.py eval  [coarse.onnx] [refine.onnx]
"""
import sys, os, io, json, glob, math, time, random
import numpy as np
from PIL import Image
sys.stdout.reconfigure(encoding='utf-8')
HERE = os.path.dirname(os.path.abspath(__file__)); DATA = os.path.join(HERE, 'data')
CORPUS = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
S = 96          # stored patch
P = 64          # network input
OHW = 32        # heatmap (stride 2)
FLIPX = [False, True, True, False]; FLIPY = [False, False, True, True]   # tl tr br bl → top-left pose

def canon(patch, c):
    """patch (H,W,3) around corner c → top-left pose."""
    if FLIPX[c]: patch = patch[:, ::-1]
    if FLIPY[c]: patch = patch[::-1]
    return np.ascontiguousarray(patch)

def extract():
    X, Y, M = [], [], []
    for lp in sorted(glob.glob(os.path.join(DATA, 'labels-*.json'))):
        labels = json.load(io.open(lp, encoding='utf-8'))
        for fn, q in labels.items():
            p = os.path.join(DATA, fn)
            if not os.path.exists(p): continue
            im = Image.open(p).convert('RGB'); W, H = im.size
            for c in range(4):
                tx, ty = q[c][0] * W, q[c][1] * H
                if tx < -6 or ty < -6 or tx > W + 6 or ty > H + 6: continue
                cx, cy = int(round(tx)), int(round(ty))
                patch = np.asarray(im.crop((cx - S // 2, cy - S // 2, cx + S // 2, cy + S // 2)))
                rx, ry = tx - cx, ty - cy
                if FLIPX[c]: rx = -rx
                if FLIPY[c]: ry = -ry
                X.append(canon(patch, c)); Y.append((rx, ry)); M.append(c)
        print(lp, len(X), flush=True)
    np.savez(os.path.join(HERE, 'patches.npz'), X=np.stack(X), Y=np.array(Y, dtype=np.float32), M=np.array(M, dtype=np.int8))
    print('saved', len(X))

# ---------------- model ----------------
import torch, torch.nn as nn, torch.nn.functional as F
class Block(nn.Module):
    def __init__(self, i, o):
        super().__init__()
        self.c = nn.Sequential(nn.Conv2d(i, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(inplace=True), nn.Conv2d(o, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(inplace=True))
    def forward(self, x): return self.c(x)
class RNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.d1 = Block(3, 24); self.d2 = Block(24, 48); self.d3 = Block(48, 96); self.d4 = Block(96, 128)
        self.u3 = Block(128 + 96, 96); self.u2 = Block(96 + 48, 48)
        self.out = nn.Conv2d(48, 1, 1)
    def forward(self, x):
        a = self.d1(x); b = self.d2(F.max_pool2d(a, 2)); c = self.d3(F.max_pool2d(b, 2)); d = self.d4(F.max_pool2d(c, 2))
        u = self.u3(torch.cat([F.interpolate(d, scale_factor=2, mode='nearest'), c], 1))
        u = self.u2(torch.cat([F.interpolate(u, scale_factor=2, mode='nearest'), b], 1))
        return self.out(u)      # (B,1,32,32)

def soft_argmax(hm, beta=40.0):
    B = hm.shape[0]; p = F.softmax(hm.view(B, -1) * beta, dim=-1).view(B, OHW, OHW)
    ys = (torch.arange(OHW, dtype=hm.dtype) + 0.5) / OHW; xs = ys
    return torch.stack([(p.sum(1) * xs).sum(-1), (p.sum(2) * ys).sum(-1)], -1)    # fractions of the patch

def heat(fx, fy, sigma=1.2):
    ys, xs = np.mgrid[0:OHW, 0:OHW]
    return np.exp(-((xs + 0.5 - fx * OHW) ** 2 + (ys + 0.5 - fy * OHW) ** 2) / (2 * sigma ** 2)).astype(np.float32)

def make_batch(X, Y, idx, train=True):
    xs, ts = [], []
    for j in idx:
        ox, oy = (random.randint(0, S - P), random.randint(0, S - P)) if train else ((S - P) // 2, (S - P) // 2)
        patch = X[j][oy:oy + P, ox:ox + P].astype(np.float32) / 255
        if train:
            if random.random() < 0.5: patch = np.clip(patch * random.uniform(0.7, 1.3), 0, 1)
            if random.random() < 0.3: patch = np.clip(patch + np.random.normal(0, random.uniform(0.005, 0.03), patch.shape), 0, 1).astype(np.float32)
        # true corner in this crop: stored centre S/2 + residual, minus the crop origin
        tx = S / 2 + Y[j][0] - ox; ty = S / 2 + Y[j][1] - oy
        xs.append(patch.transpose(2, 0, 1)); ts.append((tx / P, ty / P))
    return torch.from_numpy(np.stack(xs)), torch.tensor(ts, dtype=torch.float32)

def train(epochs, resume=False, max_lr=2e-3):
    torch.set_num_threads(max(2, os.cpu_count() - 2))
    z = np.load(os.path.join(HERE, 'patches.npz')); X, Y = z['X'], z['Y']
    n = len(X); print('patches', X.shape, flush=True)
    net = RNet(); print('params', sum(p.numel() for p in net.parameters()), flush=True)
    ck = os.path.join(HERE, 'refine.pt')
    if resume and os.path.exists(ck): net.load_state_dict(torch.load(ck)); print('resumed', flush=True)
    bs = 64; steps = epochs * math.ceil(n / bs)
    opt = torch.optim.AdamW(net.parameters(), lr=1e-3, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=max_lr, total_steps=steps)
    idx = np.arange(n); real = load_real_eval()
    for ep in range(epochs):
        np.random.shuffle(idx); t0 = time.time(); tot = 0; nb = 0
        for i in range(0, n, bs):
            xb, tb = make_batch(X, Y, idx[i:i + bs])
            hb = torch.from_numpy(np.stack([heat(float(t[0]), float(t[1])) for t in tb]))[:, None]
            hm = net(xb)
            loss = F.mse_loss(hm, hb) * 100 + F.l1_loss(soft_argmax(hm), tb) * 10
            opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item(); nb += 1
        print(f'epoch {ep + 1}/{epochs} loss {tot / nb:.4f} {time.time() - t0:.0f}s', flush=True)
        torch.save(net.state_dict(), ck)
        evaluate_real(net, real)
    net.eval()
    torch.onnx.export(net, torch.zeros(4, 3, P, P), os.path.join(HERE, 'refine.onnx'), input_names=['patch'], output_names=['heat'], opset_version=17, dynamo=False, dynamic_axes={'patch': {0: 'n'}, 'heat': {0: 'n'}})
    print('saved refine.onnx', os.path.getsize(os.path.join(HERE, 'refine.onnx')))

# ---------------- real-frame evaluation ----------------
def load_real_eval(coarse='corners.onnx'):
    """The corpus frames with the coarse network's corners (cached) and the truth."""
    import onnxruntime as ort
    from eval_snap import load_real, net_corners, to_grey
    sess = ort.InferenceSession(os.path.join(HERE, coarse), providers=['CPUExecutionProvider'])
    out = []
    for k, im, truth, rig, cropped in load_real():
        W, H = im.size; q, conf = net_corners(sess, im)
        out.append({'key': k, 'im': np.asarray(im), 'grey': to_grey(im), 'truth': truth * [W, H], 'coarse': q * [W, H], 'rig': rig, 'W': W, 'H': H, 'clean': not k.startswith('z8icmf/')})
    return out

def refine_pts(run, im, pts, passes=2):
    """run(batch float32 (n,3,P,P)) → heat (n,1,OHW,OHW). pts: (4,2) px. Returns refined (4,2) px."""
    H, W = im.shape[:2]
    pts = np.array(pts, dtype=np.float64)
    pil = Image.fromarray(im)
    for _ in range(passes):
        xs, which = [], []
        for c in range(4):
            x, y = pts[c]
            if x < -4 or y < -4 or x > W + 4 or y > H + 4: continue
            cx, cy = int(round(x)), int(round(y))
            patch = np.asarray(pil.crop((cx - P // 2, cy - P // 2, cx + P // 2, cy + P // 2)))
            xs.append(canon(patch, c).astype(np.float32).transpose(2, 0, 1) / 255); which.append((c, cx, cy))
        if not xs: break
        hm = run(np.stack(xs))
        for (c, cx, cy), h in zip(which, hm[:, 0]):
            # soft-argmax around the peak
            py, px = np.unravel_index(np.argmax(h), h.shape); pk = h[py, px]
            y0, y1 = max(0, py - 3), min(OHW - 1, py + 3); x0, x1 = max(0, px - 3), min(OHW - 1, px + 3)
            win = h[y0:y1 + 1, x0:x1 + 1]; w = np.exp(40 * (win - pk)); yy, xx = np.mgrid[y0:y1 + 1, x0:x1 + 1]
            fx = (w * (xx + 0.5)).sum() / w.sum() / OHW; fy = (w * (yy + 0.5)).sum() / w.sum() / OHW
            dx, dy = fx * P - P / 2, fy * P - P / 2
            if FLIPX[c]: dx = -dx
            if FLIPY[c]: dy = -dy
            pts[c] = (cx + dx, cy + dy)
    return pts

def px_err(pred, truth, W, H):
    d = (pred - truth) / [W, H]
    return np.sqrt((d[:, 0] * 540) ** 2 + (d[:, 1] * 720) ** 2)

def report(tag, E, R, C=None):
    E = np.array(E); R = np.array(R); C = np.ones(len(E), bool) if C is None else np.array(C)
    for name, sel in (('all', np.ones(len(E), bool)), ('jig', R == 'jig'), ('hand', R == 'hand'), ('clean', C)):   # clean = without z8icmf's frames (old green box drawn on them)
        e = E[sel]; a = e.flatten()
        print(f'{tag:14s} {name:4s} n={len(e):3d} median {np.median(a):.2f}px  corners≤3 {np.mean(a <= 3) * 100:3.0f}%  frames all≤3 {np.sum((e <= 3).all(1)):2d}/{len(e)}  all≤5 {np.sum((e <= 5).all(1)):2d}  worst-corner median {np.median(e.max(1)):.1f}px', flush=True)

def evaluate_real(net, real):
    net.eval()
    def run(x):
        with torch.no_grad(): return net(torch.from_numpy(x)).numpy()
    E, R = [], []
    for r in real:
        p = refine_pts(run, r['im'], r['coarse']); E.append(px_err(p, r['truth'], r['W'], r['H'])); R.append(r['rig'])
    report('  real refine', E, R, [r['clean'] for r in real])
    net.train()

if __name__ == '__main__':
    mode = sys.argv[1]
    if mode == 'extract': extract()
    elif mode == 'train': train(int(sys.argv[2]) if len(sys.argv) > 2 else 10, resume=len(sys.argv) > 3 and sys.argv[3] == 'resume', max_lr=float(sys.argv[4]) if len(sys.argv) > 4 else 2e-3)
    elif mode == 'eval':
        import onnxruntime as ort
        from eval_snap import snap
        real = load_real_eval(sys.argv[2] if len(sys.argv) > 2 else 'corners.onnx')
        sess = ort.InferenceSession(os.path.join(HERE, sys.argv[3] if len(sys.argv) > 3 else 'refine.onnx'), providers=['CPUExecutionProvider'])
        run = lambda x: sess.run(None, {'patch': x})[0]
        E0, E1, E2, E3, R = [], [], [], [], []
        for r in real:
            E0.append(px_err(r['coarse'], r['truth'], r['W'], r['H']))
            p = refine_pts(run, r['im'], r['coarse']); E1.append(px_err(p, r['truth'], r['W'], r['H']))
            E2.append(px_err(snap(r['grey'], p), r['truth'], r['W'], r['H']))
            E3.append(px_err(refine_pts(run, r['im'], snap(r['grey'], r['coarse'])), r['truth'], r['W'], r['H']))
            R.append(r['rig'])
        C = [r['clean'] for r in real]
        report('coarse', E0, R, C); report('refine', E1, R, C); report('refine+snap', E2, R, C); report('snap+refine', E3, R, C)
