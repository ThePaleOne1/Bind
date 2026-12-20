"""Fine-tune the coarse corner detector on real corpus frames (plus a synthetic subsample).
HOLD=bench,bench scores those benches out-of-sample (they are excluded from training);
without HOLD trains on every verified frame.  The real frames get flips, brightness/colour
jitter and a random crop-and-rescale (labels follow) so 200 frames do not just get memorised.
usage: coarse_real.py <start.pt> <out.onnx> [epochs] [synthN] [realX]"""
import sys, os, io, json, math, time, random, numpy as np, torch, torch.nn.functional as F
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from train import Net, load_synth, load_real, heatmaps, soft_argmax, px_err, evaluate, IW, IH
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__))
CORPUS = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
start, out = sys.argv[1], sys.argv[2]
EPOCHS = int(sys.argv[3]) if len(sys.argv) > 3 else 6
SYNTH_N = int(sys.argv[4]) if len(sys.argv) > 4 else 6000
REAL_X = int(sys.argv[5]) if len(sys.argv) > 5 else 20
HOLD = [b for b in os.environ.get('HOLD', '').split(',') if b]
torch.set_num_threads(int(os.environ.get('THREADS', 4)))
random.seed(0); np.random.seed(0); torch.manual_seed(0)

# real frames at full corpus resolution (so the crop-and-rescale augmentation has pixels to work with)
labels = json.load(io.open(os.path.join(CORPUS, 'labels.json'), encoding='utf-8'))['labels']
real = []
for k, v in labels.items():
    if not v.get('verified'): continue
    b, f = k.split('/'); p = os.path.join(CORPUS, b, f)
    if not os.path.exists(p): continue
    real.append({'key': k, 'bench': b, 'im': Image.open(p).convert('RGB'), 'q': np.array(v['quad'], dtype=np.float32)})
tr = [r for r in real if r['bench'] not in HOLD]; te = [r for r in real if r['bench'] in HOLD]
print(f'real train {len(tr)} held-out {len(te)} ({",".join(HOLD) or "none"})', flush=True)

def real_sample(r):
    """Random crop (keeping all four corners inside with a margin) rescaled to the net input, labels remapped."""
    im, q = r['im'], r['q'].copy(); W, H = im.size
    if random.random() < 0.7:
        xs, ys = q[:, 0], q[:, 1]
        m = random.uniform(0.0, 0.12)
        x0 = random.uniform(0, max(0, xs.min() - m)); x1 = random.uniform(min(1, xs.max() + m), 1)
        y0 = random.uniform(0, max(0, ys.min() - m)); y1 = random.uniform(min(1, ys.max() + m), 1)
        # keep the 3:4 aspect roughly so the card is not squashed
        if (x1 - x0) < 0.4 or (y1 - y0) < 0.4: x0, y0, x1, y1 = 0, 0, 1, 1
        im = im.crop((int(x0 * W), int(y0 * H), int(x1 * W), int(y1 * H)))
        q[:, 0] = (q[:, 0] - x0) / (x1 - x0); q[:, 1] = (q[:, 1] - y0) / (y1 - y0)
    x = np.asarray(im.resize((IW, IH), Image.BILINEAR), dtype=np.float32) / 255
    if random.random() < 0.5: x = x[:, ::-1]; q[:, 0] = 1 - q[:, 0]; q = q[[1, 0, 3, 2]]
    if random.random() < 0.7: x = x * np.random.uniform(0.75, 1.25, size=(1, 1, 3)).astype(np.float32)
    if random.random() < 0.3: x = x + np.random.normal(0, 0.02, x.shape).astype(np.float32)
    return np.clip(x, 0, 1).transpose(2, 0, 1).copy(), q

SX, SY = load_synth()
sel = np.random.choice(len(SX), min(SYNTH_N, len(SX)), replace=False); SX, SY = SX[sel], SY[sel]
XR, YR, meta = load_real()
hold_sel = np.array([m['key'].split('/')[0] in HOLD for m in meta])
net = Net(); net.load_state_dict(torch.load(os.path.join(HERE, start))); print('start', start, flush=True)

def score(tag):
    if hold_sel.any(): _, e = evaluate(net, XR[hold_sel], YR[hold_sel], tag=f'  {tag} held-out')
    _, e2 = evaluate(net, XR[~hold_sel], YR[~hold_sel], tag=f'  {tag} train-benches')
    ee = e if hold_sel.any() else e2   # checkpoint by frames within 5 px, then 3 px (later epochs win ties)
    return (int(np.sum((ee <= 5).all(1))), int(np.sum((ee <= 3).all(1))))
score('before')
bs = 32; per_epoch = len(SX) + len(tr) * REAL_X; steps = EPOCHS * math.ceil(per_epoch / bs)
opt = torch.optim.AdamW(net.parameters(), lr=1e-4, weight_decay=1e-4)
sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=float(os.environ.get('MAXLR', 5e-4)), total_steps=steps)
best = None
for ep in range(EPOCHS):
    items = [('s', i) for i in range(len(SX))] + [('r', i % len(tr)) for i in range(len(tr) * REAL_X)]
    random.shuffle(items); t0 = time.time(); tot = 0; nb = 0
    for i in range(0, len(items), bs):
        xs, qs = [], []
        for kind, j in items[i:i + bs]:
            if kind == 's':
                x, q = SX[j].astype(np.float32) / 255, SY[j].copy()
                if random.random() < 0.5: x = x[:, :, ::-1].copy(); q[:, 0] = 1 - q[:, 0]; q = q[[1, 0, 3, 2]]
                if random.random() < 0.5: x = np.clip(x * random.uniform(0.7, 1.3), 0, 1)
            else: x, q = real_sample(tr[j])
            xs.append(x); qs.append(q)
        xb = torch.from_numpy(np.stack(xs)); qb = torch.from_numpy(np.stack(qs)); hb = torch.from_numpy(np.stack([heatmaps(q) for q in qs]))
        hm = net(xb); loss = F.mse_loss(hm, hb) * 100 + F.l1_loss(soft_argmax(hm), qb) * 5
        opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item(); nb += 1
    print(f'epoch {ep + 1}/{EPOCHS} loss {tot / nb:.4f} {time.time() - t0:.0f}s', flush=True)
    s = score(f'after epoch {ep + 1}')
    if best is None or s >= best:
        best = s; torch.save(net.state_dict(), out.replace('.onnx', '.pt')); net.eval()
        torch.onnx.export(net, torch.zeros(1, 3, IH, IW), out, input_names=['frame'], output_names=['heat'], opset_version=17, dynamo=False)
        net.train(); print('  saved', out, flush=True)
