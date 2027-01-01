// `ctrlwhy record node server.js`: start the app, watch it being used, keep every request with all it was told.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git, repoRoot } from "../core/git";
import { toPosix } from "../core/util";
import { buildFor } from "./direct";
import type { App, Call, Json, Recording } from "./format";
import { setsUp, writes } from "./find";
import type { Result } from "./hook";
import { allVaries, durations, faceless, madeUp, tellsNothing, valueAt } from "./same";
import { DEV } from "./next";
import { patient, play, start, Tail, type Note } from "./run";
import { envFiles, FILE, fromShell, settingsOf, standIns } from "./settings";
import { pair, verdict } from "./test";
import { build } from "./workshop";
import { FOLDER, loadApp, loadTests, save, saveApp, saveTest, type Test } from "./store";

export interface RecordOptions {
  cwd: string;
  command: string[];
  from?: string;                 // where the command was typed, if the app is somewhere else: npm start -w api
  build?: string;
  with?: string;                 // a command that sends the requests; recording stops when it ends
  patience?: number;             // how long the app may take to open a port, in ms
  add?: boolean;                 // keep what is there and add to it
  assets?: boolean;              // also keep style sheets, scripts and pictures
  onListening?: (port: number) => void;
  onRequest?: (r: Recording) => void;
  onChecking?: (n: number) => void;
  onAway?: (what: string) => void;  // now without the .env, or without what the shell has set
}

export interface Recorded { dir: string; app: App; tests: Test[]; results: Map<number, Result>; assets: number; same: number; cut: string[]; cannot: string[]; steady?: Steady[]; needs?: Need[]; without?: string; stale?: string[]; failed?: { why: string; output: string } }
/** Not as recorded, but the same in every replay. */
export interface Steady { test: Test; at: string; was: Json | undefined; now: Json | undefined }
/** A setting of which the real value is needed, and the requests that need it. None: the app doesn't start without it. `file`: it names one that git doesn't have. */
export interface Need { name: string; tests: Test[]; file?: string }

const ASSET = /\.(?:css|js|mjs|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|mp4|webm|wasm)$/i;

