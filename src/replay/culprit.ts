// An answer changed. Which commit did it, and which line of that commit? Found by running the app at those commits and
// by putting lines back one at a time, never by guessing from a diff.
import * as fs from "node:fs";
import * as path from "node:path";
import { git, isAncestor, mergeBase, readCommits, type CommitMeta } from "../core/git";
import type { App } from "./format";
import type { Result } from "./hook";
import type { Played } from "./run";
import { faceless } from "./same";
import { FOLDER, type Test } from "./store";
import { fingerprint, verdict } from "./test";
import { cut, likely, shown, undo, type Edit } from "./words";
import { Workshop } from "./workshop";

export interface Hunk { file: string; at: number; wasAt: number; was: string[]; now: string[]; whole?: "added" | "deleted"; words?: [string, string] }

export interface Cause {
  commit?: CommitMeta;            // none: the change is not committed yet
  tests: number[];
  results: Map<number, Result>;   // what those requests did right after this change
  earlier?: Map<number, Result>;  // and right before it
  hunks: Hunk[];                  // the smallest part that makes the difference
  proven: boolean;                // with only these lines put back, the old answer returned
  parent: string;                 // the commit before it, where the old lines can still be read
  between?: CommitMeta[];         // these don't start with today's packages, so it could be any of them
}

export interface Outside { tests: number[]; why: string; hints: string[] }
export interface Found { causes: Cause[]; outside: Outside[]; commits: number; ran: number; ms: number; since?: string }

export interface FindOptions {
  root: string; cwd: string; dir: string; app: App; tests: Test[];
  now: Played;                    // what the working folder does
  failing: number[];
  strict?: boolean;               // a question asked in another way counts as a change
  budget?: number;                // stop starting new runs after this many ms
  onStep?: (text: string) => void;
}

const began = Date.now();
/** Two texts from just before where they part: what a build of the same commit made different. */
const apart = (was: unknown, now: unknown): string => { const a = String(was), b = String(now); let i = 0; while (i < a.length && a[i] === b[i]) i++; i = Math.max(0, i - 60); return `${a.slice(i, i + 120)} -> ${b.slice(i, i + 120)}`; };
const debug = (s: string): void => { if (process.env.CTRLWHY_DEBUG) console.error(`${((Date.now() - began) / 1000).toFixed(1)} ${s.slice(0, 400)}`); };
export const DIRTY = "working folder";
export const GONE = "?";                 // could not be run at this commit

/** Files that can't change what a server answers. Checked first is what is left; these are only tried when that fails. */
const ASIDE = /(?:^|\/)(?:tests?|__tests__|__mocks__|spec|e2e|cypress|docs?|\.github|\.vscode|\.husky|\.ctrlwhy|\.changeset)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$|(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTRIBUTING|SECURITY)[^/]*$|\.(?:md|png|jpe?g|gif|svg|ico|webp|woff2?)$/i;
const LOCK = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/;

export type Mark = (p: Played, t: Test) => string;

/** What a request did, in a form two runs can be compared by. "ok" is what was recorded. `strict`: asking for it in another way isn't. */
const marker = (strict?: boolean): Mark => (p, t) => {
  const res = p.results.get(t.n);
  if (!res) return p.ok ? "ok" : GONE;
  const v = verdict(res, t);
  if (v === "same" || (v === "reads" && !strict) || v === "skipped") return "ok";
  return fingerprint(res) + JSON.stringify(res.differs.map((d) => faceless(d.now)));
};

/** Puts what is in your folder right now into the copy. */
async function asItIs(w: Workshop, head: string, dirty: string[]): Promise<void> {
  await w.at(head);
  for (const f of dirty) w.write(f, fs.existsSync(path.join(w.root, f)) ? fs.readFileSync(path.join(w.root, f)) : null);
}

/** A copy of your folder as it is now, for an app that can't run there twice. */
export async function besides(root: string, cwd: string, dir: string, app: App): Promise<Workshop> {
  const head = (await git(["rev-parse", "HEAD"], root)).trim(), w = await Workshop.open(root, cwd, dir, app, head);
  await asItIs(w, head, await changedFiles(root));
  return w;
}

