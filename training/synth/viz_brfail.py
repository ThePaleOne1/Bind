import sys, os, json, io, glob, numpy as np, onnxruntime as ort
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from refine import load_real_eval, refine_pts, canon, P, OHW, FLIPX, FLIPY
from PIL import Image, ImageDraw
HERE = os.path.dirname(os.path.abspath(__file__)); DATA = os.path.join(HERE, 'data')
real = load_real_eval('corners-run3.onnx')
sess = ort.InferenceSession(os.path.join(HERE, 'refine-run5.onnx'), providers=['CPUExecutionProvider'])
run = lambda x: sess.run(None, {'patch': x})[0]
want = ['axi158/00-mesprit-0-wide.jpg', 'axi158/02-telepathic-energy-0-wide.jpg', 'axi158/07-clefairy-0-wide.jpg', 'axi158/09-mega-manectric-ex-jp-0-wide.jpg', 'axi158/05-koraidon-0-wide.jpg']
R = 64; Z = 3   # crop half-size (frame px), zoom
tiles = []
for r in real:
    if r['key'] not in want: continue
    im = Image.fromarray(r['im']); q0 = r['coarse']; T = r['truth']
    A = refine_pts(run, r['im'], q0)
    cx, cy = int(round(q0[2][0])), int(round(q0[2][1]))
    crop = im.crop((cx - R, cy - R, cx + R, cy + R)).resize((2 * R * Z, 2 * R * Z), Image.NEAREST)
    d = ImageDraw.Draw(crop)
    def mark(p, col, s=6):
        x, y = (p[0] - (cx - R)) * Z, (p[1] - (cy - R)) * Z
        d.ellipse((x - s, y - s, x + s, y + s), outline=col, width=2)
    mark(T[2], '#00ff00', 7); mark(q0[2], '#ff3030', 5); mark(A[2], '#30a0ff', 5)
    # 64-px patch box as the refiner sees it (first pass)
    d.rectangle(((R - P // 2) * Z, (R - P // 2) * Z, (R + P // 2) * Z, (R + P // 2) * Z), outline='#ffff00', width=1)
    # heatmap of the first pass
    patch = np.asarray(im.crop((cx - P // 2, cy - P // 2, cx + P // 2, cy + P // 2)))
    hm = run(canon(patch, 2).astype(np.float32).transpose(2, 0, 1)[None] / 255)[0, 0]
    hm = hm[::-1, ::-1]   # back to the BR pose
    h8 = Image.fromarray(np.clip(hm / max(hm.max(), 1e-6) * 255, 0, 255).astype(np.uint8)).resize((P * Z, P * Z), Image.NEAREST).convert('RGB')
    tile = Image.new('RGB', (2 * R * Z + P * Z + 10, 2 * R * Z), 'black'); tile.paste(crop, (0, 0)); tile.paste(h8, (2 * R * Z + 10, (R - P // 2) * Z))
    ImageDraw.Draw(tile).text((4, 4), f"{r['key'].split('/')[1][:24]}  coarse err {np.hypot(*(q0[2]-T[2])):.1f}  refined {np.hypot(*(A[2]-T[2])):.1f}  peak {hm.max():.2f}", fill='white')
    tiles.append(tile)
# synthetic BR crops from the corner-stop batch
lab = {}
for lp in sorted(glob.glob(os.path.join(DATA, 'labels-*.json')))[-2:]: lab.update(json.load(io.open(lp, encoding='utf-8')))
keys = sorted(lab)[-4400::550][:8]
row = Image.new('RGB', (len(keys) * (2 * R * Z // 2 + 6), 2 * R * Z // 2), 'black')
for i, k in enumerate(keys):
    im = Image.open(os.path.join(DATA, k)).convert('RGB'); W, H = im.size; q = lab[k]
    bx, by = int(q[2][0] * W), int(q[2][1] * H)
    c = im.crop((bx - R, by - R, bx + R, by + R)).resize((2 * R * Z // 2, 2 * R * Z // 2), Image.NEAREST)
    ImageDraw.Draw(c).ellipse((R * Z // 2 - 5, R * Z // 2 - 5, R * Z // 2 + 5, R * Z // 2 + 5), outline='#00ff00', width=2)
    row.paste(c, (i * (2 * R * Z // 2 + 6), 0))
Wt = max(max(t.width for t in tiles), row.width); out = Image.new('RGB', (Wt, sum(t.height for t in tiles) + row.height + 20), 'black')
y = 0
for t in tiles: out.paste(t, (0, y)); y += t.height
ImageDraw.Draw(out).text((4, y + 4), 'synthetic bottom-right corners from the corner-stop batch (truth in green)', fill='white'); y += 20
out.paste(row, (0, y)); out.save(os.path.join(HERE, 'show', 'br-fail.jpg'), quality=88); print('saved', out.size)
