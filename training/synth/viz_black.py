"""Full-frame + BR crop overlays for black-jig frames: truth green, coarse blue, final (refine+snap) red."""
import sys, os, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts
from eval_snap import snap
from PIL import Image, ImageDraw
HERE = os.path.dirname(os.path.abspath(__file__))
real = load_real_eval('corners-run5.onnx')
sess = ort.InferenceSession(os.path.join(HERE, 'refine-run5.onnx'), providers=['CPUExecutionProvider'])
run = lambda x: sess.run(None, {'patch': x})[0]
want = sys.argv[1:]
tiles = []
for r in real:
    if r['key'] not in want: continue
    im = Image.fromarray(r['im']); q0 = r['coarse']; T = r['truth']; W, H = r['W'], r['H']
    A = refine_pts(run, r['im'], q0); S = snap(r['grey'], A)
    full = im.copy(); d = ImageDraw.Draw(full)
    for q, col in ((T, 'lime'), (q0, 'deepskyblue'), (S, 'red')):
        pts = [tuple(p) for p in np.asarray(q)]; d.line(pts + [pts[0]], fill=col, width=2)
    full = full.resize((W // 2, H // 2))
    R, Z = 48, 4; cx, cy = int(T[2][0]), int(T[2][1])
    crop = im.crop((cx - R, cy - R, cx + R, cy + R)).resize((2 * R * Z, 2 * R * Z), Image.NEAREST); dc = ImageDraw.Draw(crop)
    for q, col in ((T, 'lime'), (q0, 'deepskyblue'), (S, 'red')):
        x, y = (np.asarray(q)[2] - [cx - R, cy - R]) * Z; dc.ellipse((x - 5, y - 5, x + 5, y + 5), outline=col, width=2)
    dc.text((4, 4), r['key'].split('/')[1][:24], fill='yellow')
    tile = Image.new('RGB', (full.width + crop.width + 10, max(full.height, crop.height)), 'black'); tile.paste(full, (0, 0)); tile.paste(crop, (full.width + 10, 0)); tiles.append(tile)
out = Image.new('RGB', (max(t.width for t in tiles), sum(t.height for t in tiles)), 'black'); y = 0
for t in tiles: out.paste(t, (0, y)); y += t.height
os.makedirs(os.path.join(HERE, 'show'), exist_ok=True); out.save(os.path.join(HERE, 'show', 'black.jpg'), quality=85); print('saved', out.size)
