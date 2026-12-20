"""Leave-one-bench-out: fine-tune the refiner on real corpus patches (plus a synthetic subsample)
and score the held-out bench with the full pipeline. Tells whether real-frame fine-tuning
generalises to a bench it never saw.  usage: refine_real.py <coarse.onnx> <start.pt> [epochs] [synthN] [realX]"""
import sys, os, math, time, random, numpy as np, torch, torch.nn.functional as F
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import RNet, canon, make_batch, heat, soft_argmax, refine_pts, px_err, load_real_eval, S, P, OHW, FLIPX, FLIPY
from eval_snap import snap
from PIL import Image
HERE = os.path.dirname(os.path.abspath(__file__))
coarse, start = sys.argv[1], sys.argv[2]
EPOCHS = int(sys.argv[3]) if len(sys.argv) > 3 else 3
SYNTH_N = int(sys.argv[4]) if len(sys.argv) > 4 else 16000
REAL_X = int(sys.argv[5]) if len(sys.argv) > 5 else 20
torch.set_num_threads(int(os.environ.get('THREADS', 4)))
random.seed(0); np.random.seed(0); torch.manual_seed(0)

real = load_real_eval(coarse)
benches = sorted(set(r['key'].split('/')[0] for r in real))
z = np.load(os.path.join(HERE, 'patches.npz')); sel = np.random.choice(len(z['X']), SYNTH_N, replace=False); SX, SY = z['X'][sel], z['Y'][sel]

def real_patches(rs):
    X, Y = [], []
    for r in rs:
        im = Image.fromarray(r['im']); W, H = r['W'], r['H']
        for c in range(4):
            tx, ty = r['truth'][c]
            if tx < -6 or ty < -6 or tx > W + 6 or ty > H + 6: continue
            cx, cy = int(round(tx)), int(round(ty))
            patch = np.asarray(im.crop((cx - S // 2, cy - S // 2, cx + S // 2, cy + S // 2)))
            rx, ry = tx - cx, ty - cy
            if FLIPX[c]: rx = -rx
            if FLIPY[c]: ry = -ry
            X.append(canon(patch, c)); Y.append((rx, ry))
    return np.stack(X), np.array(Y, dtype=np.float32)

def score(net, rs, tag):
    net.eval()
    def run(x):
        with torch.no_grad(): return net(torch.from_numpy(x)).numpy()
    E = np.array([px_err(snap(r['grey'], refine_pts(run, r['im'], r['coarse'])), r['truth'], r['W'], r['H']) for r in rs])
    a = E.flatten()
    print(f'  {tag:28s} n={len(E):3d} median {np.median(a):.2f}px  corners≤3 {np.mean(a <= 3) * 100:3.0f}%  frames all≤3 {np.sum((E <= 3).all(1)):2d}/{len(E)}  all≤5 {np.sum((E <= 5).all(1)):2d}  worst-corner median {np.median(E.max(1)):.1f}px', flush=True)
    net.train(); return int(np.sum((E <= 3).all(1))), len(E)

tot_before = tot_after = tot_n = 0
for hold in [b for b in benches if not os.environ.get('HOLD') or b in os.environ['HOLD'].split(',')]:
    tr = [r for r in real if not r['key'].startswith(hold + '/')]; te = [r for r in real if r['key'].startswith(hold + '/')]
    RX, RY = real_patches(tr)
    X = np.concatenate([SX] + [RX] * REAL_X); Y = np.concatenate([SY] + [RY] * REAL_X)
    net = RNet(); net.load_state_dict(torch.load(os.path.join(HERE, start)))
    print(f'hold out {hold}: train frames {len(tr)} real patches {len(RX)}x{REAL_X} + synth {SYNTH_N}', flush=True)
    b, n = score(net, te, 'held-out before')
    bs = 64; steps = EPOCHS * math.ceil(len(X) / bs)
    opt = torch.optim.AdamW(net.parameters(), lr=1e-4, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=float(os.environ.get('MAXLR', 3e-4)), total_steps=steps)
    idx = np.arange(len(X))
    for ep in range(EPOCHS):
        np.random.shuffle(idx); t0 = time.time(); tot = 0; nb = 0
        for i in range(0, len(X), bs):
            xb, tb = make_batch(X, Y, idx[i:i + bs])
            hb = torch.from_numpy(np.stack([heat(float(t[0]), float(t[1])) for t in tb]))[:, None]
            hm = net(xb); loss = F.mse_loss(hm, hb) * 100 + F.l1_loss(soft_argmax(hm), tb) * 10
            opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item(); nb += 1
        print(f'  epoch {ep + 1}/{EPOCHS} loss {tot / nb:.4f} {time.time() - t0:.0f}s', flush=True)
        a, _ = score(net, te, f'held-out after epoch {ep + 1}')
    score(net, tr, 'train benches after')
    tot_before += b; tot_after += a; tot_n += n
print(f'\nleave-one-bench-out total: before {tot_before}/{tot_n}  after {tot_after}/{tot_n}')
