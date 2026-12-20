"""Extract a bench file's crops into fixtures/bench-<id>/ with a manifest, and export every
attempt of every bench file (ocr + expected) to public/dev-ocr-all.json for the pane regression."""
import sys, json, os, io, base64, re, glob
sys.stdout.reconfigure(encoding='utf-8')
ROOT = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager"
DL = r"C:\Users\mindc\Downloads"

def slug(s):
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return s or "card"

def extract(bid):
    m = json.load(io.open(os.path.join(DL, f"bind-bench-{bid}.json"), encoding="utf-8"))
    out = os.path.join(ROOT, "public", "corpus", bid)
    os.makedirs(out, exist_ok=True)
    crops = m.get("cropImages") or []
    byKey = {}
    for c in crops:
        byKey[(c["card"], c["attempt"], c.get("kind", "card"))] = c["jpeg"]
    man = []
    for ci, c in enumerate(m["cards"]):
        name = c.get("name") or c.get("card") or "card"
        for a in c["attempts"]:
            rec = {"card": name, "number": c.get("number"), "expected": c.get("expected"), "finish": c.get("finish"), "lang": c.get("lang", "en"),
                   "conditions": m.get("conditions"), "build": (m.get("build") or {}).get("id"),
                   "read": {k: a.get(k) for k in ("i", "number", "total", "best", "conf", "hit", "sharp", "foil", "tilt", "skew", "found", "box", "quad", "cardPct", "ms", "still")},
                   "ocr": a.get("ocr")}
            rec["read"]["best"] = (a.get("best") or {}).get("id")
            rec["read"]["conf"] = (a.get("best") or {}).get("conf")
            for kind, suffix in (("card", ""), ("corner", "-corner"), ("corner-right", "-right"), ("wide", "-wide")):
                j = byKey.get((ci, a["i"], kind))
                if not j: continue
                fn = f"{ci:02d}-{slug(name)}-{a['i']}{suffix}.jpg"
                io.open(os.path.join(out, fn), "wb").write(base64.b64decode(j.split(",", 1)[1]))
                rec["file" if kind == "card" else kind] = fn
            man.append(rec)
    io.open(os.path.join(out, "manifest.json"), "w", encoding="utf-8").write(json.dumps(man, ensure_ascii=False, indent=0))
    print(bid, "attempts", len(man), "crops", len(crops))

def export_all():
    rows = []
    for f in sorted(glob.glob(os.path.join(DL, "bind-bench-*.json"))):
        if "(" in os.path.basename(f): continue
        m = json.load(io.open(f, encoding="utf-8"))
        bid = os.path.basename(f)[11:-5]
        for c in m["cards"]:
            name = c.get("name") or c.get("card")
            ja = c.get("lang") == "ja" or any(str(e).startswith("ja:") for e in (c.get("expected") or []))
            for a in c["attempts"]:
                rows.append({"bench": bid, "card": name, "expected": c.get("expected") or [], "ja": ja, "ocr": a.get("ocr"), "best": (a.get("best") or {}).get("id"), "conf": (a.get("best") or {}).get("conf"), "hit": a.get("hit")})
    io.open(os.path.join(ROOT, "public", "dev-ocr-all.json"), "w", encoding="utf-8").write(json.dumps(rows, ensure_ascii=False))
    print("exported", len(rows), "reads from", len(set(r["bench"] for r in rows)), "files")

if __name__ == "__main__":
    for b in sys.argv[1:]: extract(b)
    export_all()
