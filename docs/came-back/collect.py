"""Which packages did a project remove, add back, and remove again? Reads the package.json history of popular projects.

For each repo: a bare clone without file contents, the main line of history (first parent) of its package.json, then every
version of that one file. A package counts as present if it is in any dependency section, so moving it from
devDependencies to dependencies is not a removal. Writes one JSON per repo to OUT; a repo already there is skipped.
Usage: collect.py OUT owner/repo[:path] ...
"""
import json, os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
OUT = sys.argv[1]
ENV = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never", "LC_ALL": "C.UTF-8"}
SECTIONS = ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies")

def git(d, *a, inp=None, t=600):
    p = subprocess.run(["git", "-c", "core.longpaths=true", *(["-C", d] if d else []), *a], input=inp, capture_output=True, timeout=t, env=ENV)
    if p.returncode: raise RuntimeError(p.stderr.decode("utf-8", "replace")[-200:])
    return p.stdout

def one(spec):
    repo, _, path = spec.partition(":"); path = path or "package.json"
    name = spec.replace("/", "_").replace(":", "_"); out = os.path.join(OUT, name + ".json"); d = os.path.join(OUT, name + ".git")
    if os.path.exists(out): return spec, "have it"
    try:
        if not os.path.exists(d):
            git(None, "clone", "-q", "--bare", "--single-branch", "--filter=blob:none", f"https://github.com/{repo}.git", d)
        log = git(d, "log", "--first-parent", "-m", "--reverse", "--raw", "--no-abbrev", "--no-renames", "--format=C\x1f%H\x1f%cI\x1f%an\x1f%s", "--", path).decode("utf-8", "replace")
        commits, cur = [], None
        for l in log.splitlines():
            if l.startswith("C\x1f"): _, h, when, who, s = l.split("\x1f", 4); cur = dict(h=h, when=when, who=who, s=s)
            elif l.startswith(":") and l.endswith("\t" + path) and cur:
                cur["blob"] = l.split()[3]; commits.append(cur); cur = None
        blobs = sorted({c["blob"] for c in commits if set(c["blob"]) != {"0"}})
        for i in range(0, len(blobs), 4000):
            git(d, "-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "origin", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", inp="\n".join(blobs[i:i + 4000]).encode())
        raw = git(d, "cat-file", "--batch", inp="\n".join(blobs).encode()); files, p = {}, 0
        while p < len(raw):
            e = raw.index(b"\n", p); head = raw[p:e].decode().split(); n = int(head[2]); files[head[0]] = raw[e + 1:e + 1 + n]; p = e + 2 + n
        states, bad = [], 0
        for c in commits:
            try: j = json.loads(files[c["blob"]].decode("utf-8-sig"))
            except Exception: bad += 1; continue   # a broken or deleted file says nothing about a decision
            deps = sorted({k for s in SECTIONS if isinstance(j.get(s), dict) for k in j[s]})
            states.append({**c, "deps": deps})
        json.dump({"repo": repo, "path": path, "bad": bad, "commits": len(commits), "states": states}, open(out, "w", encoding="utf-8"))
        return spec, f"{len(commits)} versions, {bad} unreadable"
    except Exception as e: return spec, f"FAILED {type(e).__name__} {str(e)[:160]}"

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    with ThreadPoolExecutor(3) as ex:
        for s, r in ex.map(one, sys.argv[2:]): print(s, "|", r, flush=True)
