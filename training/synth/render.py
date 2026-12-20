"""Synthetic training frames for the corner detector.

Each sample: a background (a patch of a real corpus frame outside its card, tiled, or a flat
or noisy colour), 0–3 cards fanned underneath, the card itself under a random homography
(rotation, scale, keystone), rounded corners, optional sleeve (a translucent rounded rect a few
percent larger with a brighter rim), shadow, lighting gradient, glare streaks, blur, noise,
JPEG, and sometimes a finger or a crop past the frame edge. Label: the four corners of the
card (fractions of the frame), clockwise from top-left.

Output: synth/data/{i:05d}.jpg + labels.json
"""
import sys, os, io, json, random, math, glob
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageEnhance
sys.stdout.reconfigure(encoding='utf-8')
HERE = os.path.dirname(os.path.abspath(__file__))
CARDS = sorted(glob.glob(os.path.join(HERE, 'cards', '*.webp')))
CORPUS = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager\public\corpus"
W, H = 540, 720                      # frame size (the corpus thumbnails are 540x720)
rng = random.Random(int(sys.argv[2]) if len(sys.argv) > 2 else 1)

def load_labels():
    try: return json.load(io.open(os.path.join(CORPUS, 'labels.json'), encoding='utf-8'))['labels']
    except Exception: return {}
LABELS = load_labels()
BG_FRAMES = []
for k, v in LABELS.items():
    if not v.get('verified'): continue
    b, f = k.split('/')
    p = os.path.join(CORPUS, b, f)
    if os.path.exists(p): BG_FRAMES.append((p, v['quad']))

def background():
    r = rng.random()
    if r < 0.6 and BG_FRAMES:
        p, q = rng.choice(BG_FRAMES)
        im = Image.open(p).convert('RGB').resize((W, H))
        # a patch from a margin outside the card, tiled across the frame
        xs = [pt[0] * W for pt in q]; ys = [pt[1] * H for pt in q]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        strips = []
        if x0 > 40: strips.append((0, 0, int(x0), H))
        if W - x1 > 40: strips.append((int(x1), 0, W, H))
        if y0 > 40: strips.append((0, 0, W, int(y0)))
        if H - y1 > 40: strips.append((0, int(y1), W, H))
        if strips:
            s = rng.choice(strips); patch = im.crop(s)
            bg = Image.new('RGB', (W, H))
            pw, ph = patch.size
            for y in range(0, H, ph):
                for x in range(0, W, pw):
                    t = patch.transpose(Image.FLIP_LEFT_RIGHT) if (x // pw) % 2 else patch
                    t = t.transpose(Image.FLIP_TOP_BOTTOM) if (y // ph) % 2 else t
                    bg.paste(t, (x, y))
            return bg.filter(ImageFilter.GaussianBlur(rng.uniform(0, 1.2)))
        return im
    base = tuple(int(rng.uniform(15, 200)) for _ in range(3))
    bg = Image.new('RGB', (W, H), base)
    if rng.random() < 0.6:
        arr = np.asarray(bg).astype(np.float32)
        arr += np.random.default_rng(rng.randrange(1 << 30)).normal(0, rng.uniform(2, 18), arr.shape)
        bg = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    if rng.random() < 0.5:   # a soft lighting gradient
        g = Image.linear_gradient('L').resize((W, H)).rotate(rng.uniform(0, 360), expand=False)
        bg = Image.composite(bg, ImageEnhance.Brightness(bg).enhance(rng.uniform(0.4, 1.4)), g)
    return bg

def rounded_mask(w, h, r):
    m = Image.new('L', (w, h), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, w - 1, h - 1], radius=r, fill=255)
    return m

def homography_coeffs(src, dst):
    """PIL perspective coefficients mapping dst (output) points to src (input) points."""
    A = []; B = []
    for (x, y), (u, v) in zip(dst, src):
        A.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); B.append(u)
        A.append([0, 0, 0, x, y, 1, -v * x, -v * y]); B.append(v)
    return np.linalg.solve(np.array(A, dtype=np.float64), np.array(B, dtype=np.float64))