export async function record(o: RecordOptions): Promise<Recorded> {
  const root = await repoRoot(o.cwd).catch(() => null);
  const dir = path.join(o.cwd, FOLDER);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctrlwhy-"));
  const out = path.join(tmp, "notes");
  fs.writeFileSync(out, "");

  let calls = new Map<number, Call[]>();
  let boot: Call[] = [];
  let list: Array<{ n: number; r: Recording }> = [];
  let services: App["services"] = {};
  let ports: number[] = [];
  const cannot = new Set<string>(), cut: string[] = [];
  let assets = 0, mode: string | undefined, busy: number | undefined;
  const names = new Set<string>();
  // A connection that also asks things while no request is open, and never anything for sure on behalf of one, belongs to a
  // job in the background. What it asked during a request has nothing to do with it.
  const lines = new Map<number, { ours?: boolean; alone?: boolean }>(), lost = new Map<Call, number>();
  const or = new Map<Call, number>();
  const place = (n: Extract<Note, { t: "call" }>): void => {
    if (n.or) or.set(n.call, n.or);
    if (!n.line) return;
    const l = lines.get(n.line) || {};
    if (!n.lost) l.ours = true; else if (n.n) lost.set(n.call, n.line); else if (!setsUp(n.call)) l.alone = true;
    lines.set(n.line, l);
  };
  const each = (n: Note): void => {
    if (n.t === "listening") { if (!ports.includes(n.port)) ports.push(n.port); o.onListening?.(n.port); }
    else if (n.t === "busy") busy = n.port;
    else if (n.t === "refused") services[n.host] ||= { is: "nobody", hello: n.code };
    else if (n.t === "service") { if (!services[n.host] || services[n.host].is === "nobody") services[n.host] = { is: n.is }; }
    else if (n.t === "hello") services[n.host] = { is: n.is, hello: n.info };
    else if (n.t === "cannot") cannot.add(n.what);
    else if (n.t === "env") { n.names.forEach((k) => names.add(k)); mode ||= n.mode; }
    else if (n.t === "cut") cut.push(n.request);
    else if (n.t === "call") { place(n); if (n.n) calls.set(n.n, [...(calls.get(n.n) || []), n.call]); else boot.push(n.call); }
    else if (n.t === "exchange") {
      if (!o.assets && (ASSET.test(n.request.split(" ")[1].split("?")[0]) || DEV.test(n.request.split(" ")[1]))) { assets++; return; }
      const r: Recording = { request: n.request, headers: n.headers, body: n.body, calls: [], response: n.response, at: n.at, took: n.took, port: n.port, http: n.http };
      list.push({ n: n.n, r });
      r.calls = calls.get(n.n) || [];
      calls.set(n.n, r.calls);
      o.onRequest?.(r);
    }
  };
  const tail = new Tail(out, (n) => {
    // Calls that finish after the answer still belong to it.
    if (n.t === "call" && n.n) { const e = list.find((x) => x.n === n.n); if (e) { place(n); e.r.calls.push(n.call); return; } }
    each(n);
  }).start();

  const run = start(o.command, o.cwd, { CTRLWHY_HOOK: "record", CTRLWHY_OUT: out }, !o.with);
  let code: number | null | undefined;
  void run.exited.then((c) => { code = c; });
  let stopped = false, late = false;
  const patience = o.patience ?? 60_000;
  const onSignal = (): void => { stopped = true; };       // Ctrl+C reaches the app too; we stay to write the files
  process.on("SIGINT", onSignal);
  try {
    if (o.with) {
      const wait = patient(patience);
      while (!ports.length && code === undefined && !wait.over()) await sleep(50);
      late = !ports.length && code === undefined;
      if (ports.length) {
        await sleep(200);
        const client = start(shell(o.with), o.from || o.cwd, { PORT: String(ports[0]), CTRLWHY_HOOK: undefined }, false);
        await client.exited;
        await sleep(300);
      }
    } else while (!stopped && code === undefined) await sleep(50);
    await sleep(120);
    if (code === undefined) await run.stop();
  } finally { process.off("SIGINT", onSignal); }
  tail.stop();
  fs.rmSync(tmp, { recursive: true, force: true });

  for (const { r } of list) r.calls = r.calls.filter((c) => {
    const l = lines.get(lost.get(c) || 0);
    if (!l || l.ours || !l.alone) return true;
    boot.push(c);
    return false;
  });
  list.sort((a, b) => a.r.at.localeCompare(b.r.at) || a.n - b.n);
  const seen = new Set<string>();
  const before = list.length;
  const kept = list.map((x) => x.r).filter((r) => {
    if (r.calls.some(writes)) return true;               // the same order placed twice is two orders
    const k = JSON.stringify([r.request, r.body ?? null, r.headers.cookie ?? null, r.headers.authorization ?? null, r.response.status, r.response.body ?? null, r.calls.map((c) => [c.ask, c.with ?? null])]);
    return seen.has(k) ? false : Boolean(seen.add(k));
  });
  const built = o.build !== undefined || !root ? { build: o.build, stale: [] } : await buildFor(o.command, o.cwd, root, (f) => git(["check-ignore", ...f], root).then((x) => x.split("\n").filter(Boolean), () => []));
  const app: App = {
    version: 1, command: o.command, build: built.build, cwd: root ? toPosix(path.relative(root, o.cwd)) || "." : ".",
    commit: root ? (await git(["rev-parse", "HEAD"], root).catch(() => "")).trim() || undefined : undefined,
    changed: root ? Boolean((await git(["status", "--porcelain", "--untracked-files=no", "--", ":/", `:(top,exclude,glob)**/${FOLDER}/**`], o.cwd).catch(() => "")).trim()) || undefined : undefined,
    node: process.version, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, at: kept[0]?.at || new Date().toISOString(), ports, services,
  };
  const base = { dir, app, stale: built.stale, assets, same: before - kept.length, cut, cannot: [...cannot], results: new Map<number, Result>() };
  if (!kept.length) return { ...base, tests: [], failed: busy && !ports.length ? { why: `Port ${busy} is already taken, maybe by the same app in another terminal. Stop that one, or start this one on another port.`, output: run.output() } : late ? { why: `The app did not open a port within ${Math.round(patience / 1000)} s.`, output: run.output() } : code !== undefined && !ports.length ? { why: `The app ${run.how()} before it was ready.`, output: run.output() } : undefined };

  let from = 1;
  if (o.add && fs.existsSync(path.join(dir, "app.json"))) {
    const old = loadApp(dir);
    from = Math.max(0, ...loadTests(dir).map((t) => t.n)) + 1;
    app.services = { ...old.services, ...services };
    app.env = old.env;
    app.needs = old.needs;
    boot = [...JSON.parse(fs.readFileSync(path.join(dir, "boot.json"), "utf8")) as Call[], ...boot];
  }
  const tests = save(dir, app, once(boot), kept, from);
  fs.writeFileSync(path.join(dir, "README.md"), README, "utf8");
  o.onChecking?.(tests.length);
  const maybe = new Map<Call, Recording>();
  for (const [c, n] of or) { const r = list.find((x) => x.n === n)?.r; if (r) maybe.set(c, r); }
  const checked = await settle(o.cwd, dir, app, tests, maybe);
  if (checked.failed) return { ...base, tests, results: checked.results, failed: checked.failed };
  const said = JSON.stringify([app.services, boot, tests.map((t) => t.r)]);
  const file = settingsOf(o.cwd, app, names, mode || "development"), given = await fromShell(o.cwd, root, names, said);
  for (const k of Object.keys(file)) delete given[k];
  const real = { ...given, ...file };
  const without = [Object.keys(file).length ? "your .env" : "", Object.keys(given).length ? "what your shell has set" : ""].filter(Boolean).join(" and ");
  let needs: Need[] | undefined;
  if (process.env.NODE_ENV) app.env = { ...app.env, NODE_ENV: process.env.NODE_ENV };
  if (Object.keys(real).length) {
    o.onAway?.(without);
    needs = await away(o.cwd, root, dir, app, tests, checked.results, real, envFiles(o.cwd, app, mode || "development"), said);
  }
  if (app.env) saveApp(dir, app);
  return { ...base, tests, results: checked.results, steady: checked.steady.filter((s) => !s.test.r.skip), needs, without };
}

