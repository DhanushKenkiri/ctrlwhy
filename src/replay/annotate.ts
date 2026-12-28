// `ctrlwhy blame "POST /orders"`: the answer, and next to every field the commit since which it is like that. What git
// blame does for the lines of a file, found by sending the request to the app as it was at older commits.
import { readCommits, type CommitMeta } from "../core/git";
import { ago } from "../core/util";
import { Case, DIRTY, GONE, firstOther, reach, type FindOptions, type Mark } from "./culprit";
import type { Json } from "./format";
import { plural, type Paint } from "./report";
import type { Played } from "./run";
import { faceless } from "./same";
import { show } from "./test";
import type { Test } from "./store";

type Step = string | number;
export interface Field {
  at: Step[];                 // where in the body; ["status"] of its own for the status
  value: Json | undefined;
  commit?: CommitMeta;        // none: not committed yet
  earlier?: boolean;          // it was like this before that commit too, but older ones can't tell
  before?: Json;              // what it was before that commit
  made?: boolean;             // the app makes up a new one every time
}
export interface Annotated { n: number; status: Field; fields: Field[]; searched: number; ran: number; ms: number; oldest?: { commit: CommitMeta; starts: boolean; why: string } }

const MOST = 5, FIELDS = 120;
export const nameOf = (at: Step[]): string => at.reduce<string>((s, k) => (typeof k === "number" ? `${s}[${k}]` : s ? `${s}.${k}` : k), "");

/** The places that get a line of their own. Of a long list only the first few items are looked at. */
function places(v: Json | undefined, at: Step[] = [], out: Step[][] = []): Step[][] {
  const inside: [Step, Json][] = Array.isArray(v) ? v.slice(0, MOST).map((x, i) => [i, x]) : v && typeof v === "object" ? Object.entries(v) : [];
  if (!inside.length) { if (out.length < FIELDS) out.push(at); return out; }
  for (const [k, x] of inside) places(x, [...at, k], out);
  return out;
}

const dig = (v: Json | undefined, at: Step[]): Json | undefined => at.reduce<Json | undefined>((x, k) => (x && typeof x === "object" ? (x as Record<Step, Json>)[k] : undefined), v);

export async function annotate(o: FindOptions, t: Test): Promise<Annotated> {
  const c = await Case.open({ ...o, failing: [t.n] });
  const answer = (p: Played): Json | undefined => p.results.get(t.n)?.answer?.body as Json | undefined;
  const value = (p: Played, at: Step[] | null): Json | undefined => (at ? dig(answer(p), at) : p.results.get(t.n)?.answer?.status);
  /** One field in a form two runs can be compared by. "recorded" when it is what was recorded, apart from what the app made up. */
  const marked = (at: Step[] | null): Mark => (p) => {
    const r = p.results.get(t.n);
    if (!r?.answer) return GONE;
    const name = at ? ["body", nameOf(at)].filter(Boolean).join(at.length && typeof at[0] === "number" ? "" : ".") : "status";
    const here = (d: string): boolean => d === name || (at !== null && (d === "body" || [".", "["].some((x) => d.startsWith(name + x) || name.startsWith(d + x))));
    if (!r.differs.some((d) => here(d.at))) return "recorded";
    // It asked the database something else than when it was recorded, so what it would have answered isn't known.
    return r.seen.unknown.length ? GONE : JSON.stringify(faceless(value(p, at))) ?? "nothing";
  };
  try {
    const now = c.dirty.length ? o.now : await c.run(c.head);
    const r = now.results.get(t.n);
    if (!r?.answer) throw new Error(`${t.r.request} gives no answer now. ${r?.error || now.why || ""}`.trim());
    const metas = new Map<string, CommitMeta>();
    const since: { f: Field; sha?: string }[] = [];
    let searched = 0, stopped: number | undefined;
    for (const at of [null, ...places(answer(now))]) {
      const v = value(now, at), by = marked(at), f: Field = { at: at ?? ["status"], value: v }, today = by(now, t);
      since.push({ f });
      const old = at && dig(t.r.response.body as Json, at);
      if (today === "recorded" && at && JSON.stringify(old) !== JSON.stringify(v)) f.made = true;
      if (today === GONE) { f.earlier = true; since[since.length - 1].sha = c.head; continue; }
      const same: Mark = (p, x) => { const m = by(p, x); return m === GONE ? GONE : m === today ? "now" : "before"; };
      if (c.dirty.length) {
        const m = await c.see(c.head, t.n, same);
        if (m !== "now") { if (m === "before") f.before = value(c.cache.get(c.head)!, at); continue; }
      }
      const { near, far, gone } = await reach(c, t.n, same);
      let sha = c.history[near];
      if (far > near) {
        const states = c.history.slice(near, far + 1).reverse();
        const hit = await firstOther(states, 0, "before", (s) => c.see(s, t.n, same), c.aside(states), () => c.late());
        if (hit) { sha = states[hit.index]; f.earlier = hit.unsure.length > 0; if (!f.earlier) f.before = value(c.cache.get(states[hit.index - 1])!, at); }
        searched = Math.max(searched, far + 1);
      } else {
        f.earlier = near < c.history.length - 1;
        if (gone > near) stopped = gone;
        searched = Math.max(searched, near + 1);
      }
      since[since.length - 1].sha = sha;
    }
    const need = [...new Set(since.flatMap((x) => x.sha ?? []))];
    for (const m of await readCommits(o.root, need)) metas.set(m.sha, m);
    for (const x of since) if (x.sha) x.f.commit = metas.get(x.sha);
    const [status, ...fields] = since.map((x) => x.f);
    return {
      n: t.n, status, fields, searched, ran: c.w.runs, ms: c.ms(),
      oldest: stopped === undefined ? undefined : { commit: (await readCommits(o.root, [c.history[stopped]]))[0], starts: Boolean(c.cache.get(c.history[stopped])?.results.has(t.n)), why: c.cache.get(c.history[stopped])?.why || "" },
    };
  } finally { await c.w.close(); }
}