def place_card(frame, card, quad, sleeve=None, alpha=255, over=True):
    """Draw `card` (RGBA, rounded) onto `frame` at the quadrilateral `quad` (pixel coords, tl tr br bl)."""
    cw, ch = card.size
    coeffs = homography_coeffs([(0, 0), (cw, 0), (cw, ch), (0, ch)], quad)
    warped = card.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)
    if sleeve is not None:
        frame.alpha_composite(sleeve)
    frame.alpha_composite(warped)
    if sleeve is not None and over:
        # the film also lies over the card: it softens the card's edge and veils the print
        film = sleeve.copy(); a = film.getchannel('A').point(lambda v: int(v * rng.uniform(0.25, 0.7)))
        film.putalpha(a); frame.alpha_composite(film)

def card_quad(scale, cx, cy, rot, kx, ky):
    """Corners of a card of width `scale`*W centred at (cx, cy), rotated, with keystone kx, ky (fractions)."""
    w = scale * W; h = w * 88 / 63
    pts = [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]
    out = []
    for (x, y) in pts:
        # keystone: the far side narrower
        sx = 1 + kx * (y / (h / 2)); sy = 1 + ky * (x / (w / 2))
        x2, y2 = x * sx, y * sy
        c, s = math.cos(rot), math.sin(rot)
        out.append((cx + x2 * c - y2 * s, cy + x2 * s + y2 * c))
    return out

def make_card_image(path, border_jitter=True):
    im = Image.open(path).convert('RGB')
    im = im.resize((252, 352))
    if rng.random() < 0.5: im = ImageEnhance.Color(im).enhance(rng.uniform(0.7, 1.3))
    if rng.random() < 0.5: im = ImageEnhance.Brightness(im).enhance(rng.uniform(0.75, 1.25))
    rgba = im.convert('RGBA'); rgba.putalpha(rounded_mask(252, 352, 10))
    return rgba

def sleeve_layer(quad, grow, holder=False, soft=False):
    """A translucent rounded rectangle `grow` fraction larger than the card quad, with a brighter rim.
    A sleeve hangs loose: the card sits at its bottom, so the sleeve reaches well past the card's top
    edge, a little past the sides and barely past the bottom."""
    cx = sum(p[0] for p in quad) / 4; cy = sum(p[1] for p in quad) / 4
    if holder:
        big = [(cx + (x - cx) * (1 + grow), cy + (y - cy) * (1 + grow)) for (x, y) in quad]
    else:
        # card-space insets (fractions of width/height): sides, top, bottom. The open end is
        # usually at the top, but the card may have gone in upside down or sideways.
        gs = rng.uniform(0.005, 0.03); gt = rng.uniform(0.01, 0.12); gb = rng.uniform(0.0, 0.012)
        if soft: gs = rng.uniform(0.01, 0.08); gb = rng.uniform(0.0, 0.07)
        u = rng.random()
        if u < 0.25: gt, gb = gb, gt
        elif u < 0.4: gs, gt, gb = rng.uniform(0.01, 0.1), rng.uniform(0.005, 0.03), rng.uniform(0.005, 0.03)
        ex = [(quad[i][0] - quad[j][0], quad[i][1] - quad[j][1]) for i, j in ((1, 0), (2, 3))]   # along the top and bottom edges
        ey = [(quad[i][0] - quad[j][0], quad[i][1] - quad[j][1]) for i, j in ((3, 0), (2, 1))]   # down the left and right edges
        def mv(p, ax, ay, kx, ky): return (p[0] + ax[0] * kx + ay[0] * ky, p[1] + ax[1] * kx + ay[1] * ky)
        big = [mv(quad[0], ex[0], ey[0], -gs, -gt), mv(quad[1], ex[0], ey[1], gs, -gt), mv(quad[2], ex[1], ey[1], gs, gb), mv(quad[3], ex[1], ey[0], -gs, gb)]
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    # draw in card space then warp: a rounded rect with a rim
    cw, ch = 252, 352
    tile = Image.new('RGBA', (cw, ch), (0, 0, 0, 0))
    d = ImageDraw.Draw(tile)
    if holder:
        # an opaque card holder or box edge: cardboard, dark plastic or white, with a dark inner rim (shadow)
        kind = rng.choice(['card', 'dark', 'white'])
        fill = {'card': (int(rng.uniform(120, 190)), int(rng.uniform(85, 140)), int(rng.uniform(50, 95)), 255), 'dark': tuple(int(rng.uniform(10, 60)) for _ in range(3)) + (255,), 'white': tuple(int(rng.uniform(200, 245)) for _ in range(3)) + (255,)}[kind]
        d.rounded_rectangle([0, 0, cw - 1, ch - 1], radius=6, fill=fill)
        rim = int(rng.uniform(2, 9)); dark = (0, 0, 0, int(rng.uniform(80, 200)))
        d.rounded_rectangle([rim, rim, cw - 1 - rim, ch - 1 - rim], radius=6, outline=dark, width=rim)
    else:
        # clear or lightly tinted film; the rim catches the light (bright) or shows as a dark seam,
        # and is as sharp an edge as the card's own, often sharper
        tint = rng.choice([(255, 255, 255), (255, 255, 255), (200, 160, 230), (160, 200, 255), (255, 220, 160), (120, 120, 120)])
        a = int(rng.uniform(20, 110))
        if soft: g = int(rng.uniform(110, 190)); tint = (g, g, int(g * rng.uniform(1.0, 1.15))); a = int(rng.uniform(25, 90))
        d.rounded_rectangle([0, 0, cw - 1, ch - 1], radius=rng.randint(6, 14), fill=tint + (a,))
        rim = (255, 255, 255, int(rng.uniform(120, 255))) if rng.random() < 0.7 else (0, 0, 0, int(rng.uniform(80, 200)))
        if soft: rim = (255, 255, 255, int(rng.uniform(30, 110))) if rng.random() < 0.5 else None
        if rim: d.rounded_rectangle([0, 0, cw - 1, ch - 1], radius=rng.randint(6, 14), outline=rim, width=(1 if soft else rng.choice([1, 1, 2, 3])))
        if rng.random() < (0.15 if soft else 0.5):   # a second, softer inner line where the film folds over
            k = rng.randint(2, 5); d.rounded_rectangle([k, k, cw - 1 - k, ch - 1 - k], radius=8, outline=(255, 255, 255, int(rng.uniform(40, 120))), width=1)
    coeffs = homography_coeffs([(0, 0), (cw, 0), (cw, ch), (0, ch)], big)
    return tile.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)

