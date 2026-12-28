// `ctrlwhy record node server.js`: start the app, watch it being used, keep every request with all it was told.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git, repoRoot } from "../core/git";
import { VERSION, toPosix } from "../core/util";
import { buildFor } from "./direct";
import type { App, Call, Recording } from "./format";
import { setsUp, writes } from "./find";
import type { Result } from "./hook";
import { madeUp } from "./same";
import { play, start, Tail, type Note } from "./run";
import { build } from "./workshop";
import { FOLDER, loadApp, loadTests, save, saveTest, type Test } from "./store";

export interface RecordOptions {
  cwd: string;
  command: string[];
  build?: string;
  with?: string;                 // a command that sends the requests; recording stops when it ends
  add?: boolean;                 // keep what is there and add to it
  assets?: boolean;              // also keep style sheets, scripts and pictures
  onListening?: (port: number) => void;
  onRequest?: (r: Recording) => void;
  onChecking?: (n: number) => void;
}

export interface Recorded { dir: string; app: App; tests: Test[]; results: Map<number, Result>; assets: number; same: number; cut: string[]; cannot: string[]; failed?: { why: string; output: string } }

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
  let assets = 0;
  // A connection that also asks things while no request is open, and never anything for sure on behalf of one, belongs to a
  // job in the background. What it asked during a request has nothing to do with it.
  const lines = new Map<number, { ours?: boolean; alone?: boolean }>(), lost = new Map<Call, number>();
  const place = (n: Extract<Note, { t: "call" }>): void => {
    if (!n.line) return;
    const l = lines.get(n.line) || {};
    if (!n.lost) l.ours = true; else if (n.n) lost.set(n.call, n.line); else if (!setsUp(n.call)) l.alone = true;
    lines.set(n.line, l);
  };
  const each = (n: Note): void => {
    if (n.t === "listening") { if (!ports.includes(n.port)) ports.push(n.port); o.onListening?.(n.port); }
    else if (n.t === "refused") services[n.host] ||= { is: "nobody", hello: n.code };
    else if (n.t === "service") { if (!services[n.host] || services[n.host].is === "nobody") services[n.host] = { is: n.is }; }
    else if (n.t === "hello") services[n.host] = { is: n.is, hello: n.info };
    else if (n.t === "cannot") cannot.add(n.what);
    else if (n.t === "cut") cut.push(n.request);
    else if (n.t === "call") { place(n); if (n.n) calls.set(n.n, [...(calls.get(n.n) || []), n.call]); else boot.push(n.call); }
    else if (n.t === "exchange") {
      if (!o.assets && ASSET.test(n.request.split(" ")[1].split("?")[0])) { assets++; return; }
      const r: Recording = { request: n.request, headers: n.headers, body: n.body, calls: [], response: n.response, at: n.at, took: n.took, port: n.port };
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
  let stopped = false;
  const onSignal = (): void => { stopped = true; };       // Ctrl+C reaches the app too; we stay to write the files
  process.on("SIGINT", onSignal);
  try {
    if (o.with) {
      for (const until = Date.now() + 60_000; !ports.length && code === undefined && Date.now() < until; ) await sleep(50);
      if (ports.length) {
        await sleep(200);
        const client = start(shell(o.with), o.cwd, { PORT: String(ports[0]), CTRLWHY_HOOK: undefined }, false);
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
  const app: App = {
    version: 1, command: o.command, build: o.build ?? (root ? await buildFor(o.command, o.cwd, (f) => git(["check-ignore", ...f], root).then((x) => x.split("\n").filter(Boolean), () => [])) : undefined), cwd: root ? toPosix(path.relative(root, o.cwd)) || "." : ".",
    commit: root ? (await git(["rev-parse", "HEAD"], root).catch(() => "")).trim() || undefined : undefined,
    changed: root ? Boolean((await git(["status", "--porcelain", "--untracked-files=no", "--", ".", `:(exclude)${FOLDER}`], o.cwd).catch(() => "")).trim()) || undefined : undefined,
    node: process.version, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, at: kept[0]?.at || new Date().toISOString(), ports, services,
  };
  const base = { dir, app, assets, same: before - kept.length, cut, cannot: [...cannot], results: new Map<number, Result>() };
  if (!kept.length) return { ...base, tests: [], failed: code !== undefined && !ports.length ? { why: `The app stopped before it was ready${code ? ` (exit code ${code})` : ""}.`, output: run.output() } : undefined };

  let from = 1;
  if (o.add && fs.existsSync(path.join(dir, "app.json"))) {
    const old = loadApp(dir);
    from = Math.max(0, ...loadTests(dir).map((t) => t.n)) + 1;
    app.services = { ...old.services, ...services };
    boot = [...JSON.parse(fs.readFileSync(path.join(dir, "boot.json"), "utf8")) as Call[], ...boot];
  }
  const tests = save(dir, app, once(boot), kept, from);
  fs.writeFileSync(path.join(dir, "README.md"), README, "utf8");
  o.onChecking?.(tests.length);
  const checked = await settle(o.cwd, dir, app, tests);
  return { ...base, tests, results: checked.results, failed: checked.failed };
}

/**
 * Replays the recording on the very same code. Whatever differs now differs by itself: a short id the app makes up, or
 * "answered in 12 ms". The first is written down as made up, the second is left out of later comparisons. A request that
 * can't be repeated says so instead of failing later.
 */
export async function settle(cwd: string, dir: string, app: App, tests: Test[]): Promise<{ results: Map<number, Result>; failed?: { why: string; output: string } }> {
  // Built again, because a build makes things up as well, such as the build id in every page of a Next.js app.
  if (app.build) {
    const b = await build(app.build, cwd);
    if (b.code) return { results: new Map(), failed: { why: `The build failed: ${app.build}`, output: b.output } };
  }
  for (let round = 0; ; round++) {
    const p = await play(cwd, dir, app);
    if (!p.ok && !p.results.size) return { results: p.results, failed: { why: p.why!, output: p.output } };
    let again = false;
    for (const t of tests) {
      const res = p.results.get(t.n);
      const r = t.r;
      if (r.skip) continue;
      const before = JSON.stringify([r.varies, r.made, r.skip, r.calls.length, r.calls.map((c) => c.varies)]);
      if (!res || !res.answer) r.skip = res?.error || (res ? "It was not answered." : p.why) || "It was not answered.";
      else if (res.seen.unknown.length) r.skip = `It asked ${res.seen.unknown[0].to} for something that was not recorded: ${oneLine(res.seen.unknown[0].ask)}`;
      else if (res.differs.some((d) => d.at === "status")) r.skip = `It answered ${res.answer.status} instead of ${r.response.status} when replayed.${res.trouble ? ` ${res.trouble.message}` : ""}`;
      else if (res.differs.length || res.seen.changed.length || (round < 3 && res.seen.missing.length)) {
        const made = new Set(r.made);
        if (round === 0) for (const d of [...res.differs, ...res.seen.changed.flatMap((c) => c.differs)]) if (typeof d.was === "string" && typeof d.now === "string") for (const m of madeUp(d.was, d.now)) made.add(m);
        if (made.size > (r.made?.length || 0)) r.made = [...made];
        else if (round < 3) {
          if (res.differs.length) r.varies = [...new Set([...(r.varies || []), ...res.differs.map((d) => d.at)])];
          for (const c of res.seen.changed) { const call = r.calls[c.at!]; call.varies = [...new Set([...(call.varies || []), ...c.differs.map((d) => d.at)])]; }
          // A connection that was opened during this request sets itself up in its calls. It won't happen every time.
          for (const m of res.seen.missing) { const i = r.calls.findIndex((c) => c.ask === m.ask && JSON.stringify(c.with) === JSON.stringify(m.with)); if (i >= 0) r.calls.splice(i, 1); }
        } else r.skip = `It is different every time: ${res.differs[0]?.at || oneLine(res.seen.changed[0].now.ask)}`;
      }
      if (JSON.stringify([r.varies, r.made, r.skip, r.calls.length, r.calls.map((c) => c.varies)]) !== before) { saveTest(dir, t); again = true; }
    }
    if (!again || round >= 3) return { results: p.results };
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
[Ctrl+Why](https://github.com/DhanushKenkiri/ctrlwhy) ${VERSION}.

\`npx ctrlwhy test\` sends them again and answers the app from these files. No database is started.
When an answer changes, it names the commit and the line that changed it.

\`npx ctrlwhy accept\` keeps the new answers when the change was meant.
`;
