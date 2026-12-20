import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = [r for r in load_real_eval('corners-run5.onnx') if r['key'] != 'cxk1rg/00-mesprit-0-wide.jpg']
sess = ort.InferenceSession(os.path.join(HERE, 'refine-run5.onnx'), providers=['CPUExecutionProvider']); run = lambda x: sess.run(None, {'patch': x})[0]
A = [refine_pts(run, r['im'], r['coarse']) for r in real]
def score(tag, F):
    for name, sel in (('black', lambda r: r['key'].startswith('cxk1rg/')), ('tan-jig', lambda r: r['rig'] == 'jig' and not r['key'].startswith('cxk1rg/')), ('hand', lambda r: r['rig'] != 'jig')):
        E = np.array([px_err(F(i, r), r['truth'], r['W'], r['H']) for i, r in enumerate(real) if sel(r)])
        print(f"{tag:28s} {name:8s} n={len(E):3d} pass≤3 {(E.max(1) <= 3).sum():3d}  ≤5 {(E.max(1) <= 5).sum():3d}  median {np.median(E):.2f}  BR>10 {(E[:,2] > 10).sum():2d}")
score('refined only', lambda i, r: A[i])
for rng in (0.008, 0.015, 0.025, 0.04):
    score(f'snap rng={rng}', lambda i, r: snap(r['grey'], A[i], rng=rng))
    score(f'snap rng={rng} guard=rng', lambda i, r: snap(r['grey'], A[i], rng=rng, guard=max(0.03, rng)))
