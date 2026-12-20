"""Corner detector: a small U-Net-ish CNN that outputs four heatmaps (tl, tr, br, bl) at half the
input resolution; corners are read off by soft-argmax. Trained on the synthetic frames, validated
on the hand-marked corpus frames (public/corpus/labels.json), errors reported in pixels of the
540x720 frames.

usage: train.py [epochs] [out.onnx]
"""
import sys, os, io, json, glob, math, time, random
import numpy as np
import torch, torch.nn as nn, torch.nn.functional as F
from PIL import Image
sys.stdout.reconfigure(encoding='utf-8')
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'data')
CORPUS = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
IW, IH = 192, 256            # network input (3:4 like the frames)
OW, OH = 96, 128             # heatmap size (stride 2)
torch.set_num_threads(int(os.environ.get('THREADS', max(2, os.cpu_count() - 1))))

def load_frame(path):
    im = Image.open(path).convert('RGB').resize((IW, IH), Image.BILINEAR)
    return np.asarray(im, dtype=np.uint8).transpose(2, 0, 1)

def load_synth():
    X, Y = [], []
    for lp in sorted(glob.glob(os.path.join(DATA, 'labels-*.json'))):
        labels = json.load(io.open(lp, encoding='utf-8'))
        for fn, q in labels.items():
            p = os.path.join(DATA, fn)
            if not os.path.exists(p): continue
            X.append(load_frame(p)); Y.append(np.array(q, dtype=np.float32))
    return np.stack(X), np.stack(Y)

def load_real():
    labels = json.load(io.open(os.path.join(CORPUS, 'labels.json'), encoding='utf-8'))['labels']
    X, Y, meta = [], [], []
    for k, v in labels.items():
        if not v.get('verified'): continue
        b, f = k.split('/'); p = os.path.join(CORPUS, b, f)
        if not os.path.exists(p): continue
        X.append(load_frame(p)); Y.append(np.array(v['quad'], dtype=np.float32)); meta.append({'key': k, 'cropped': bool(v.get('cropped')), 'rig': 'jig' if b in ('m2x7bz', 'z8icmf', 'qpc46l') else 'hand'})
    return np.stack(X), np.stack(Y), meta

def heatmaps(q, sigma=1.6):
    """q: (4,2) fractions → (4, OH, OW) gaussians."""
    ys, xs = np.mgrid[0:OH, 0:OW]
    hm = np.zeros((4, OH, OW), dtype=np.float32)
    for i, (x, y) in enumerate(q):
        px, py = x * OW, y * OH
        hm[i] = np.exp(-((xs + 0.5 - px) ** 2 + (ys + 0.5 - py) ** 2) / (2 * sigma ** 2))
    return hm