/** One private copy of the project and everything learned by running it. */
export class Case {
  readonly byN: Map<number, Test>;
  readonly cache = new Map<string, Played>();
  private readonly began = Date.now();
  only?: number[];
  readonly mark: Mark;
  private constructor(readonly o: FindOptions, readonly head: string, readonly dirty: string[], readonly w: Workshop, readonly last: number, readonly history: string[]) {
    this.byN = new Map(o.tests.map((t) => [t.n, t]));
    this.mark = marker(o.strict);
  }

  static async open(o: FindOptions): Promise<Case> {
    const head = (await git(["rev-parse", "HEAD"], o.root)).trim();
    const [dirty, history] = await Promise.all([changedFiles(o.root), line(o.root, head)]);
    return new Case(o, head, dirty, await Workshop.open(o.root, o.cwd, o.dir, o.app, head), Math.max(...o.failing), history);
  }

  late(): boolean { return Date.now() - this.began > (this.o.budget ?? 180_000); }
  ms(): number { return Date.now() - this.began; }

  private async place(at: string): Promise<void> {
    if (at === DIRTY) await asItIs(this.w, this.head, this.dirty); else await this.w.at(at);
  }

  async run(at: string): Promise<Played> {
    const known = this.cache.get(at);
    if (known) return known;
    debug(`run ${at.slice(0, 7)}`);
    this.o.onStep?.(at === DIRTY ? "running your changes" : `running ${at.slice(0, 7)}`);
    await this.place(at);
    const p = await this.w.run(this.only, this.last);
    this.cache.set(at, p);
    if (process.env.CTRLWHY_DEBUG) for (const r of p.results.values()) for (const d of r.differs) debug(`  ${r.n} ${d.at}: ${apart(d.was, d.now)}`);
    return p;
  }

  async see(at: string, n: number, by: Mark = this.mark): Promise<string> { return by(at === DIRTY ? this.o.now : await this.run(at), this.byN.get(n)!); }

  /** Requests can depend on the ones before them, so all of those are sent too, unless it makes no difference. */
  async narrow(): Promise<void> {
    if (this.last <= 15 || this.o.failing.length > 5) return;
    this.only = this.o.failing;
    const p = await this.run(this.head);
    if (!this.dirty.length && this.o.failing.every((n) => this.mark(p, this.byN.get(n)!) === this.mark(this.o.now, this.byN.get(n)!))) return;
    this.only = undefined;
    this.cache.clear();
  }

