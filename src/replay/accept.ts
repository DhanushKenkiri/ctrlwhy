// The new answer is the right one: write it down, with who it was meant by and why.
import type { App, Json, Recording } from "./format";
import type { Result } from "./hook";
import { play, type Played, type PlayOptions } from "./run";
import { saveTest, type Test } from "./store";
import { explain, verdict } from "./test";

export interface Accepted { done: Test[]; cannot: Array<{ test: Test; why: string }> }
const PASSING = ["date", "connection", "keep-alive"];

export async function accept(cwd: string, dir: string, app: App, tests: Test[], results: Map<number, Result>, o: { commit?: string; why?: string; play?: (o: PlayOptions) => Promise<Played> } = {}): Promise<Accepted> {
  const out: Accepted = { done: [], cannot: [] };
  for (const t of tests) {
    const res = results.get(t.n), v = verdict(res, t);
    if (v === "same" || v === "skipped") continue;
    if (!res?.answer) { out.cannot.push({ test: t, why: res?.error || "It was not answered." }); continue; }
    if (v === "asks") { out.cannot.push({ test: t, why: `It asks ${res.seen.unknown[0].to} for something new. Record it again, with the database running.` }); continue; }
    const r: Recording = t.r;
    const what = explain(res, 3).join("; ");
    if (res.keep) {
      const { answer, asks } = res.keep;
      if (res.differs.length) {
        const headers = { ...answer.headers };
        for (const h of PASSING) { if (h in r.response.headers) headers[h] = r.response.headers[h]; else delete headers[h]; }
        r.response = { ...answer, headers };
      }
      res.seen.changed.forEach((c, i) => {
        const call = r.calls.find((x) => x.to === c.was.to && x.ask === c.was.ask && same(x.with, c.was.with));
        if (!call) return;
        call.ask = asks[i].ask;
        if (asks[i].with === undefined) delete call.with; else call.with = asks[i].with;
        delete call.takes;
      });
    }
    for (const m of res.seen.missing) { const i = r.calls.findIndex((x) => x.to === m.to && x.ask === m.ask && same(x.with, m.with)); if (i >= 0) r.calls.splice(i, 1); }
    for (const x of res.seen.extra) { const call = r.calls.find((y) => y.to === x.to && y.ask === x.ask); if (call) r.calls.push({ ...call }); }
    r.accepted = [...(r.accepted || []), { at: new Date().toISOString(), commit: o.commit, what, why: o.why }];
    saveTest(dir, t);
    out.done.push(t);
  }
  if (out.done.length) {
    // Written down is not the same as repeatable. Run it once more to be sure.
    const p = await (o.play || ((x: PlayOptions) => play(cwd, dir, app, x)))({ last: Math.max(...out.done.map((t) => t.n)) });
    for (const t of [...out.done]) {
      const v = verdict(p.results.get(t.n), t);
      if (v === "same" || v === "reads") continue;
      out.done.splice(out.done.indexOf(t), 1);
      out.cannot.push({ test: t, why: `It answers differently again: ${explain(p.results.get(t.n)!, 1)[0] || p.why || ""}` });
    }
  }
  return out;
}

const same = (a: Json | undefined, b: Json | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);