/** As git blame prints a file: commit, author and age on the left, the answer on the right. */
export function annotated(a: Annotated, body: Json | undefined, t: Test, c: Paint): string[] {
  const all = [a.status, ...a.fields], by = new Map(a.fields.map((f) => [nameOf(f.at), f]));
  // The newest change is what people came for.
  const newest = all.filter((f) => f.before !== undefined && f.commit).sort((x, y) => Date.parse(y.commit!.at) - Date.parse(x.commit!.at))[0]?.commit?.sha;
  const cell = (f: Field): [string, string, string] => (f.commit ? [`${f.earlier ? "<" : " "}${f.commit.sha.slice(0, 7)}`, f.commit.author.slice(0, 18), ago(f.commit.at)] : [" -------", "you", "not committed"]);
  const cells = all.map(cell), wide = [0, 1, 2].map((i) => Math.max(...cells.map((x) => x[i].length)));
  const gutter = (f?: Field): string => {
    if (!f) return " ".repeat(wide[0] + wide[1] + wide[2] + 4);
    const [sha, who, when] = cell(f).map((x, i) => x.padEnd(wide[i])), hot = !f.commit || f.commit.sha === newest;
    return `${hot ? c.coral(sha) : c.teal(sha)}  ${hot ? c.bold(who) : c.dim(who)}  ${hot ? c.bold(when) : c.dim(when)}`;
  };
  const note = (f?: Field): string => (!f ? "" : f.before !== undefined ? `   ${c.coral(`was ${show(f.before)}`)}` : f.made ? `   ${c.dim("new every time")}` : "");
  const out = [`${gutter(a.status)}   ${c.bold(`${t.r.request}  ${a.status.value}`)}${note(a.status)}`];
  const walk = (v: Json | undefined, at: Step[], key: string, comma: string): void => {
    const pad = "  ".repeat(at.length), f = by.get(nameOf(at));
    const kids: [Step, Json][] | null = Array.isArray(v) ? v.map((x, i) => [i, x]) : v && typeof v === "object" ? Object.entries(v) : null;
    if (!kids?.length) { const s = v === undefined ? "" : JSON.stringify(v); const text = `${key}${s.length > 90 ? s.slice(0, 89) + "…" : s}${comma}`; out.push(`${gutter(f)}   ${pad}${f && (f.commit?.sha === newest || !f.commit) ? c.bold(text) : text}${note(f)}`); return; }
    const list = Array.isArray(v), shownKids = list ? kids.slice(0, MOST) : kids;
    out.push(`${gutter()}   ${pad}${c.dim(`${key}${list ? "[" : "{"}`)}`);
    shownKids.forEach(([k, x], i) => walk(x, [...at, k], list ? "" : `${JSON.stringify(k)}: `, i < kids.length - 1 ? "," : ""));
    if (kids.length > shownKids.length) out.push(`${gutter()}   ${pad}  ${c.dim(`… ${kids.length - shownKids.length} more`)}`);
    out.push(`${gutter()}   ${pad}${c.dim(`${list ? "]" : "}"}${comma}`)}`);
  };
  walk(body, [], "", "");
  const commits = [...new Map(all.flatMap((f) => (f.commit ? [[f.commit.sha, f.commit] as const] : []))).values()].sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
  out.push("", ...commits.map((m) => ` ${m.sha === newest ? c.coral(m.sha.slice(0, 7)) : c.teal(m.sha.slice(0, 7))}  ${m.subject}`), "");
  const last = a.fields.find((f) => f.before !== undefined && f.commit?.sha === newest);
  if (last) out.push(`${c.dim("Which line did that, and why it was the other way:")} ctrlwhy why "${t.r.request}" ${nameOf(last.at)}`);
  if (all.some((f) => f.earlier)) out.push(c.dim(`< it was like that before this commit too.${!a.oldest ? "" : a.oldest.starts ? " Older ones ask the database something that was not recorded." : " Older ones don't start with the packages installed now."}`));
  out.push(c.dim(`${plural(a.searched, "commit")} searched in ${plural(a.ran, "run")}, ${(a.ms / 1000).toFixed(1)} s. Your folder was not touched.`));
  return out;
}