  /** What exactly in this state makes the difference? Puts pieces of it back until the old answer returns. */
  async prove(n: number, states: string[], index: number, was: string, unsure: string[], by: Mark = this.mark): Promise<{ cause: Cause; healed?: Played; noise?: boolean }> {
    const { root } = this.o;
    const sha = states[index], parent = states[index - 1], to = sha === DIRTY ? null : sha;
    await this.see(sha, n, by);
    const cause: Cause = {
      commit: to ? (await readCommits(root, [to]))[0] : undefined, tests: [n], results: (to ? this.cache.get(to)! : this.o.now).results, earlier: this.cache.get(parent)?.results, hunks: [], proven: false, parent,
      between: unsure.length ? await readCommits(root, unsure.filter((s) => s !== DIRTY)) : undefined,
    };
    if (cause.between) return { cause };
    const all = await hunksOf(root, parent, to, this.dirty);
    const tried = new Map<string, Played | null>();
    const key = (list: Hunk[]): string => list.map((h) => (all.includes(h) ? all.indexOf(h) : `${h.file}:${h.at}\n${h.was.join("\n")}`)).join(",");
    const fixes = async (list: Hunk[]): Promise<boolean> => {
      const k = key(list);
      if (!tried.has(k)) {
        if (this.late()) tried.set(k, null);
        else {
          debug(`back ${key(list)}`);
          this.o.onStep?.(`putting ${list.length === 1 ? "one change" : `${list.length} changes`} back`);
          await this.place(sha);
          await putBack(root, this.w, parent, to, list);
          tried.set(k, await this.w.run(this.only, this.last));
        }
      }
      const p = tried.get(k);
      return Boolean(p) && by(p!, this.byN.get(n)!) === was;
    };
    // An answer that wavers by itself can look like the work of any change. So the last word is said twice, with it and without it.
    const holds = async (list: Hunk[]): Promise<boolean> => {
      if (this.late()) return true;
      this.o.onStep?.("checking it once more");
      const t = this.byN.get(n)!;
      await this.place(sha);
      if (by(await this.w.run(this.only, this.last), t) === was) return false;
      await putBack(root, this.w, parent, to, list);
      return by(await this.w.run(this.only, this.last), t) === was;
    };
    const main = all.filter((h) => !ASIDE.test(h.file) && !LOCK.test(h.file));
    const start = main.length && await fixes(main) ? main : all.length && main.length !== all.length && await fixes(all) ? all : null;
    if (!start) { cause.hunks = tidy(main.slice(0, 3)); return { cause }; }
    // The app itself may have said where it went wrong.
    const point = cause.results.get(n)?.trouble;
    const file = point?.file && path.posix.join(this.w.sub.replace(/\\/g, "/"), point.file);
    const spot = file ? main.find((h) => h.file === file && !h.whole && point!.line! >= h.at && point!.line! < h.at + Math.max(1, h.now.length)) : undefined;
    const near = start.filter((h) => h.file === file);
    const least = await smallest(spot && near.length < start.length && await fixes(near) ? near : start, fixes);
    if (spot && !least.includes(spot) && await fixes([...least, spot])) least.push(spot);
    cause.proven = true;
    // A block that was rewritten: which words of it?
    const c = least.length === 1 && !least[0].whole && !spot ? cut(least[0]) : null;
    if (c) {
      const h = least[0], began = Date.now(), runs = this.w.runs;
      const slow = (): boolean => this.late() || Date.now() - began > (this.o.app.build ? 6_000 : 12_000) || this.w.runs - runs > 14;
      const back = async (e: Edit[]): Promise<boolean> => !slow() && await fixes([undo(h, c, e)]);
      let few: Edit[] | undefined;
      for (const e of likely(c).slice(0, 6)) if (await back([e])) { few = [e]; break; }
      few ||= c.edits.length > 2 && c.edits.length <= 12 ? await smallest(c.edits, back) : c.edits;
      if (few.length < c.edits.length) { cause.hunks = [shown(h, c, few)]; return { cause, healed: tried.get(key([undo(h, c, few)])) || undefined, noise: !await holds([undo(h, c, few)]) }; }
    }
    cause.hunks = tidy(least);
    return { cause, healed: tried.get(key(least)) || undefined, noise: !await holds(least) };
  }

  aside = (states: string[]) => (): Promise<Set<string>> => ignorable(this.o.root, states);
}

