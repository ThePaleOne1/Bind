"""Copy the fixture corpus into public/corpus/ for the Desk's corpus editor and write
public/corpus/index.json: one entry per bench with build id/time, rig, lighting and counts,
newest build first."""
import sys, json, os, io, glob, shutil
sys.stdout.reconfigure(encoding='utf-8')
ROOT = r"C:\Users\mindc\OneDrive\Desktop\Projects\Card Collection Manager"
DL = r"C:\Users\mindc\Downloads"
OUT = os.path.join(ROOT, "public", "corpus")
os.makedirs(OUT, exist_ok=True)
index = []
for d in sorted(glob.glob(os.path.join(OUT, "*"))):
    if not os.path.isdir(d): continue
    bid = os.path.basename(d)
    mp = os.path.join(d, "manifest.json")
    if not os.path.exists(mp): continue
    man = json.load(io.open(mp, encoding="utf-8"))
    src = os.path.join(DL, f"bind-bench-{bid}.json")
    meta = {}
    if os.path.exists(src):
        m = json.load(io.open(src, encoding="utf-8"))
        meta = {"build": (m.get("build") or {}).get("id"), "buildTime": (m.get("build") or {}).get("time"), "at": m.get("at") or m.get("time"), "conditions": m.get("conditions"), "cards": len(m.get("cards") or [])}
    n = sum(1 for f in os.listdir(d) if f.endswith(".jpg") or f == "manifest.json")
    hits = sum(1 for a in man if a.get("read", {}).get("hit"))
    index.append({"id": bid, **meta, "attempts": len(man), "hits": hits, "wide": sum(1 for a in man if a.get("wide")), "corners": sum(1 for a in man if a.get("corner")), "right": sum(1 for a in man if a.get("corner-right")), "files": n})
    print(bid, meta.get("build"), meta.get("buildTime"), f"{hits}/{len(man)}", "files", n)
index.sort(key=lambda e: (e.get("at") or e.get("buildTime") or "", e["id"]), reverse=True)
io.open(os.path.join(OUT, "index.json"), "w", encoding="utf-8").write(json.dumps(index, ensure_ascii=False, indent=1))
print("index", len(index))
