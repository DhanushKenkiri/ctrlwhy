"""Step 2: a package that left the top package.json but joined another package.json of the same project in the same commit
was moved, not removed. For each repo that collect.py read, writes NAME.moves.json: {commit: [packages that moved]}.
Usage: moves.py DATA_FOLDER
"""
import glob, json, os, sys
from concurrent.futures import ThreadPoolExecutor
sys.argv[1:] = [os.path.abspath(sys.argv[1]), *sys.argv[2:]]
from collect import SECTIONS, git
DATA = sys.argv[1]

def deps(raw):
    try: j = json.loads(raw.decode("utf-8-sig"))
    except Exception: return set()
    return {k for s in SECTIONS if isinstance(j, dict) and isinstance(j.get(s), dict) for k in j[s]}

def one(f):
    out = f[:-5] + ".moves.json"; d = f[:-5] + ".git"
    if os.path.exists(out): return f, "have it"
    try:
        J = json.load(open(f, encoding="utf-8")); st, top = J["states"], J["path"]
        gone = {b["h"]: set(a["deps"]) - set(b["deps"]) for a, b in zip(st, st[1:]) if set(a["deps"]) - set(b["deps"])}
        if not gone: json.dump({}, open(out, "w")); return f, "nothing removed"
        raw = git(d, "diff-tree", "--stdin", "-r", "--raw", "--no-abbrev", "--no-renames", "--", ":(glob)**/package.json",
                  inp="".join(f"{h} {p}\n" for h, p in zip(gone, git(d, "rev-parse", *[h + "^1" for h in gone]).decode().split())).encode() if len(gone) < 400 else
                      "".join(f"{l.split()[0]} {l.split()[1]}\n" for l in git(d, "rev-list", "--parents", "--no-walk=unsorted", "--stdin", inp="\n".join(gone).encode()).decode().splitlines() if len(l.split()) > 1).encode()).decode("utf-8", "replace")
        ch, cur = {}, None
        for l in raw.splitlines():
            if l.startswith(":"):
                meta, path = l.split("\t", 1); _, _, a, b, _ = meta.split()
                if path != top and "node_modules/" not in path: ch.setdefault(cur, []).append((a, b))
            elif l.strip(): cur = l.split()[0]
        blobs = sorted({x for v in ch.values() for p in v for x in p if set(x) != {"0"}}); files = {}
        for i in range(0, len(blobs), 4000):
            git(d, "-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "origin", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", inp="\n".join(blobs[i:i + 4000]).encode())
        if blobs:
            r, p = git(d, "cat-file", "--batch", inp="\n".join(blobs).encode()), 0
            while p < len(r):
                e = r.index(b"\n", p); h = r[p:e].decode().split(); n = int(h[2]); files[h[0]] = deps(r[e + 1:e + 1 + n]); p = e + 2 + n
        moves = {}
        for h, v in ch.items():
            joined = {x for a, b in v for x in files.get(b, set()) - files.get(a, set())}
            m = sorted(gone.get(h, set()) & joined)
            if m: moves[h] = m
        json.dump(moves, open(out, "w", encoding="utf-8")); return f, f"{sum(map(len, moves.values()))} of {sum(map(len, gone.values()))} moved"
    except Exception as e: return f, f"FAILED {type(e).__name__} {str(e)[:160]}"

if __name__ == "__main__":
    fs = sorted((f for f in glob.glob(os.path.join(DATA, "*.json")) if not f.endswith(".moves.json")), key=os.path.getsize)
    with ThreadPoolExecutor(4) as ex:
        for f, r in ex.map(one, fs): print(os.path.basename(f)[:-5], "|", r, flush=True)
