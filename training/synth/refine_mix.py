"""Fine-tune the refiner on a mix: every patch from the given label files (e.g. the jig-tray renders)
plus a subsample of patches.npz. Each epoch scores the full pipeline (coarse → refine → snap) on all
verified corpus frames; the best epoch by frames passing (then median) is kept and exported.
usage: refine_mix.py <coarse.onnx> <start.pt> <out.onnx> <epochs> <synthN> <max_lr> labels-24400.json [...]"""
import sys, os, io, json, math, time, random, glob, numpy as np, torch, torch.nn.functional as F
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import RNet, canon, make_batch, heat, soft_argmax, refine_pts, px_err, load_real_eval, S, P, OHW, FLIPX, FLIPY
from eval_snap import snap
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__)); DATA = os.path.join(HERE, 'data')
coarse, start, out_onnx, EPOCHS, SYNTH_N, MAXLR = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5]), float(sys.argv[6])
LABELS = sys.argv[7:]
torch.set_num_threads(int(os.environ.get('THREADS', 4)))
random.seed(1); np.random.seed(1); torch.manual_seed(1)

def extract(label_files):
    X, Y = [], []
    for lp in label_files:
        labels = json.load(io.open(os.path.join(DATA, lp), encoding='utf-8'))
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
                X.append(canon(patch, c)); Y.append((rx, ry))
    return np.stack(X), np.array(Y, dtype=np.float32)

cache = os.path.join(HERE, 'patches-' + '-'.join(l.replace('labels-', '').replace('.json', '') for l in LABELS) + '.npz')
if os.path.exists(cache): z = np.load(cache); JX, JY = z['X'], z['Y']
else: JX, JY = extract(LABELS); np.savez(cache, X=JX, Y=JY)
z = np.load(os.path.join(HERE, 'patches.npz')); sel = np.random.choice(len(z['X']), SYNTH_N, replace=False); SX, SY = z['X'][sel], z['Y'][sel]
X = np.concatenate([SX, JX]); Y = np.concatenate([SY, JY]); del z
print(f'patches: new {len(JX)} + synth {SYNTH_N} = {len(X)}', flush=True)

real = load_real_eval(coarse)
def score(net, tag):
    net.eval()
    def run(x):
        with torch.no_grad(): return net(torch.from_numpy(x)).numpy()
    E = np.array([px_err(snap(r['grey'], refine_pts(run, r['im'], r['coarse'])), r['truth'], r['W'], r['H']) for r in real])
    a = E.flatten(); p = int(np.sum((E <= 3).all(1))); med = float(np.median(a))
    jig = np.array([r['rig'] == 'jig' for r in real])
    print(f'  {tag:10s} n={len(E)} median {med:.2f}px  corners≤3 {np.mean(a <= 3) * 100:3.0f}%  frames all≤3 {p}/{len(E)} (jig {np.sum((E[jig] <= 3).all(1))}/{jig.sum()})  all≤5 {np.sum((E <= 5).all(1))}  worst-corner median {np.median(E.max(1)):.1f}px  BR>10 {np.sum(E[:, 2] > 10)}', flush=True)
    net.train(); return p, med

net = RNet(); net.load_state_dict(torch.load(os.path.join(HERE, start)))
best = score(net, 'start'); torch.save(net.state_dict(), os.path.join(HERE, 'refine-mix-best.pt'))
bs = 64; steps = EPOCHS * math.ceil(len(X) / bs)
opt = torch.optim.AdamW(net.parameters(), lr=1e-4, weight_decay=1e-4)
sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=MAXLR, total_steps=steps)
idx = np.arange(len(X))
for ep in range(EPOCHS):
    np.random.shuffle(idx); t0 = time.time(); tot = 0; nb = 0
    for i in range(0, len(X), bs):
        xb, tb = make_batch(X, Y, idx[i:i + bs])
        hb = torch.from_numpy(np.stack([heat(float(t[0]), float(t[1])) for t in tb]))[:, None]
        hm = net(xb); loss = F.mse_loss(hm, hb) * 100 + F.l1_loss(soft_argmax(hm), tb) * 10
        opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item(); nb += 1
    print(f'epoch {ep + 1}/{EPOCHS} loss {tot / nb:.4f} {time.time() - t0:.0f}s', flush=True)
    s = score(net, f'epoch {ep + 1}')
    if (s[0], -s[1]) > (best[0], -best[1]):
        best = s; torch.save(net.state_dict(), os.path.join(HERE, 'refine-mix-best.pt')); print('  saved best', flush=True)
net.load_state_dict(torch.load(os.path.join(HERE, 'refine-mix-best.pt'))); net.eval()
torch.onnx.export(net, torch.zeros(4, 3, P, P), os.path.join(HERE, out_onnx), input_names=['patch'], output_names=['heat'], opset_version=17, dynamo=False, dynamic_axes={'patch': {0: 'n'}, 'heat': {0: 'n'}})
print('saved', out_onnx, os.path.getsize(os.path.join(HERE, out_onnx)), 'best', best)