class Block(nn.Module):
    def __init__(self, i, o):
        super().__init__()
        self.c = nn.Sequential(nn.Conv2d(i, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(inplace=True), nn.Conv2d(o, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(inplace=True))
    def forward(self, x): return self.c(x)

class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.d1 = Block(3, 16); self.d2 = Block(16, 32); self.d3 = Block(32, 64); self.d4 = Block(64, 96); self.d5 = Block(96, 128)
        self.u4 = Block(128 + 96, 96); self.u3 = Block(96 + 64, 64); self.u2 = Block(64 + 32, 32)
        self.out = nn.Conv2d(32, 4, 1)
    def forward(self, x):
        a = self.d1(x)                               # 256x192
        b = self.d2(F.max_pool2d(a, 2))              # 128x96
        c = self.d3(F.max_pool2d(b, 2))              # 64x48
        d = self.d4(F.max_pool2d(c, 2))              # 32x24
        e = self.d5(F.max_pool2d(d, 2))              # 16x12
        u = self.u4(torch.cat([F.interpolate(e, scale_factor=2, mode='nearest'), d], 1))
        u = self.u3(torch.cat([F.interpolate(u, scale_factor=2, mode='nearest'), c], 1))
        u = self.u2(torch.cat([F.interpolate(u, scale_factor=2, mode='nearest'), b], 1))
        return self.out(u)                           # (B,4,128,96)

def soft_argmax(hm, beta=40.0):
    """hm: (B,4,OH,OW) → (B,4,2) fractions."""
    B, C, Hh, Ww = hm.shape
    flat = hm.view(B, C, -1)
    p = F.softmax(flat * beta, dim=-1).view(B, C, Hh, Ww)
    ys = (torch.arange(Hh, dtype=hm.dtype) + 0.5) / Hh; xs = (torch.arange(Ww, dtype=hm.dtype) + 0.5) / Ww
    x = (p.sum(2) * xs).sum(-1); y = (p.sum(3) * ys).sum(-1)
    return torch.stack([x, y], -1)

def px_err(pred, truth):
    """pred, truth: (N,4,2) fractions → per corner distance in pixels of a 540x720 frame."""
    d = pred - truth
    return np.sqrt((d[..., 0] * 540) ** 2 + (d[..., 1] * 720) ** 2)

def evaluate(net, X, Y, meta=None, tag=''):
    net.eval(); preds = []
    with torch.no_grad():
        for i in range(0, len(X), 32):
            hm = net(torch.from_numpy(X[i:i + 32].astype(np.float32) / 255)); preds.append(soft_argmax(hm).numpy())
    P = np.concatenate(preds); e = px_err(P, Y)
    allc = e.flatten()
    line = f'{tag} n={len(X)} median {np.median(allc):.1f}px  corners≤3px {np.mean(allc <= 3) * 100:.0f}%  frames all≤3px {np.mean((e <= 3).all(1)) * 100:.0f}%  all≤5px {np.mean((e <= 5).all(1)) * 100:.0f}%  all≤8px {np.mean((e <= 8).all(1)) * 100:.0f}%'
    if meta:
        for rig in ('jig', 'hand'):
            sel = np.array([m['rig'] == rig for m in meta])
            if sel.any(): line += f'\n   {rig}: median {np.median(e[sel]):.1f}px  frames all≤3px {np.mean((e[sel] <= 3).all(1)) * 100:.0f}%  all≤5px {np.mean((e[sel] <= 5).all(1)) * 100:.0f}%  all≤8px {np.mean((e[sel] <= 8).all(1)) * 100:.0f}%'
    print(line, flush=True)
    net.train(); return P, e

def augment(x, q):
    """Flip left-right (corners re-labelled), small brightness jitter."""
    if random.random() < 0.5:
        x = x[:, :, ::-1].copy(); q = q.copy(); q[:, 0] = 1 - q[:, 0]; q = q[[1, 0, 3, 2]]
    x = x.astype(np.float32) / 255
    if random.random() < 0.5: x = np.clip(x * random.uniform(0.7, 1.3), 0, 1)
    return x, q

if __name__ == '__main__':
    epochs = int(sys.argv[1]) if len(sys.argv) > 1 else 10
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, 'corners.onnx')
    X, Y = load_synth(); XR, YR, meta = load_real()
    print('synthetic', X.shape, 'real', XR.shape, flush=True)
    net = Net(); print('params', sum(p.numel() for p in net.parameters()))
    resume = os.path.join(HERE, 'corners.pt')
    warm = len(sys.argv) > 3 and sys.argv[3] == 'resume' and os.path.exists(resume)
    if warm: net.load_state_dict(torch.load(resume)); print('resumed from', resume, flush=True)
    opt = torch.optim.AdamW(net.parameters(), lr=1e-3 if warm else 2e-3, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=1.5e-3 if warm else 3e-3, total_steps=epochs * math.ceil(len(X) / 32))
    bs = 32; idx = np.arange(len(X))
    for ep in range(epochs):
        np.random.shuffle(idx); t0 = time.time(); tot = 0; nb = 0
        for i in range(0, len(idx), bs):
            bi = idx[i:i + bs]
            xs, qs = zip(*[augment(X[j], Y[j]) for j in bi])
            xb = torch.from_numpy(np.stack(xs)); hb = torch.from_numpy(np.stack([heatmaps(q) for q in qs])); qb = torch.from_numpy(np.stack(qs))
            hm = net(xb)
            loss = F.mse_loss(hm, hb) * 100 + F.l1_loss(soft_argmax(hm), qb) * 5
            opt.zero_grad(); loss.backward(); opt.step(); sched.step()
            tot += loss.item(); nb += 1
        print(f'epoch {ep + 1}/{epochs} loss {tot / nb:.4f} {time.time() - t0:.0f}s', flush=True)
        _, e = evaluate(net, XR, YR, meta, tag='  real')
        # keep the best epoch so far (by the share of corners within 3 px, then median), as weights and as onnx
        score = (float(np.mean(e <= 3)), -float(np.median(e)))
        if ep == 0 or score > best:
            best = score
            torch.save(net.state_dict(), os.path.join(HERE, 'corners.pt'))
            net.eval()
            torch.onnx.export(net, torch.zeros(1, 3, IH, IW), out, input_names=['frame'], output_names=['heat'], opset_version=17, dynamo=False)
            net.train(); print('  saved best', out, os.path.getsize(out), flush=True)
