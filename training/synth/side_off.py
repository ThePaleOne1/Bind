"""Where is the true card edge relative to the pipeline's line on each side? Signed offset (frame px at
540 scale, + = toward the card centre) of the truth side line from the found line, at the found line's
two ends. Also the frame sizes.  usage: side_off.py coarse.onnx refine.onnx"""
import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval(sys.argv[1])
sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider'])
run = lambda x: sess.run(None, {'patch': x})[0]
sizes = {}
rows = []   # (side, end, offset, corner_err_of_that_end, key)
NAMES = ['top', 'right', 'bottom', 'left']
for r in real:
    W, H = r['W'], r['H']; sizes[(W, H)] = sizes.get((W, H), 0) + 1
    T = r['truth']; F = snap(r['grey'], refine_pts(run, r['im'], r['coarse'])); e = px_err(F, T, W, H)
    ctr = T.mean(0)
    for s in range(4):
        a, b = T[s], T[(s + 1) % 4]      # truth side line
        n = np.array([-(b[1] - a[1]), b[0] - a[0]]); n /= np.linalg.norm(n)
        if np.dot(ctr - a, n) < 0: n = -n   # normal pointing into the card
        for end, ci in ((0, s), (1, (s + 1) % 4)):
            p = F[ci]  # found corner at this end of the side
            off = np.dot(p - a, n)        # + : found point is inside the true edge
            # express in 540-scale px (x scale); sides are near-axis-aligned so one scale is fine
            off *= 540 / W
            rows.append((s, end, -off, e[ci], r['key']))   # flip: + = truth is inside the found line
rows = np.array(rows, dtype=object)
print('frame sizes', sizes)
for s in range(4):
    sel = rows[(rows[:, 0] == s)]
    bad = sel[sel[:, 3] > 6]
    offs = np.array(bad[:, 2], float)
    print(f'{NAMES[s]:7s} corners with err>6: {len(bad):3d}  truth inside found line (off>+2): {np.sum(offs > 2):3d}  outside (off<-2): {np.sum(offs < -2):3d}  |off| median {np.median(np.abs(offs)) if len(offs) else 0:.1f}')
# bottom-right in detail: for each bad BR corner, the offset on the right side and the bottom side
print('\nBR corners err>6: key, right-side offset, bottom-side offset (+ = true edge is inside the found line)')
br = {}
for s, end, off, e, k in rows:
    if (s == 1 and end == 1) or (s == 2 and end == 0):
        if e > 6: br.setdefault(k, {})[NAMES[s]] = (off, e)
for k, d in sorted(br.items()):
    print(f"  {k[:40]:40s} right {d.get('right', (float('nan'),))[0]:6.1f}  bottom {d.get('bottom', (float('nan'),))[0]:6.1f}  err {d.get('right', d.get('bottom'))[1]:.1f}")