export async function findCauses(o: FindOptions): Promise<Found> {
  const c = await Case.open(o);
  const found: Found = { causes: [], outside: [], commits: 0, ran: 0, ms: 0 };
  try {
    await c.narrow();
    const at = new Map(c.history.map((s, i) => [s, i]));         // 0 is HEAD
    const made = Boolean(o.app.build) || c.w.inside;            // from files that a build tool made
    const has = (n: number): boolean => found.causes.some((x) => x.tests.includes(n));
    for (const n of o.failing) {
      if (has(n) || found.outside.some((x) => x.tests.includes(n))) continue;
      const t = c.byN.get(n)!;
      if (c.late()) { add(found.outside, n, { why: "Not searched, it took too long already.", hints: [`Look only for this one: ctrlwhy test ${n}`] }); continue; }
      const starts = await goodPlaces(o, t, c.head, at);
      let good: string | undefined;
      for (const g of starts) if (await c.see(g, n) === "ok") { good = g; break; }
      // A build can put the name of its folder into the answer, as Next.js does with the numbers of its modules. So the commit
      // of the recording doesn't answer as recorded in this copy, but it does say what the old answer looks like here.
      let end = c.mark(o.now, t), sure = false;
      const first = starts[0] ? c.cache.get(starts[0]) : undefined, here = first ? c.mark(first, t) : GONE;
      if (!good && made && first?.results.get(n)?.answer && here !== end) {
        const last = c.mark(await c.run(c.dirty.length ? DIRTY : c.head), t);
        if (last !== here && last !== GONE) { good = starts[0]; end = last; sure = true; }
      }
      const before = (m: number): string => { const p = made && good ? c.cache.get(good) : undefined; return p ? c.mark(p, c.byN.get(m)!) : "ok"; };
      if (!good) { add(found.outside, n, await outside(o, starts[0], first, t, here === end || !made)); continue; }
      found.since ||= good;
      // Every state from the last good one until now, oldest first.
      const states = c.history.slice(0, at.get(good)! + 1).reverse();
      if (c.dirty.length) states.push(DIRTY);
      found.commits = Math.max(found.commits, states.length - 1);
      let clean = false;
      let lo = 0, was = before(n);
      for (let round = 0; round < 3; round++) {
        const hit = await firstOther(states, lo, was, (s) => c.see(s, n), c.aside(states), () => c.late());
        if (!hit) break;
        // Until here the newest commit was taken to be what is in your folder. Now it has to show it.
        if (states[hit.index] === c.head && await c.see(c.head, n) === before(n)) { clean = true; break; }
        const { cause, healed, noise } = await c.prove(n, states, hit.index, was, hit.unsure);
        if (noise) { if (!round) add(found.outside, n, { why: "The same code answers it differently from one run to the next, so no commit is blamed.", hints: ["Record it again: what is different on every run is learned then."] }); break; }
        // A second change to the same answer is only named when putting it back shows it. Anything less may be noise.
        if (round && !cause.proven) break;
        // The same lines often break several requests. Those need no search of their own.
        const then = states[hit.index] === DIRTY ? o.now : c.cache.get(states[hit.index])!, earlier = healed || c.cache.get(cause.parent);
        for (const m of o.failing) {
          const x = c.byN.get(m)!, was = before(m);
          if (m !== n && !has(m) && earlier && c.mark(earlier, x) === was && c.mark(then, x) !== was && (c.mark(then, x) === c.mark(o.now, x) || (made && fingerprint(then.results.get(m)) === fingerprint(o.now.results.get(m))))) cause.tests.push(m);
        }
        found.causes.push(cause);
        const after = await c.see(states[hit.index], n);
        // A build can depend on the folder it is made in. Before looking for a second change, see the newest state in this copy.
        if (after !== end && !sure) { sure = true; end = c.mark(await c.run(c.dirty.length ? DIRTY : c.head), t); }
        if (after === end || c.late()) break;
        lo = hit.index; was = after;                             // changed again later: look for that one too
      }
      if (clean) add(found.outside, n, { why: "A clean copy of this commit still gives the recorded answer.", hints: ["Something git doesn't track is different in your folder, such as .env, a build folder or node_modules."] });
      else if (!has(n) && !found.outside.some((x) => x.tests.includes(n))) add(found.outside, n, { why: "It could not be traced to one commit.", hints: [] });
    }
  } finally {
    found.ran = c.w.runs;
    await c.w.close();
    found.ms = c.ms();
  }
  return found;
}

export interface Blamed { n: number; cause?: Cause; first?: CommitMeta; stopped?: { commit: CommitMeta; why: string }; value: unknown; before?: unknown; searched: number; ran: number; ms: number }

/**
 * Since which commit does this request answer the way it does now? Goes back in growing steps until the answer is
 * another one, then halves the distance. `field` narrows it down to one part of the answer, such as "total".
 */
