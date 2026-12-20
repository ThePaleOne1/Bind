"""Zoomed crops at a given corner: truth green, coarse blue, refined yellow, final red; lines of the final quad in red.
usage: viz_corner.py coarse.onnx refine.onnx key:cornerIndex [...]"""
import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, px_err
from eval_snap import snap
from PIL import Image, ImageDraw
HERE = os.path.dirname(os.path.abspath(__file__))
real = {r['key']: r for r in load_real_eval(sys.argv[1])}
sess = ort.InferenceSession(os.path.join(HERE, sys.argv[2]), providers=['CPUExecutionProvider']); run = lambda x: sess.run(None, {'patch': x})[0]
R, Z = 24, 8; tiles = []
for spec in sys.argv[3:]:
    key, c = spec.rsplit(':', 1); c = int(c); r = real[key]; im = Image.fromarray(r['im']); T = r['truth']; q0 = r['coarse']
    A = refine_pts(run, r['im'], q0); S = snap(r['grey'], A); W = r['W']
    cx, cy = int(T[c][0]), int(T[c][1]); crop = im.crop((cx - R, cy - R, cx + R, cy + R)).resize((2 * R * Z, 2 * R * Z), Image.NEAREST); d = ImageDraw.Draw(crop)
    tr = lambda p: ((p[0] - (cx - R)) * Z, (p[1] - (cy - R)) * Z)
    pts = [tr(p) for p in S]; d.line(pts + [pts[0]], fill='red', width=1)
    for q, col in ((T, 'lime'), (q0, 'deepskyblue'), (A, 'yellow'), (S, 'red')):
        x, y = tr(q[c]); d.ellipse((x - 5, y - 5, x + 5, y + 5), outline=col, width=2)
    e = px_err(S, T, r['W'], r['H'])[c]; d.text((4, 4), f"{key.split('/')[1][:16]} c{c} final {e:.1f}px", fill='white'); tiles.append(crop)
out = Image.new('RGB', (len(tiles) * (2 * R * Z + 6), 2 * R * Z), 'white')
for i, t in enumerate(tiles): out.paste(t, (i * (2 * R * Z + 6), 0))
out.save(os.path.join(HERE, 'show', 'corner.jpg'), quality=88); print(out.size)
