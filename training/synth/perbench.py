"""Full pipeline (coarse → refine → snap) scored per bench.  usage: perbench.py coarse.onnx refine.onnx"""
import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval(sys.argv[1])
sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider'])
run = lambda x: sess.run(None, {'patch': x})[0]
rows = {}
for r in real:
    e = px_err(snap(r['grey'], refine_pts(run, r['im'], r['coarse'])), r['truth'], r['W'], r['H'])
    e0 = px_err(r['coarse'], r['truth'], r['W'], r['H'])
    rows.setdefault(r['key'].split('/')[0], []).append((e, e0, r['key']))
tp = tn = 0
for b, L in sorted(rows.items()):
    E = np.array([x[0] for x in L]); E0 = np.array([x[1] for x in L]); a = E.flatten()
    p = int(np.sum((E <= 3).all(1))); tp += p; tn += len(E)
    print(f'{b:8s} n={len(E):3d} pass≤3 {p:2d}  ≤5 {np.sum((E <= 5).all(1)):2d}  median {np.median(a):.2f}  worst-corner median {np.median(E.max(1)):.1f}  BR>10 final {np.sum(E[:,2] > 10):2d} coarse {np.sum(E0[:,2] > 10):2d}  found-by-coarse-BR>14 {np.sum(E0[:,2] > 14):2d}')
    if b == 'axi158':
        for e, e0, k in L: print('   ', k.split('/')[1][:28].ljust(28), 'final', np.round(e, 1), 'coarse', np.round(e0, 1))
print(f'total pass {tp}/{tn}')