export async function blameAnswer(o: FindOptions, n: number, field?: string): Promise<Blamed> {
  const c = await Case.open({ ...o, failing: [n] });
  const under = (at: string): boolean => !field || at === field || at === `body.${field}` || at.startsWith(`body.${field}.`) || at.startsWith(`body.${field}[`) || at.startsWith(`${field}.`) || (at === "body" || at === "status");
  const say: Mark = (p, t) => {
    const r = p.results.get(t.n);
    if (!r) return GONE;
    return r.answer ? JSON.stringify(r.differs.filter((d) => under(d.at)).map((d) => [d.at, faceless(d.now)])) : `error ${r.error}`;
  };
  const value = (p: Played): unknown => { const a = p.results.get(n)?.answer; return a && (field ? pick(a.body, field) ?? pick(a, field) : a.status >= 400 ? a.status : a.body); };
  try {
    const now = await c.see(c.head, n, say);
    const out: Blamed = { n, value: value(c.cache.get(c.head)!), searched: 0, ran: 0, ms: 0 };
    if (now === GONE) throw new Error(`The app doesn't start in a clean copy of ${c.head.slice(0, 7)}. ${c.cache.get(c.head)!.why || ""}`);
    const same: Mark = (p, t) => { const m = say(p, t); return m === GONE ? GONE : m === now ? "now" : "before"; };
    const { near, far, gone } = await reach(c, n, same);
    if (far < 0) {
      if (gone >= 0) out.stopped = { commit: (await readCommits(o.root, [c.history[gone]]))[0], why: c.cache.get(c.history[gone])!.why || "It doesn't start." };
      out.first = (await readCommits(o.root, [c.history[near]]))[0];
      out.searched = near + 1;
    } else {
      const states = c.history.slice(0, far + 1).reverse();
      const hit = await firstOther(states, 0, "before", (s) => c.see(s, n, same), c.aside(states), () => c.late());
      if (hit) {
        const was = await c.see(states[hit.index - 1], n, say);
        out.cause = (await c.prove(n, states, hit.index, was, hit.unsure, say)).cause;
        out.before = value(c.cache.get(states[hit.index - 1])!);
      }
      out.searched = far;
    }
    out.ran = c.w.runs;
    out.ms = c.ms();
    return out;
  } finally { await c.w.close(); }
}

/**
 * How far back it has been like this, in steps that get longer. `near` is the oldest commit that was seen with today's answer,
 * `far` one that had another answer (or -1), `gone` one that can't tell, because it doesn't start with today's packages (or -1).
 */
export async function reach(c: Case, n: number, same: Mark): Promise<{ near: number; far: number; gone: number }> {
  let near = 0, far = -1, gone = -1;
  for (let step = 1; ; step *= 2) {
    const i = Math.min(near + step, c.history.length - 1);
    if (i === near || c.late()) break;
    const m = await c.see(c.history[i], n, same);
    if (m === "now") { near = i; continue; }
    if (m === "before") { far = i; break; }
    // Too old to run with today's packages: find the oldest that still does.
    let b = i;
    while (b - near > 1 && !c.late()) {
      const k = (near + b) >> 1, x = await c.see(c.history[k], n, same);
      if (x === "now") near = k; else if (x === "before") { far = k; break; } else b = k;
    }
    gone = b;
    break;
  }
  return { near, far, gone };
}

/** "items[0].price" of an answer. */
export function pick(v: unknown, at: string): unknown {
  for (const [, k, i] of at.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Record<string, unknown>)[k ?? i];
  }
  return v;
}

function add(list: Outside[], n: number, x: { why: string; hints: string[] }): void {
  const same = list.find((y) => y.why === x.why && y.hints.join() === x.hints.join());
  if (same) same.tests.push(n); else list.push({ tests: [n], ...x });
}

/** Commits from HEAD back, along the branch itself: a merged pull request counts as one step. */
async function line(root: string, head: string): Promise<string[]> {
  return (await git(["rev-list", "--first-parent", "--max-count=20000", head], root)).trim().split("\n").filter(Boolean);
}

export async function changedFiles(root: string): Promise<string[]> {
  const list = (await git(["diff", "--name-only", "-z", "--no-renames", "HEAD"], root)).split("\0");
  const fresh = (await git(["ls-files", "-z", "--others", "--exclude-standard"], root)).split("\0");
  return [...list, ...fresh].filter((f) => f && !f.split("/").includes(FOLDER));
}