def corner_stop(quad):
    """A jig: an L-shaped cardboard (or plastic, or white) wall seated against one corner of the card,
    usually the bottom-right, with a dark gap between the card and the wall and a rough cut edge.
    This is the rig the corpus was shot on; the wall's inner corner is a far stronger corner than the
    card's own rounded one a few px away."""
    cw, ch = 252, 352; T = Image.new('RGBA', (cw * 3, ch * 3), (0, 0, 0, 0)); d = ImageDraw.Draw(T)
    ox, oy = cw, ch                                   # the card occupies [ox, oy, ox+cw, oy+ch] in the tile
    c = 2 if rng.random() < 0.6 else rng.randrange(4)  # which corner the stop hugs
    gap = rng.uniform(0, 0.12) * cw if rng.random() < 0.7 else rng.uniform(0.12, 0.3) * cw
    thick = rng.uniform(0.06, 0.35) * cw
    lx = rng.uniform(0.3, 1.3) * cw; ly = rng.uniform(0.3, 1.3) * ch   # how far the walls run along the edges
    kind = rng.choice(['card', 'card', 'card', 'dark', 'white'])
    fill = {'card': (int(rng.uniform(120, 200)), int(rng.uniform(85, 150)), int(rng.uniform(45, 100)), 255), 'dark': tuple(int(rng.uniform(10, 70)) for _ in range(3)) + (255,), 'white': tuple(int(rng.uniform(190, 245)) for _ in range(3)) + (255,)}[kind]
    # build in the bottom-right pose then flip the tile for the other corners
    x0, y0 = ox + cw + gap, oy + ch + gap            # the wall's inner corner
    d.rectangle([x0 - lx, y0, x0 + thick, y0 + thick], fill=fill)      # wall along the bottom edge
    d.rectangle([x0, y0 - ly, x0 + thick, y0 + thick], fill=fill)      # wall up the right edge
    # the cut edge: a lighter/darker stripe with corrugation along the inner faces
    side = rng.uniform(2, 10); light = tuple(min(255, int(v * rng.uniform(1.05, 1.4))) for v in fill[:3]) + (255,)
    d.rectangle([x0 - lx, y0, x0 + thick, y0 + side], fill=light); d.rectangle([x0, y0 - ly, x0 + side, y0 + thick], fill=light)
    if kind == 'card' and rng.random() < 0.8:
        dk = tuple(int(v * 0.6) for v in fill[:3]) + (255,); step = rng.uniform(4, 9)
        t = x0 - lx
        while t < x0 + thick: d.rectangle([t, y0, t + step * 0.4, y0 + side], fill=dk); t += step
        t = y0 - ly
        while t < y0 + thick: d.rectangle([x0, t, x0 + side, t + step * 0.4], fill=dk); t += step
    # the shadow gap between card and wall
    if gap > 1 and rng.random() < 0.85:
        sh = Image.new('RGBA', T.size, (0, 0, 0, 0)); ds = ImageDraw.Draw(sh); a = int(rng.uniform(60, 200))
        ds.rectangle([x0 - lx, oy + ch - 2, x0, y0], fill=(0, 0, 0, a)); ds.rectangle([ox + cw - 2, y0 - ly, x0, y0], fill=(0, 0, 0, a))
        sh = sh.filter(ImageFilter.GaussianBlur(rng.uniform(0.5, 3))); T.alpha_composite(sh)
    # the wall's own shadow on the far side (it is thick)
    if rng.random() < 0.6:
        sh = Image.new('RGBA', T.size, (0, 0, 0, 0)); ds = ImageDraw.Draw(sh); a = int(rng.uniform(40, 120)); w = rng.uniform(2, 8)
        ds.rectangle([x0 - lx, y0 + thick, x0 + thick + w, y0 + thick + w], fill=(0, 0, 0, a)); ds.rectangle([x0 + thick, y0 - ly, x0 + thick + w, y0 + thick + w], fill=(0, 0, 0, a))
        sh = sh.filter(ImageFilter.GaussianBlur(rng.uniform(1, 4))); T.alpha_composite(sh)
    if c in (0, 3): T = T.transpose(Image.FLIP_LEFT_RIGHT)
    if c in (0, 1): T = T.transpose(Image.FLIP_TOP_BOTTOM)
    coeffs = homography_coeffs([(ox, oy), (ox + cw, oy), (ox + cw, oy + ch), (ox, oy + ch)], quad)
    return T.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)