/** Keeps the settings from .env and the shell, with stand-ins for the secrets, and finds out by running it which of them won't do. */
async function away(cwd: string, root: string | null, dir: string, app: App, tests: Test[], results: Map<number, Result>, real: Record<string, string>, hide: string[], said: string): Promise<Need[]> {
  const { kept, files } = await standIns(cwd, root, real, said);
  const fine = (t: Test, r: Map<number, Result>): boolean => ["same", "reads"].includes(verdict(r.get(t.n), t));
  const good = tests.filter((t) => fine(t, results));
  let runs = 0;
  const wrong = async (names: string[]): Promise<Test[] | null> => {
    runs++;
    const p = await play(cwd, dir, app, { hide, env: Object.fromEntries([...kept].map(([k, v]) => [k, names.includes(k) ? v : real[k]])) });
    const bad = good.filter((t) => !fine(t, p.results));
    return !p.ok && !p.results.size ? [] : bad.length ? bad : null;
  };
  // Without the file, but with everything that was in it: an app that can't do without the file itself needs just that.
  const itself = async (): Promise<Test[] | null> => (await wrong([])) && wrong([]);
  // All at once, and only if that goes wrong in halves, down to the ones that matter.
  const search = async (names: string[]): Promise<Need[]> => {
    const bad = await wrong(names);
    if (!bad) return [];
    if (runs === 1) { const without = await itself(); if (without) return [{ name: FILE, tests: without }]; }
    if (names.length === 1) { const again = await wrong(names); return again ? [{ name: names[0], tests: again }] : []; }
    if (runs > 16) return names.filter((k) => kept.get(k) !== real[k]).map((name) => ({ name, tests: bad }));
    const half = names.length >> 1;
    return [...await search(names.slice(0, half)), ...await search(names.slice(half))];
  };
  // Those that are not as they were come first, so that they end up in the same half.
  const found = await search([...kept.keys()].sort((a, b) => Number(kept.get(a) === real[a]) - Number(kept.get(b) === real[b])));
  app.env = { ...app.env, ...Object.fromEntries([...kept].filter((x): x is [string, string] => x[1] !== undefined)) };
  const needs = [...new Set([...(app.needs || []), ...found.map((x) => x.name)])];
  app.needs = needs.length ? needs : undefined;
  return found.map((x) => ({ ...x, file: files.get(x.name) }));
}

