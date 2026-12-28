// `ctrlwhy test`: does the app still answer the way it did?
import type { App } from "./format";
import { writes, type Asked, type Seen } from "./find";
import type { Result } from "./hook";
import type { Test } from "./store";

/** same: nothing changed. reads: the same answer, found another way. changed: another answer, or something else is written.
 *  asks: the app asks for something the recording has no answer to, so the outcome can't be judged. */
export type Verdict = "same" | "reads" | "changed" | "asks" | "skipped";

export function verdict(res: Result | undefined, t: Test): Verdict {
  if (t.r.skip) return "skipped";
  if (!res) return "changed";
  const s = res.seen;
  if (s.unknown.length) return "asks";
  if (!res.answer || res.differs.length) return "changed";
  if ([...s.missing, ...s.extra, ...s.changed.map((c) => c.now)].some(writes)) return "changed";
  return s.missing.length || s.extra.length || s.changed.length ? "reads" : "same";
}

/** What changed, in a form that can be compared between two runs. */
export function fingerprint(res: Result | undefined): string {
  if (!res) return "nothing";
  const s = res.seen;
  return JSON.stringify([res.error ? "error" : "", res.differs.map((d) => d.at), names(s.missing), names(s.extra), names(s.changed.map((c) => c.now)), names(s.unknown)]);
}
const names = (l: Asked[]): string[] => l.map((a) => a.ask.replace(/\s+/g, " "));

export interface Line { text: string; tone: "was" | "now" | "plain" | "dim" }

export const show = (v: unknown): string => {
  if (v === undefined) return "nothing";
  const s = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v);
  return s.length > 90 ? s.slice(0, 89) + "…" : s;
};
const flat = (s: string, max = 100): string => { const x = s.replace(/\s+/g, " ").trim(); return x.length > max ? x.slice(0, max - 1) + "…" : x; };

export const asked = (a: Asked): string => {
  const w = a.with === undefined ? "" : a.to === "redis" && Array.isArray(a.with) ? " " + a.with.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") : "  " + JSON.stringify(a.with);
  return `${a.to === "http" ? "" : a.to + ": "}${flat(a.ask + w, 130)}`;
};

/** The differences as short lines: what was, what is now. */
export function explain(res: Result, max = 6): string[] {
  const out: string[] = [];
  if (res.error) out.push(res.error === "socket hang up" ? "The app closed the connection without an answer." : res.error);
  const more = (n: number, what: string): void => { if (n > 0) out.push(`… and ${n} more ${what}`); };
  for (const d of res.differs.slice(0, max)) out.push(`${d.at === "body" ? "the answer" : d.at.replace(/^body\.?/, "")}   ${show(d.was)}  →  ${show(d.now)}`);
  more(res.differs.length - max, "differences");
  out.push(...calls(res.seen, max));
  return out;
}

export function calls(s: Seen, max = 4): string[] {
  const out: string[] = [];
  for (const a of s.unknown.slice(0, max)) out.push(`not recorded   ${asked(a)}`);
  for (const c of s.changed.slice(0, max)) {
    const d = c.differs.length === 1 && c.differs[0].at !== "ask" ? `   ${show(c.differs[0].was)}  →  ${show(c.differs[0].now)}` : "";
    out.push(d ? `${writes(c.now) ? "saves" : "asks"}   ${c.now.to}: ${flat(c.now.ask, 60)}${d}` : `was   ${asked(c.was)}`, ...(d ? [] : [`now   ${asked(c.now)}`]));
  }
  for (const a of s.missing.slice(0, max)) out.push(`no longer ${writes(a) ? "does" : "asks"}   ${asked(a)}`);
  const extra = new Map<string, number>();
  for (const a of s.extra) extra.set(asked({ ...a, with: undefined }), (extra.get(asked({ ...a, with: undefined })) || 0) + 1);
  for (const [k, n] of [...extra].slice(0, max)) out.push(`${n === 1 ? "once more" : `${n} times more`}   ${k}`);
  return out;
}

export interface Summary { same: number; reads: number; changed: number; asks: number; skipped: number }
export function count(tests: Test[], results: Map<number, Result>): Summary {
  const s: Summary = { same: 0, reads: 0, changed: 0, asks: 0, skipped: 0 };
  for (const t of tests) s[verdict(results.get(t.n), t)]++;
  return s;
}
export type { App };
