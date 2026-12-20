"""Real black-jig BR patches (64 px around the truth corner, BR pose) next to synthetic dark-tray ones."""
import sys, os, json, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from PIL import Image, ImageDraw
HERE = os.path.dirname(os.path.abspath(__file__)); DATA = os.path.join(HERE, 'data')
ROOT = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
L = json.load(open(os.path.join(ROOT, 'labels.json'), encoding='utf-8'))['labels']
P, Z = 64, 4
def patch(im, x, y):
    cx, cy = int(round(x)), int(round(y)); c = im.crop((cx - P // 2, cy - P // 2, cx + P // 2, cy + P // 2)).resize((P * Z, P * Z), Image.NEAREST)
    d = ImageDraw.Draw(c); px, py = (x - cx + P // 2) * Z, (y - cy + P // 2) * Z; d.ellipse((px - 4, py - 4, px + 4, py + 4), outline='lime', width=2); return c
real = []
for k, v in L.items():
    if not k.startswith('cxk1rg/') or not v.get('verified'): continue
    b, f = k.split('/'); im = Image.open(os.path.join(ROOT, b, f)).convert('RGB'); W, H = im.size
    real.append(patch(im, v['quad'][2][0] * W, v['quad'][2][1] * H))
syn = []; SL = json.load(open(os.path.join(DATA, 'labels-30400.json')))
for fn in sorted(SL)[:20]:
    im = Image.open(os.path.join(DATA, fn)).convert('RGB'); W, H = im.size; q = SL[fn]; syn.append(patch(im, q[2][0] * W, q[2][1] * H))
rows = [real[:10], real[10:20], syn[:10], syn[10:20]]
out = Image.new('RGB', (10 * (P * Z + 4), 4 * (P * Z + 4) + 8), 'white')
for ri, row in enumerate(rows):
    for ci, c in enumerate(row): out.paste(c, (ci * (P * Z + 4), ri * (P * Z + 4) + (8 if ri >= 2 else 0)))
out.save(os.path.join(HERE, 'show', 'gallery-br.jpg'), quality=85); print(out.size)
