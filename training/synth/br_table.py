import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval(sys.argv[1]); bench = sys.argv[3]
sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider']); run = lambda x: sess.run(None, {'patch': x})[0]
print('frame                          coarse  refined  final   | refined-truth BR in card axes (along right side +=down, along bottom +=right), 540px')
for r in real:
    if not r['key'].startswith(bench + '/'): continue
    q0, T, W, H = r['coarse'], r['truth'], r['W'], r['H']; A = refine_pts(run, r['im'], q0); S = snap(r['grey'], A)
    e0, eA, eS = px_err(q0, T, W, H), px_err(A, T, W, H), px_err(S, T, W, H)
    Tn = np.asarray(T) / [W, H] * [540, 720]; An = np.asarray(A) / [W, H] * [540, 720]
    down = Tn[2] - Tn[1]; down /= np.linalg.norm(down); right = Tn[2] - Tn[3]; right /= np.linalg.norm(right); d = An[2] - Tn[2]
    print(f"{r['key'].split('/')[1][:28]:30s} {e0[2]:6.1f} {eA[2]:7.1f} {eS[2]:6.1f}  | down {d@down:6.1f} right {d@right:6.1f}   all-final {np.round(eS,1)}")