def shadow_layer(quad, off, blur):
    layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(layer).polygon([(x + off[0], y + off[1]) for (x, y) in quad], fill=(0, 0, 0, int(rng.uniform(60, 140))))
    return layer.filter(ImageFilter.GaussianBlur(blur))

def glare(frame):
    g = Image.new('RGBA', (W, H), (0, 0, 0, 0)); d = ImageDraw.Draw(g)
    for _ in range(rng.randint(1, 3)):
        x = rng.uniform(0, W); y = rng.uniform(0, H); rx = rng.uniform(30, 220); ry = rng.uniform(10, 80)
        d.ellipse([x - rx, y - ry, x + rx, y + ry], fill=(255, 255, 255, int(rng.uniform(40, 150))))
    g = g.rotate(rng.uniform(0, 180), expand=False).filter(ImageFilter.GaussianBlur(rng.uniform(8, 30)))
    frame.alpha_composite(g)

def finger(frame):
    g = Image.new('RGBA', (W, H), (0, 0, 0, 0)); d = ImageDraw.Draw(g)
    tone = (int(rng.uniform(150, 230)), int(rng.uniform(100, 170)), int(rng.uniform(80, 140)), 255)
    side = rng.choice(['l', 'r', 't', 'b'])
    w = rng.uniform(50, 110); L = rng.uniform(120, 300)
    if side == 'l': box = [-20, rng.uniform(0, H - L), w, 0]; box[3] = box[1] + L
    elif side == 'r': box = [W - w, rng.uniform(0, H - L), W + 20, 0]; box[3] = box[1] + L
    elif side == 't': box = [rng.uniform(0, W - L), -20, 0, w]; box[2] = box[0] + L
    else: box = [rng.uniform(0, W - L), H - w, 0, H + 20]; box[2] = box[0] + L
    d.rounded_rectangle(box, radius=w / 2, fill=tone)
    frame.alpha_composite(g.filter(ImageFilter.GaussianBlur(1.5)))

