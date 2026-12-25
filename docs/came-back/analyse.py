"""Removed, back, removed again: reads collect.py's files and writes cases.json.

What is left out, so an accident isn't counted as a decision:
  - big reshuffles: a commit that drops or adds more than half of all packages (at least 8), such as a move to a monorepo;
  - blinks: a package gone and back within a day, or back and gone within a day (a bad merge or a quick undo);
  - moves: a package that joined another package.json of the same project in the same commit (moves.py finds those).
Usage: analyse.py DATA_FOLDER OUT.json
"""
import datetime as dt, glob, json, os, sys
DAY = 86400

def ts(s): return dt.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()

def changes(states):
    """[(state index, added set, removed set)] without the big reshuffles."""
    out, prev, seen_reshuffle = [], None, 0
    for i, s in enumerate(states):
        cur = set(s["deps"])
        if prev is not None:
            add, rem = cur - prev, prev - cur
            big = max(len(prev), len(cur))
            if (len(rem) >= 8 and len(rem) > big / 2) or (len(add) >= 8 and len(add) > big / 2 and i > 1): seen_reshuffle += 1; out.append((i, None, None))
            elif add or rem: out.append((i, add, rem))
        prev = cur
    return out, seen_reshuffle

def stories(states, moves):
    """package -> its list of [when it came, when it went], reshuffles ignored: they reset what we know."""
    ev, resh = changes(states)
    hist = {}
    for d in states[0]["deps"]: hist[d] = [("in", 0)]
    for i, add, rem in ev:
        if add is None:                                   # start again from here
            now = set(states[i]["deps"])
            for d in list(hist):
                if hist[d] and (hist[d][-1][0] == "in") != (d in now): hist[d].append(("cut", i))
            for d in now:
                if d not in hist or hist[d][-1][0] == "cut": hist.setdefault(d, []).append(("in", i))
            continue
        for d in add: hist.setdefault(d, []).append(("in", i))
        for d in rem: hist.setdefault(d, []).append(("cut" if d in moves.get(states[i]["h"], ()) else "out", i))
    T = [ts(s["when"]) for s in states]
    clean = {}
    for d, h in hist.items():
        h2 = []
        for e in h:
            if h2 and h2[-1][0] != "cut" and e[0] != "cut" and abs(T[e[1]] - T[h2[-1][1]]) < DAY and len(h2) > 0 and h2[-1][0] != e[0]:
                h2.pop(); continue                          # a blink: both ends go
            if h2 and h2[-1][0] == e[0]: continue
            h2.append(e)
        clean[d] = h2
    return clean, resh

def main():
    cases, tot = [], dict(repos=0, versions=0, packages=0, removed=0, back=0, again=0, three=0, repos_back=0, repos_again=0, reshuffles=0, comebacks=0, left_again=0, removals=0, moved=0)
    for f in sorted(x for x in glob.glob(os.path.join(sys.argv[1], "*.json")) if not x.endswith(".moves.json")):
        moves = json.load(open(f[:-5] + ".moves.json", encoding="utf-8")); tot["moved"] += sum(map(len, moves.values()))
        j = json.load(open(f, encoding="utf-8")); st = j["states"]
        if not st: continue
        h, resh = stories(st, moves); tot["repos"] += 1; tot["versions"] += len(st); tot["packages"] += len(h); tot["reshuffles"] += resh; rb = ra = 0
        for d, e in h.items():
            seqs, cur = [], []
            for x in e:
                if x[0] == "cut": seqs.append(cur); cur = []
                else: cur.append(x)
            seqs.append(cur)
            outs = max(sum(k == "out" for k, _ in s) for s in seqs)
            back = max(sum(a[0] == "out" and b[0] == "in" for a, b in zip(s, s[1:])) for s in seqs)
            again = max(sum(s[i][0] == "out" and s[i + 1][0] == "in" and s[i + 2][0] == "out" for i in range(len(s) - 2)) for s in seqs)
            tot["removed"] += outs > 0; tot["back"] += back > 0; tot["again"] += again > 0; tot["three"] += outs >= 3; rb += back > 0; ra += again > 0
            at = lambda i: {x: st[i][x] for x in ("h", "when", "who", "s")}
            pairs = [dict(out=at(x[1]), back=at(y[1]), days=(ts(st[y[1]]["when"]) - ts(st[x[1]]["when"])) / DAY,
                          left=next((at(z[1]) for z in s[i + 2:] if z[0] == "out"), None))
                     for s in seqs for i, (x, y) in enumerate(zip(s, s[1:])) if x[0] == "out" and y[0] == "in"]
            tot["comebacks"] += len(pairs); tot["left_again"] += sum(p["left"] is not None for p in pairs); tot["removals"] += sum(k == "out" for s in seqs for k, _ in s)
            if pairs: cases.append(dict(repo=j["repo"], pkg=d, outs=outs, here=d in st[-1]["deps"], pairs=pairs))
        tot["repos_back"] += rb > 0; tot["repos_again"] += ra > 0
    json.dump(dict(totals=tot, cases=cases), open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(tot)
    return cases

if __name__ == "__main__":
    main()