/**
 * Replays the recording on the very same code. Whatever differs now differs by itself: a short id the app makes up, or
 * "answered in 12 ms". The first is written down as made up, the second is left out of later comparisons. A request that
 * can't be repeated says so instead of failing later. `maybe`: calls that seem to come from an earlier request, and the one that
 * was open at that moment.
 */
export async function settle(cwd: string, dir: string, app: App, tests: Test[], maybe = new Map<Call, Recording>()): Promise<{ results: Map<number, Result>; steady: Steady[]; failed?: { why: string; output: string } }> {
  // Built again, because a build makes things up as well, such as the build id in every page of a Next.js app.
  if (app.build) {
    const b = await build(app.build, cwd);
    if (b.code) return { results: new Map(), steady: [], failed: { why: `The build failed: ${app.build}`, output: b.output } };
  }
  const LAST = 8, turns = new Map<number, number>();
  // Went wrong in an earlier round. Once can be an accident: a server that says "too busy" while it is still starting.
  const failed = new Set<number>();
  const steady: Steady[] = [];
  let once: Steady[] = [];            // left out since the last round: does it come out like that again?
  for (const t of tests) {
    const long = t.r.varies || t.r.skip ? [] : durations(t.r);
    if (long.length) { t.r.varies = long; saveTest(dir, t); }
  }
  for (let round = 0; ; round++) {
    const p = await play(cwd, dir, app);
    if (!p.ok && !p.results.size) return { results: p.results, steady, failed: { why: p.why!, output: p.output } };
    // What goes wrong after a request that is still being learned may only follow from that one, such as a session that
    // wasn't recognised. So it gets another chance, and nothing is learned from what comes after a request that failed.
    let again = false, broken = false;
    for (const s of once) {
      const answer = p.results.get(s.test.n)?.answer;
      if (answer && JSON.stringify(valueAt(answer, s.at)) === JSON.stringify(s.now) && !tellsNothing(s.at, s.was, s.now)) steady.push(s);
    }
    once = [];
    // Nothing of its answer is left to compare, and that is not because it is random.
    for (const s of steady) if (!s.test.r.skip && allVaries(s.test.r)) { s.test.r.skip = `Every replay gives the same answer, but not the recorded one: ${s.at}   ${pair(s.was, s.now)}`; saveTest(dir, s.test); }
    // One of those was asked by the request that was open. Then this driver mixes them up, and the others belong there as well.
    // One that its own request no longer asks is only moved itself: the rest may be right.
    const face = (v: Json | undefined): string => JSON.stringify(faceless(v)), move = new Set<Call>();
    if (round < LAST) for (const t of tests) {
      const seen = t.r.skip ? undefined : p.results.get(t.n)?.seen;
      if (!seen) continue;
      for (const a of [...seen.unknown, ...seen.changed.map((c) => c.now), ...seen.extra]) {
        const hit = [...maybe].some(([c, r]) => r === t.r && c.to === a.to && face(c.ask) === face(a.ask) && (a.with === undefined || face(c.with) === face(a.with)));
        if (hit) for (const c of maybe.keys()) if (c.to === a.to) move.add(c);
      }
      for (const m of seen.missing) for (const c of maybe.keys()) if (t.r.calls.includes(c) && c.to === m.to && c.ask === m.ask && JSON.stringify(c.with) === JSON.stringify(m.with)) move.add(c);
    }
    if (move.size) {
      for (const c of move) {
        for (const t of tests) t.r.calls = t.r.calls.filter((x) => x !== c);
        const r = maybe.get(c)!;
        if (tests.some((t) => t.r === r)) r.calls.push(c);
        maybe.delete(c);
      }
      for (const t of tests) saveTest(dir, t);
      continue;
    }
    for (const t of tests) {
      const res = p.results.get(t.n);
      const r = t.r;
      if (r.skip) continue;
      const before = JSON.stringify([r.varies, r.made, r.skip, r.calls.length, r.calls.map((c) => c.varies)]);
      const why = !res || !res.answer ? res?.error || (res ? "It was not answered." : p.why) || "It was not answered."
        : res.seen.unknown.length ? `It asked ${res.seen.unknown[0].to} for something that was not recorded: ${oneLine(res.seen.unknown[0].ask)}`
        : res.differs.some((d) => d.at === "status") ? `It answered ${res.answer.status} instead of ${r.response.status} when replayed.${res.trouble ? ` ${res.trouble.message}` : ""}` : "";
      const turn = turns.get(t.n) || 0;
      if (why || !res) {
        if (round >= LAST || (!again && failed.has(t.n))) r.skip = why;
        else if (!failed.has(t.n)) { failed.add(t.n); again = true; }
        broken = true;
      }
      else if (broken && round < LAST) continue;
      else if (res.differs.length || res.seen.changed.length || (turn < 3 && res.seen.missing.length)) {
        turns.set(t.n, turn + 1);
        const made = new Set(r.made);
        if (turn === 0) for (const d of [...res.differs, ...res.seen.changed.flatMap((c) => c.differs)]) if (typeof d.was === "string" && typeof d.now === "string") for (const m of madeUp(d.was, d.now)) made.add(m);
        if (made.size > (r.made?.length || 0)) r.made = [...made];
        else if (turn < 3) {
          for (const d of res.differs) if (!r.varies?.includes(d.at)) once.push({ test: t, at: d.at, was: valueAt(r.response, d.at), now: valueAt(res.answer!, d.at) });
          if (res.differs.length) r.varies = [...new Set([...(r.varies || []), ...res.differs.map((d) => d.at)])];
          for (const c of res.seen.changed) { const call = r.calls[c.at!]; call.varies = [...new Set([...(call.varies || []), ...c.differs.map((d) => d.at)])]; }
          // A connection that was opened during this request sets itself up in its calls. It won't happen every time.
          for (const m of res.seen.missing) { const i = r.calls.findIndex((c) => c.ask === m.ask && JSON.stringify(c.with) === JSON.stringify(m.with)); if (i >= 0) r.calls.splice(i, 1); }
        } else r.skip = `It is different every time: ${res.differs[0]?.at || oneLine(res.seen.changed[0].now.ask)}`;
      }
      if (JSON.stringify([r.varies, r.made, r.skip, r.calls.length, r.calls.map((c) => c.varies)]) !== before) { saveTest(dir, t); again = true; }
    }
    if (!again || round >= LAST) return { results: p.results, steady };
  }
}