/** Commits at which this request should still give the recorded answer, the best guess first. */
async function goodPlaces(o: FindOptions, t: Test, head: string, at: Map<string, number>): Promise<string[]> {
  const file = path.relative(o.root, path.join(o.dir, "requests", t.file)).replace(/\\/g, "/");
  const kept = await git(["status", "--porcelain", "--", file], o.root).then((s) => !s.trim(), () => false);
  const touched = kept ? (await git(["log", "-1", "--first-parent", "-m", "--format=%H", head, "--", file], o.root).catch(() => "")).trim() : "";
  const from = t.r.accepted?.[t.r.accepted.length - 1]?.commit || o.app.commit;
  const base = from ? (await isAncestor(o.root, from, head) ? from : await mergeBase(o.root, from, head)) : null;
  // The branch it was recorded on may have been merged: then the merge is the first place on this line that has it.
  // Asked in two steps: git 2.43 finds nothing when --first-parent and --ancestry-path come together.
  const after = base && !at.has(base) ? (await git(["rev-list", "--ancestry-path", `${base}..${head}`], o.root).catch(() => "")).split("\n").filter((s) => at.has(s)) : [];
  const merged = after.reduce<string | undefined>((a, s) => (a === undefined || at.get(s)! > at.get(a)! ? s : a), undefined);
  const list = [touched, base && at.has(base) ? base : merged].filter((s): s is string => Boolean(s) && at.has(s!));
  return [...new Set(list)].sort((a, b) => at.get(a)! - at.get(b)!);
}

/** Commits on this line that only touch files a server doesn't read. */
async function ignorable(root: string, states: string[]): Promise<Set<string>> {
  const shas = states.filter((s) => s !== DIRTY);
  if (shas.length < 3) return new Set();
  const out = await git(["log", "--first-parent", "-m", "--format=%x01%H", "--name-only", `${shas[0]}..${shas[shas.length - 1]}`], root);
  const set = new Set<string>();
  for (const part of out.split("\x01").slice(1)) {
    const [sha, ...files] = part.split("\n").filter(Boolean);
    if (files.every((f) => ASIDE.test(f))) set.add(sha);
  }
  return set;
}

/**
 * The first state after `lo` that isn't `was` any more. Halves the distance each time. A commit that can't be started
 * is stepped over; if that leaves several, all of them are named.
 */
export async function firstOther(states: string[], lo: number, was: string, see: (s: string) => Promise<string>, aside: () => Promise<Set<string>>, late: () => boolean): Promise<{ index: number; unsure: string[] } | null> {
  let hi = states.length - 1;
  if (hi <= lo) return null;
  const skip = states.length > 4 ? await aside() : new Set<string>();
  const dead = new Set<number>();
  // What you are changing right now is the likeliest place, so that is asked first.
  if (states[hi] === DIRTY && hi - 1 > lo) { const m = await see(states[hi - 1]); if (m === was) return { index: hi, unsure: [] }; if (m !== GONE) hi--; else dead.add(hi - 1); }
  for (const useSkip of [true, false]) {
    for (;;) {
      if (late()) break;
      const open: number[] = [];
      for (let i = lo + 1; i < hi; i++) if (!dead.has(i) && !(useSkip && skip.has(states[i]))) open.push(i);
      if (!open.length) break;
      const i = open[Math.floor((open.length - 1) / 2)];
      const m = await see(states[i]);
      if (m === GONE) dead.add(i); else if (m === was) lo = i; else hi = i;
    }
    // Is the commit right before it still fine? Only then is this the one.
    if (hi - 1 === lo) break;
  }
  const unsure: string[] = [];
  for (let i = lo + 1; i <= hi; i++) if (i < hi || hi - lo > 1) unsure.push(states[i]);
  return { index: hi, unsure };
}

// ---------------------------------------------------------------- which part of the change

