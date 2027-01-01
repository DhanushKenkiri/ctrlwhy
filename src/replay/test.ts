// `ctrlwhy test`: does the app still answer the way it did?
import type { App, Json } from "./format";
import { keeps, writes, type Asked, type Seen } from "./find";
import type { Result } from "./hook";
import type { Test } from "./store";
import type { Trouble } from "./trouble";

/** same: nothing changed. reads: the same answer, found another way. changed: another answer, or something else is written.
 *  asks: the app asks for something the recording has no answer to, so the outcome can't be judged. */
export type Verdict = "same" | "reads" | "changed" | "asks" | "skipped";

export function verdict(res: Result | undefined, t: Test): Verdict {
  if (t.r.skip) return "skipped";
  if (!res) return "changed";
  const s = res.seen;
  if (s.unknown.length || (s.beside?.length && !res.trouble && (!res.answer || res.differs.length))) return "asks";
  if (!res.answer || res.differs.length) return "changed";
  if ([...s.missing, ...s.extra.filter((x) => !keeps(x)), ...s.changed.map((c) => c.now)].some(writes) || s.changed.some(aboutSomethingElse)) return "changed";
  return s.missing.length || s.extra.length || s.changed.length ? "reads" : "same";
}

/**
 * The same question with another value in it: somebody else's id, another page. The recording has no rows for that, so the
 * answer only looks right. A question in other words is most often a refactoring, and so is another name for a cache entry.
 */
const aboutSomethingElse = (c: Seen["changed"][number]): boolean => c.was.ask === c.now.ask && c.now.to !== "redis" && c.differs.length > 0 && c.differs.every((d) => d.was !== undefined && d.now !== undefined);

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
/** Two long texts, cut down to where they part. */
export function pair(was: unknown, now: unknown): string {
  if (typeof was === "string" && typeof now === "string" && Math.max(was.length, now.length) > 60) {
    let a = 0, z = 0;
    while (a < was.length && was[a] === now[a]) a++;
    while (z < was.length - a && z < now.length - a && was[was.length - 1 - z] === now[now.length - 1 - z]) z++;
    const from = Math.max(0, a - 24);
    const part = (s: string): string => { const end = Math.min(s.length - z + 12, a + 60); return `${from ? "…" : ""}${s.slice(from, Math.max(end, a))}${end < s.length ? "…" : ""}`; };
    return `${JSON.stringify(part(was))}  →  ${JSON.stringify(part(now))}`;
  }
  return `${show(was)}  →  ${show(now)}`;
}
const squeeze = (s: string): string => s.replace(/\s+/g, " ").trim();
const flat = (s: string, max = 100): string => { const x = s.replace(/\s+/g, " ").trim(); return x.length > max ? x.slice(0, max - 1) + "…" : x; };

export const asked = (a: Asked): string => {
  const w = a.with === undefined || (Array.isArray(a.with) && !a.with.length) ? "" : a.to === "redis" && Array.isArray(a.with) ? " " + a.with.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") : "  " + JSON.stringify(a.with);
  return `${a.to === "http" ? "" : a.to + ": "}${flat(a.ask + w, 130)}`;
};

const brief = (v: Json | undefined): string => { const x = v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v); return flat(x, 100); };

export function troubleLines(t: Trouble | undefined): string[] {
  return t ? [t.message, ...(t.file ? [`  at ${t.in ? `${t.in}  ` : ""}${t.file}:${t.line}`] : [])] : [];
}

/** "body.total" is "total". The fields of a gRPC message have numbers: [1].4.1 */
const place = (at: string): string => at.replace(/^body\.?/, "").replace(/\["(\d+)"\]/g, ".$1").replace(/\.\$(?:double|float|int|fixed\d+)$/, "").replace(/^\./, "");

/** The differences as short lines: what was, what is now. `was`: what was recorded. */
export function explain(res: Result, max = 6): string[] {
  const out: string[] = [];
  // It stopped because of a question that has no recorded answer. Then the question is the news, not the crash.
  if (res.error && res.seen.unknown.length) return [...calls({ ...res.seen, missing: [], extra: [] }, max), `${res.error}${/^The app/.test(res.error) ? " Handle a failed call there, or record this request again." : ""}`];
  if (res.error) return [res.error === "socket hang up" ? "The app closed the connection without an answer." : res.error, ...troubleLines(res.trouble), ...calls({ ...res.seen, missing: [], extra: [] }, max)];
  const status = res.differs.find((d) => d.at === "status");
  if (status) {
    // Another status is another answer altogether. Listing every field that is gone would only hide it.
    out.push(`${show(status.was)}  →  ${show(status.now)}   ${brief(res.answer?.body)}`.trimEnd(), ...troubleLines(res.trouble));
    const s = res.seen;
    out.push(...few(calls(res.trouble ? { ...s, missing: [], extra: [], changed: [], beside: undefined } : s, 50), 4));
    return out;
  }
  const more = (n: number, what: string): void => { if (n > 0) out.push(`… and ${n} more ${what}`); };
  for (const d of res.differs.slice(0, max)) out.push(`${/^body(?:\.\$text)?$/.test(d.at) ? "the text" : place(d.at)}   ${pair(d.was, d.now)}`);
  more(res.differs.length - max, "differences");
  // The answer is the news. What was asked on the way to it only helps when it is short.
  out.push(...few(calls(res.seen, 50), res.differs.length ? 4 : max * 2));
  return out;
}

const few = (l: string[], max: number): string[] => (l.length > max + 1 ? [...l.slice(0, max), `… and ${l.length - max} more in what it asks and saves`] : l);

export function calls(all: Seen, max = 4): string[] {
  const out: string[] = [];
  // A driver asks for the columns of a statement before it runs it. When both are news, that is one piece of news.
  const bare = (a: Asked): string => a.ask.replace(/^DESCRIBE /, "");
  const once = <T>(list: T[], of: (x: T) => Asked): T[] => list.filter((x) => { const a = of(x); return bare(a) === a.ask || !list.some((y) => of(y).ask === bare(a)); });
  const s: Seen = { ...all, unknown: once(all.unknown, (x) => x), changed: once(all.changed, (x) => x.now), missing: once(all.missing, (x) => x), extra: once(all.extra, (x) => x) };
  for (const a of [...s.unknown, ...(s.beside || [])].slice(0, max)) out.push(`not recorded   ${asked(a)}`);
  for (const c of s.changed.slice(0, max)) {
    const d = c.differs.length === 1 && c.differs[0].at !== "ask" ? `   ${pair(c.differs[0].was, c.differs[0].now)}` : "";
    if (d) out.push(`${writes(c.now) ? "saves" : "asks"}   ${c.now.to}: ${flat(c.now.ask, 60)}${d}`);
    else if (c.differs.length === 1) out.push(`${writes(c.now) ? "saves" : "asks"}   ${c.now.to}:  ${pair(squeeze(c.was.ask), squeeze(c.now.ask))}`);
    else out.push(`was   ${asked(c.was)}`, `now   ${asked(c.now)}`);
  }
  for (const a of s.missing.slice(0, max)) out.push(`no longer ${writes(a) ? "does" : "asks"}   ${asked(a)}`);
  for (const a of s.extra.filter((x) => x.fresh).slice(0, max)) out.push(`now also does   ${asked(a)}`);
  const extra = new Map<string, number>();
  for (const a of s.extra) if (!a.fresh) extra.set(asked({ ...a, with: undefined }), (extra.get(asked({ ...a, with: undefined })) || 0) + 1);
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
