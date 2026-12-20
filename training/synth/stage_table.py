"""Per frame: error of each corner after coarse / refine / refine+snap. usage: stage_table.py coarse.onnx refine.onnx bench"""
import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval(sys.argv[1]); sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider']); run = lambda x: sess.run(None, {'patch': x})[0]
print(f"{'frame':30s} {'coarse TL TR BR BL':>22s} | {'refined':>22s} | {'final':>22s}")
agg = {'refine fixes (>5 -> <=3)': 0, 'refine breaks (<=3 -> >5)': 0, 'snap fixes': 0, 'snap breaks': 0, 'final>3': 0}
for r in real:
    if not r['key'].startswith(sys.argv[3] + '/'): continue
    q0, T, W, H = r['coarse'], r['truth'], r['W'], r['H']; A = refine_pts(run, r['im'], q0); S = snap(r['grey'], A)
    e0, eA, eS = px_err(q0, T, W, H), px_err(A, T, W, H), px_err(S, T, W, H)
    f = lambda e: ' '.join(f'{x:5.1f}' for x in e)
    print(f"{r['key'].split('/')[1][:30]:30s} {f(e0)} | {f(eA)} | {f(eS)}{'   FAIL' if eS.max() > 3 else ''}")
    agg['refine fixes (>5 -> <=3)'] += int(((e0 > 5) & (eA <= 3)).sum()); agg['refine breaks (<=3 -> >5)'] += int(((e0 <= 3) & (eA > 5)).sum())
    agg['snap fixes'] += int(((eA > 3) & (eS <= 3)).sum()); agg['snap breaks'] += int(((eA <= 3) & (eS > 3)).sum()); agg['final>3'] += int((eS > 3).sum())
print(agg)