STOP_P = float(os.environ.get('STOP_P', '0.5'))

def sample(i):
    bg = background().convert('RGBA')
    scale = rng.uniform(0.45, 0.92)
    rot = math.radians(rng.uniform(-25, 25)) if rng.random() < 0.7 else math.radians(rng.uniform(-4, 4))
    kx = rng.uniform(-0.1, 0.1) if rng.random() < 0.6 else rng.uniform(-0.02, 0.02)
    ky = rng.uniform(-0.1, 0.1) if rng.random() < 0.6 else rng.uniform(-0.02, 0.02)
    cx = W / 2 + rng.uniform(-0.12, 0.12) * W; cy = H / 2 + rng.uniform(-0.12, 0.12) * H
    if rng.random() < 0.12:   # part of the card past the frame edge
        cx += rng.choice([-1, 1]) * rng.uniform(0.25, 0.4) * W
    quad = card_quad(scale, cx, cy, rot, kx, ky)
    # cards fanned underneath
    r = rng.random()
    if r < 0.2:      # a loose fan
        for _ in range(rng.randint(1, 3)):
            q2 = card_quad(scale * rng.uniform(0.97, 1.03), cx + rng.uniform(-0.08, 0.08) * W, cy + rng.uniform(-0.06, 0.1) * H, rot + math.radians(rng.uniform(-12, 12)), kx, ky)
            bg.alpha_composite(shadow_layer(q2, (4, 6), 6))
            place_card(bg, make_card_image(rng.choice(CARDS)), q2)
    elif r < 0.55:   # a tight stack: the cards underneath peek out a few pixels each, drifting one way
        n = rng.randint(2, 10)
        ang = rng.uniform(-math.pi, math.pi) if rng.random() < 0.3 else rng.uniform(math.radians(10), math.radians(80))   # mostly down-right
        per = rng.uniform(0.8, 4.5) * scale / 0.8
        ux, uy = math.cos(ang) * per, math.sin(ang) * per
        drift = math.radians(rng.uniform(-1.5, 1.5))
        sleeved = rng.random() < 0.5
        ox = oy = 0.0; orot = 0.0; stack = []
        for j in range(1, n + 1):
            ox += ux + rng.uniform(-1, 1); oy += uy + rng.uniform(-1, 1); orot += drift + math.radians(rng.uniform(-0.6, 0.6))
            stack.append(card_quad(scale * rng.uniform(0.995, 1.005), cx + ox, cy + oy, rot + orot, kx, ky))
        for q2 in reversed(stack):
            bg.alpha_composite(shadow_layer(q2, (1, 2), 2))
            place_card(bg, make_card_image(rng.choice(CARDS)), q2, sleeve_layer(q2, 0) if sleeved else None)
    if rng.random() < STOP_P: bg.alpha_composite(corner_stop(quad))
    bg.alpha_composite(shadow_layer(quad, (rng.uniform(-8, 8), rng.uniform(2, 12)), rng.uniform(3, 10)))
    r = rng.random()
    sleeve = sleeve_layer(quad, 0) if r < 0.65 else sleeve_layer(quad, rng.uniform(0.03, 0.14), holder=True) if r < 0.8 else None
    place_card(bg, make_card_image(rng.choice(CARDS)), quad, sleeve)
    if rng.random() < 0.5: glare(bg)
    if rng.random() < 0.12: finger(bg)
    out = bg.convert('RGB')
    if rng.random() < 0.6: out = out.filter(ImageFilter.GaussianBlur(rng.uniform(0.3, 2.2)))
    if rng.random() < 0.5:
        arr = np.asarray(out).astype(np.float32) + np.random.default_rng(rng.randrange(1 << 30)).normal(0, rng.uniform(1, 8), (H, W, 3))
        out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    if rng.random() < 0.5: out = ImageEnhance.Brightness(out).enhance(rng.uniform(0.6, 1.3))
    return out, [(x / W, y / H) for (x, y) in quad]