const text = async (root: string, ref: string | null, file: string): Promise<string | null> => {
  if (ref === null) { try { return fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n"); } catch { return null; } }
  return git(["show", `${ref}:${file}`], root).then((s) => s, () => null);
};

/** Everything that changed between two states, in the smallest pieces that can be put back alone. */
export async function hunksOf(root: string, from: string, to: string | null, dirty: string[] = []): Promise<Hunk[]> {
  const diff = await git(["diff", "--unified=0", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-cr-at-eol", from, ...(to ? [to] : []), "--", ".", `:(exclude,glob)**/${FOLDER}/**`], root);
  const out: Hunk[] = [];
  let file = "", whole: Hunk["whole"], cur: Hunk | null = null;
  const lines = diff.split("\n");
  const names = (l: string): string => l.replace(/^(?:---|\+\+\+) (?:[ab]\/)?/, "").replace(/\t$/, "").replace(/\r$/, "");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("diff --git ")) { cur = null; whole = undefined; file = l.match(/ b\/(.*)$/)?.[1] || ""; continue; }
    if (!cur && l.startsWith("new file")) { whole = "added"; continue; }
    if (!cur && l.startsWith("deleted file")) { whole = "deleted"; continue; }
    if (!cur && l.startsWith("--- ")) { if (l !== "--- /dev/null") file = names(l); continue; }
    if (!cur && l.startsWith("+++ ")) { if (l !== "+++ /dev/null") file = names(l); continue; }
    const m = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (m) {
      cur = { file, wasAt: Number(m[1]), at: Number(m[3]), was: [], now: [], whole };
      out.push(cur);
      continue;
    }
    if (cur && l.startsWith("-")) cur.was.push(l.slice(1).replace(/\r$/, ""));
    else if (cur && l.startsWith("+")) cur.now.push(l.slice(1).replace(/\r$/, ""));
  }
  if (to === null) for (const f of dirty) if (!out.some((h) => h.file === f)) {
    const t = await text(root, null, f);
    if (t !== null && await text(root, from, f) === null) out.push({ file: f, at: 1, wasAt: 0, was: [], now: t.replace(/\n$/, "").split("\n"), whole: "added" });
  }
  // Lines replaced one for one can be put back one by one.
  return out.flatMap((h) => (h.whole || h.was.length !== h.now.length || h.was.length < 2 || h.was.length > 60 ? [h]
    : h.was.map((x, i): Hunk => ({ file: h.file, at: h.at + i, wasAt: h.wasAt + i, was: [x], now: [h.now[i]] })).filter((x) => x.was[0] !== x.now[0])));
}

/** Writes the files with only these pieces as they were before. */
async function putBack(root: string, w: Workshop, from: string, to: string | null, undo: Hunk[]): Promise<void> {
  for (const file of new Set(undo.map((h) => h.file))) {
    const list = undo.filter((h) => h.file === file).sort((a, b) => b.at - a.at || b.wasAt - a.wasAt);
    if (list[0].whole === "added") { w.write(file, null); continue; }
    if (list[0].whole === "deleted") { w.write(file, Buffer.from((await text(root, from, file)) ?? "", "utf8")); continue; }
    const lines = ((await text(root, to, file)) ?? "").split("\n");
    const cr = lines.length > 1 && lines[0].endsWith("\r");
    for (const h of list) lines.splice(h.now.length ? h.at - 1 : h.at, h.now.length, ...h.was.map((x) => (cr ? x + "\r" : x)));
    w.write(file, Buffer.from(lines.join("\n"), "utf8"));
  }
}

/** Delta debugging: the smallest set of pieces that still does it when put back. */
export async function smallest<T>(all: T[], fixes: (x: T[]) => Promise<boolean>): Promise<T[]> {
  let set = all, n = 2;
  while (set.length > 1) {
    const size = Math.ceil(set.length / n);
    const parts: T[][] = [];
    for (let i = 0; i < set.length; i += size) parts.push(set.slice(i, i + size));
    let next: T[] | null = null;
    for (const p of parts) if (await fixes(p)) { next = p; break; }
    if (next) { set = next; n = 2; continue; }
    if (parts.length > 2) for (const p of parts) { const rest = set.filter((x) => !p.includes(x)); if (await fixes(rest)) { next = rest; break; } }
    if (next) { set = next; n = Math.max(n - 1, 2); continue; }
    if (n >= set.length) break;
    n = Math.min(n * 2, set.length);
  }
  return set;
}

/** Neighbouring lines read better together. */
function tidy(list: Hunk[]): Hunk[] {
  const out: Hunk[] = [];
  for (const h of [...list].sort((a, b) => a.file.localeCompare(b.file) || a.at - b.at)) {
    const p = out[out.length - 1];
    if (p && p.file === h.file && !p.whole && !h.whole && p.at + p.now.length === h.at && p.wasAt + p.was.length === h.wasAt) { p.was = [...p.was, ...h.was]; p.now = [...p.now, ...h.now]; } else out.push({ ...h });
  }
  return out;
}

// ---------------------------------------------------------------- not in the code

/** The code from the time of the recording gives the new answer as well, so it isn't the code. What else moved? */
async function outside(o: FindOptions, from: string | undefined, p: Played | undefined, t: Test, same: boolean): Promise<{ why: string; hints: string[] }> {
  if (!from && t.r.accepted?.length && !t.r.accepted[t.r.accepted.length - 1].commit) return { why: "Its last answer was accepted before the code was committed, so there is no commit to compare with.", hints: ["Commit your work together with the .ctrlwhy folder."] };
  if (!from) return {
    why: o.app.commit ? `The recording was made at ${o.app.commit.slice(0, 7)}, which is not in the history of this branch.` : "The recording doesn't say which commit it was made at.",
    hints: [process.env.GITHUB_ACTIONS ? "Fetch the whole history: actions/checkout with fetch-depth: 0." : "If this is a shallow clone, run: git fetch --unshallow"],
  };
  if (p && !p.results.size) return { why: `The code from the time of the recording (${from.slice(0, 7)}) doesn't start here: ${p.why}`, hints: p.output.trim().split("\n").map((l) => l.trim().slice(0, 200)).filter((l) => /error|cannot|could not|not found/i.test(l) && !/^(?:>|at )/.test(l)).slice(0, 3) };
  const hints: string[] = [];
  const locks = (await git(["diff", "--name-only", from, "--"], o.root).catch(() => "")).split("\n").filter((f) => LOCK.test(f));
  if (locks.length) { const moved = await movedPackages(o.root, from, locks); hints.push(moved.length ? `Packages changed since: ${moved.slice(0, 8).join(", ")}${moved.length > 8 ? ` and ${moved.length - 8} more` : ""}` : `${locks[0]} changed since then.`); }
  if (o.app.node !== process.version) hints.push(`Recorded with Node ${o.app.node.slice(1)}, now running ${process.version.slice(1)}.`);
  if (o.app.changed) hints.push("It was recorded with changes that were not committed.");
  if (!hints.length) hints.push("Something git doesn't track may be different, such as .env, a local file the app reads, or node_modules.");
  return { why: `The code from the time of the recording (${from.slice(0, 7)}) ${same ? "gives the new answer too" : "doesn't give the recorded answer either"}, so it isn't the code.`, hints };
}

async function movedPackages(root: string, from: string, locks: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of locks.filter((x) => x.endsWith(".json"))) {
    type Lock = { packages?: Record<string, { version?: string; link?: boolean }> };
    const read = async (ref: string | null): Promise<Lock["packages"]> => { try { return (JSON.parse(await text(root, ref, f) || "{}") as Lock).packages || {}; } catch { return {}; } };
    const a = (await read(from))!, b = (await read(null))!;
    for (const k of Object.keys(b)) if (/^node_modules\/(?:@[^/]+\/)?[^/]+$/.test(k) && a[k]?.version && b[k].version && a[k].version !== b[k].version) out.push(`${k.slice(13)} ${a[k].version} → ${b[k].version}`);
  }
  return out;
}

