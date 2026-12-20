"""Per-side signed offset of the truth edge from the found (refine+snap, no SIDE_BIAS) line, by frame group.
+ = truth is inside the found line. Medians over all corners, and over corners with err<=8 only."""
import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval(sys.argv[1]); sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider']); run = lambda x: sess.run(None, {'patch': x})[0]
NAMES = ['top', 'right', 'bottom', 'left']
grp = lambda k: 'black' if k.split('/')[0] in ('cxk1rg', 'kqczd2') else ('tan-jig' if k.split('/')[0] in ('axi158', 'qpc46l', 'm2x7bz') else 'hand')
rows = []
for r in real:
    W, H = r['W'], r['H']; T = r['truth']; F = snap(r['grey'], refine_pts(run, r['im'], r['coarse'])); e = px_err(F, T, W, H); ctr = T.mean(0)
    for s in range(4):
        a, b = T[s], T[(s + 1) % 4]; n = np.array([-(b[1] - a[1]), b[0] - a[0]]); n /= np.linalg.norm(n)
        if np.dot(ctr - a, n) < 0: n = -n
        for ci in (s, (s + 1) % 4):
            rows.append((grp(r['key']), s, -np.dot(F[ci] - a, n) * 540 / W, e[ci]))
for g in ('black', 'tan-jig', 'hand'):
    out = []
    for s in range(4):
        v = np.array([o for gg, ss, o, e in rows if gg == g and ss == s]); v8 = np.array([o for gg, ss, o, e in rows if gg == g and ss == s and e <= 8])
        out.append(f"{NAMES[s]} {np.median(v):+.2f} (≤8px: {np.median(v8):+.2f}, n={len(v8)})")
    print(f"{g:8s} " + ' | '.join(out))
print('shipped SIDE_BIAS (fitted on tan+hand): top -0.43 right +0.37 bottom +0.98 left -0.21  (+ = step inside the mark)')

print('\nblack corners with err>3: signed offsets per side (+ = truth inside found line, i.e. found line sits OUTSIDE the card)')
for s in range(4):
    v = sorted(round(o, 1) for gg, ss, o, e in rows if gg == 'black' and ss == s and e > 3)
    print(f"  {NAMES[s]:7s} n={len(v):2d}  {v}")