DARK_P = float(os.environ.get('DARK_P', '0'))

def jig_tray(quad, dark=False):
    """The corpus jig: a cardboard tray the card sits in. A tan base a little wider than the card, thick
    corrugated walls down both sides and along the bottom (open at the top), the card's bottom edge on or
    just above the bottom wall, and a deep soft shadow in the gap between the card and the right wall."""
    cw, ch = 252, 352; T = Image.new('RGBA', (cw * 3, ch * 3), (0, 0, 0, 0)); d = ImageDraw.Draw(T)
    ox, oy = cw, ch
    ml, mr = rng.uniform(0.01, 0.12) * cw, rng.uniform(0.01, 0.12) * cw
    mb = rng.uniform(-0.01, 0.06) * ch
    tw = rng.uniform(0.08, 0.3) * cw
    if dark:
        # the tray painted matte black (from 2026-12-13): a near-black, faintly blue-grey base, the cut
        # wall edges a little lighter where the paint catches the light, corrugation dashes near black
        v = rng.uniform(22, 95); tan = (int(v), int(v + rng.uniform(0, 5)), int(v + rng.uniform(0, 10)))
    else:
        tan = (int(rng.uniform(150, 215)), int(rng.uniform(105, 165)), int(rng.uniform(60, 115)))
    base = tan + (255,)
    d.rectangle([ox - ml - tw, 0, ox + cw + mr + tw, oy + ch + mb + tw], fill=base)
    # base texture: faint noise and a lighting gradient
    arr = np.asarray(T).astype(np.float32)
    g = np.linspace(rng.uniform(-18, 18), rng.uniform(-18, 18), T.height)[:, None, None]
    arr[..., :3] += g + np.random.normal(0, rng.uniform(1, 5), arr.shape[:2])[..., None]
    T = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)); d = ImageDraw.Draw(T)
    # walls: the cut edge seen from above, lighter than the base with dark corrugation dashes
    if dark:
        light = tuple(min(255, int(v * rng.uniform(0.85, 1.4))) for v in tan) + (255,)
        dk = tuple(int(v * rng.uniform(0.5, 0.9)) for v in tan) + (255,)
    else:
        light = tuple(min(255, int(v * rng.uniform(1.0, 1.25))) for v in tan) + (255,)
        dk = tuple(int(v * rng.uniform(0.35, 0.65)) for v in tan) + (255,)
    walls = [(ox - ml - tw, 0, ox - ml, oy + ch + mb + tw), (ox + cw + mr, 0, ox + cw + mr + tw, oy + ch + mb + tw), (ox - ml - tw, oy + ch + mb, ox + cw + mr + tw, oy + ch + mb + tw)]
    if rng.random() < 0.15: walls = walls[1:]      # no left wall in view
    for (x0, y0, x1, y1) in walls:
        d.rectangle([x0, y0, x1, y1], fill=light)
        # a darker inner face strip where the wall meets the base
        f = rng.uniform(1, 4)
        if x1 - x0 < y1 - y0: d.rectangle([x0 if x0 > ox else x1 - f, y0, x0 + f if x0 > ox else x1, y1], fill=dk)
        else: d.rectangle([x0, y0, x1, y0 + f], fill=dk)
        if rng.random() < (0.3 if dark else 0.85):
            step = rng.uniform(3.5, 8); dash = step * rng.uniform(0.25, 0.5); inset = rng.uniform(1, 4)
            if x1 - x0 < y1 - y0:     # vertical wall: dashes across its width
                t = y0 + rng.uniform(0, step)
                while t < y1: d.rectangle([x0 + inset, t, x1 - inset, t + dash], fill=dk); t += step
            else:
                t = x0 + rng.uniform(0, step)
                while t < x1: d.rectangle([t, y0 + inset, t + dash, y1 - inset], fill=dk); t += step
    # the deep shadow between the card and the right wall (light from the upper left), and along the bottom
    sh = Image.new('RGBA', T.size, (0, 0, 0, 0)); ds = ImageDraw.Draw(sh)
    a = int(rng.uniform(60, 170)) if dark else int(rng.uniform(90, 210)); wgap = max(2.0, mr + rng.uniform(-0.02, 0.06) * cw)
    ds.rectangle([ox + cw - rng.uniform(0, 6), 0, ox + cw + mr + rng.uniform(0, 3), oy + ch + mb + 2], fill=(0, 0, 0, a))
    if rng.random() < 0.8:
        y0s = oy + ch - rng.uniform(0, 4); ds.rectangle([ox - ml - 2, y0s, ox + cw + mr + 2, max(y0s + 1, oy + ch + mb + rng.uniform(0, 3))], fill=(0, 0, 0, int(a * rng.uniform(0.4, 1.0))))
    if rng.random() < 0.5: ds.rectangle([ox - ml - 2, 0, ox + rng.uniform(0, 4), oy + ch + mb + 2], fill=(0, 0, 0, int(a * rng.uniform(0.2, 0.7))))
    sh = sh.filter(ImageFilter.GaussianBlur(rng.uniform(1.0, 5)))
    T.alpha_composite(sh)
    coeffs = homography_coeffs([(ox, oy), (ox + cw, oy), (ox + cw, oy + ch), (ox, oy + ch)], quad)
    return T.transform((W, H), Image.PERSPECTIVE, coeffs, Image.BICUBIC)

