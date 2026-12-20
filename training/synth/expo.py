import sys, os, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval
from PIL import Image, ImageDraw
real = load_real_eval('corners-run5.onnx')
by = {}
for r in real:
    g = np.asarray(Image.fromarray(r['im']).convert('L')).astype(float); T = np.asarray(r['truth']); W, H = r['W'], r['H']
    m = Image.new('L', (W, H), 0); ImageDraw.Draw(m).polygon([tuple(p) for p in T], fill=255); m = np.asarray(m) > 0
    # border ring: inside quad but within 4% of cw of the edge -> approx via shrunk polygon
    c = T.mean(0); Ti = c + (T - c) * 0.92; mi = Image.new('L', (W, H), 0); ImageDraw.Draw(mi).polygon([tuple(p) for p in Ti], fill=255); ring = m & ~(np.asarray(mi) > 0)
    out = ~m
    by.setdefault(r['key'].split('/')[0], []).append((g[m].mean(), (g[ring] >= 250).mean(), np.percentile(g[ring], 50), g[out].mean()))
for b, v in by.items():
    v = np.array(v); print(f"{b}  card mean {v[:,0].mean():5.1f}  border clipped≥250 {v[:,1].mean()*100:4.1f}%  border median {v[:,2].mean():5.1f}  outside mean {v[:,3].mean():5.1f}")