const oneLine = (s: string): string => { const x = s.replace(/\s+/g, " ").trim(); return x.length > 110 ? x.slice(0, 109) + "…" : x; };
const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const shell = (s: string): string[] => (process.platform === "win32" ? ["cmd", "/d", "/s", "/c", s] : ["sh", "-c", s]);

function once(calls: Call[]): Call[] {
  const seen = new Set<string>();
  return calls.filter((c) => { const k = JSON.stringify(c); return seen.has(k) ? false : Boolean(seen.add(k)); }).slice(0, 5000);
}

export function describe(r: Recording): string {
  const by = new Map<string, number>();
  for (const c of r.calls) { const k = c.to === "http" ? c.ask.split(" ")[1].replace(/^https?:\/\//, "").split("/")[0] : c.to; by.set(k, (by.get(k) || 0) + 1); }
  return [...by].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(", ");
}

const README = `# Recorded requests

Real requests to this app, with every answer its databases and other services gave, recorded by
[Ctrl+Why](https://github.com/DhanushKenkiri/ctrlwhy).

\`npx ctrlwhy test\` sends them again and answers the app from these files. No database is started.
When an answer changes, it names the commit and the line that changed it.

\`app.json\` has the settings that came from .env or the shell. Passwords and keys in it are stand-ins.

\`npx ctrlwhy accept\` keeps the new answers when the change was meant.
`;