JIG_P = float(os.environ.get('JIG_P', '0'))

def sample_jig(i):
    """A frame from the corpus jig: the card nearly fills the frame, upright, in a loose sleeve, in the tray."""
    bg = background().convert('RGBA')
    scale = rng.uniform(0.68, 0.9)
    rot = math.radians(rng.uniform(-3, 3)) if rng.random() < 0.8 else math.radians(rng.uniform(-10, 10))
    kx = rng.uniform(-0.05, 0.05); ky = rng.uniform(-0.05, 0.05)
    cx = W / 2 + rng.uniform(-0.06, 0.06) * W; cy = H / 2 + rng.uniform(-0.08, 0.08) * H
    quad = card_quad(scale, cx, cy, rot, kx, ky)
    dark = rng.random() < DARK_P
    bg.alpha_composite(jig_tray(quad, dark))
    bg.alpha_composite(shadow_layer(quad, (rng.uniform(-4, 8), rng.uniform(1, 8)), rng.uniform(2, 8)))
    r = rng.random()
    if dark: sleeve = sleeve_layer(quad, 0, soft=True) if r < 0.95 else None
    else: sleeve = sleeve_layer(quad, 0) if r < 0.85 else sleeve_layer(quad, rng.uniform(0.03, 0.1), holder=True) if r < 0.93 else None
    place_card(bg, make_card_image(rng.choice(CARDS)), quad, sleeve)
    if rng.random() < 0.35: glare(bg)
    if rng.random() < 0.05: finger(bg)
    out = bg.convert('RGB')
    if dark: out = out.filter(ImageFilter.GaussianBlur(rng.uniform(1.0, 2.6)))
    elif rng.random() < 0.85: out = out.filter(ImageFilter.GaussianBlur(rng.uniform(0.5, 2.0)))
    arr = np.asarray(out).astype(np.float32)
    if rng.random() < 0.7: arr += np.random.normal(0, rng.uniform(1, 6), arr.shape)
    out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    if rng.random() < 0.5: out = ImageEnhance.Brightness(out).enhance(rng.uniform(0.7, 1.25))
    return out, [(x / W, y / H) for (x, y) in quad]

if __name__ == '__main__':
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 200
    outdir = os.path.join(HERE, 'data'); os.makedirs(outdir, exist_ok=True)
    labels = {}
    start = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    for i in range(start, start + n):
        im, q = sample_jig(i) if rng.random() < JIG_P else sample(i)
        fn = f'{i:05d}.jpg'
        im.save(os.path.join(outdir, fn), quality=rng.randint(55, 92))
        labels[fn] = q
        if (i - start) % 200 == 0: print(i, flush=True)
    lp = os.path.join(outdir, f'labels-{start}.json')
    io.open(lp, 'w', encoding='utf-8').write(json.dumps(labels))
    print('done', n, 'cards', len(CARDS), 'bg frames', len(BG_FRAMES))
