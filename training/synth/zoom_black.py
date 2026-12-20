import sys, os, json, numpy as np
from PIL import Image, ImageDraw
ROOT = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
L = json.load(open(os.path.join(ROOT, 'labels.json'), encoding='utf-8'))['labels']
R, Z = 28, 8; tiles = []
for key in sys.argv[1:]:
    b, f = key.split('/'); im = Image.open(os.path.join(ROOT, b, f)).convert('RGB'); W, H = im.size; T = np.asarray(L[key]['quad']) * [W, H]
    row = []
    for c, name in ((2, 'BR'), (0, 'TL'), (1, 'TR'), (3, 'BL')):
        cx, cy = T[c]; crop = im.crop((int(cx) - R, int(cy) - R, int(cx) + R, int(cy) + R)).resize((2 * R * Z, 2 * R * Z), Image.NEAREST)
        d = ImageDraw.Draw(crop); x, y = (cx - int(cx) + R) * Z, (cy - int(cy) + R) * Z; d.ellipse((x - 6, y - 6, x + 6, y + 6), outline='lime', width=2)
        d.text((4, 4), f"{f[:12]} {name}", fill='yellow'); row.append(crop)
    t = Image.new('RGB', (sum(r.width for r in row) + 10 * 3, row[0].height), 'black'); x = 0
    for r in row: t.paste(r, (x, 0)); x += r.width + 10
    tiles.append(t)
out = Image.new('RGB', (tiles[0].width, sum(t.height + 6 for t in tiles)), 'black'); y = 0
for t in tiles: out.paste(t, (0, y)); y += t.height + 6
out.save(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'show', 'zoom-black.jpg'), quality=88); print(out.size)
