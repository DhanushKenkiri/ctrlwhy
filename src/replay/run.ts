// Starts the app with our hook in it, reads what the hook reports, and stops the app again.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { direct } from "./direct";
import type { Asked } from "./find";
import type { Answer, App, Call, Json, Obj } from "./format";
import type { Result } from "./hook";
import { fill, startable, withoutLost } from "./settings";
import { TWICE } from "./next";
import { trouble } from "./trouble";

export type Note =
  | { t: "listening"; port: number }
  | { t: "busy"; port: number }
  | { t: "service"; host: string; is: string }
  | { t: "hello"; host: string; is: string; info: Json }
  | { t: "refused"; host: string; code: string }
  | { t: "cannot"; what: string }
  | { t: "env"; names: string[]; mode?: string }
  | { t: "cut"; n: number; request: string }
  | { t: "call"; n: number; call: Call; line?: number; lost?: boolean; or?: number }
  | { t: "exchange"; n: number; request: string; headers: Obj; body?: Json; response: Answer; at: string; took: number; port: number; http?: 2 }
  | Result
  | { t: "died"; n: number; unknown?: Asked[] }
  | { t: "shut"; n: number }
  | { t: "end"; boot: { unknown: Asked[] } };

/** hook.js sits next to the file that is running: dist/cli.js, dist/lib.js or the copy inside the VS Code extension. */
export function hookFile(): string {
  for (const d of [__dirname, path.join(__dirname, "..", "..", "dist")]) { const f = path.join(d, "hook.js"); if (fs.existsSync(f)) return f; }
  throw new Error("hook.js is missing from this installation of Ctrl+Why. Reinstall it with: npm install -g ctrlwhy");
}

/** Reads a growing file line by line. */
export class Tail {
  private at = 0;
  private rest = "";
  private timer?: NodeJS.Timeout;
  constructor(private file: string, private each: (n: Note) => void) {}
  start(every = 40): this { this.timer = setInterval(() => this.read(), every); return this; }
  read(): void {
    let fd: number;
    try { fd = fs.openSync(this.file, "r"); } catch { return; }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= this.at) return;
      const b = Buffer.alloc(size - this.at);
      const n = fs.readSync(fd, b, 0, b.length, this.at);
      // A character can be cut in half at the end of what is there so far; only whole lines are used.
      const nl = b.lastIndexOf(10, n - 1);
      if (nl < 0) return;
      this.at += nl + 1;
      const lines = (this.rest + b.toString("utf8", 0, nl)).split("\n");
      this.rest = "";
      for (const l of lines) if (l) { let note: Note; try { note = JSON.parse(l) as Note; } catch { continue; } this.each(note); }
    } finally { fs.closeSync(fd); }
  }
  stop(): void { clearInterval(this.timer); this.read(); }
}

export interface Started { child: ChildProcess; exited: Promise<number | null>; output(): string; stop(): Promise<void>; how(): string }

/** Has it been this long? A computer that slept in between was not waiting: no look counts for more than a second. */
export function patient(ms: number): { over(): boolean; again(): void } {
  let waited = 0, last = Date.now();
  return {
    over() { const now = Date.now(); waited += Math.min(Math.max(0, now - last), 1000); last = now; return waited > ms; },
    again() { waited = 0; last = Date.now(); },
  };
}

/** Ends a process and everything it started. `group`: it was started as the head of its own group. */
export function stopTree(pid: number, group: boolean): void {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else { try { process.kill(group ? -pid : pid, "SIGKILL"); } catch { /* it just left */ } }
}

const quoteWin = (s: string): string => (/^[\w./\\:@=-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);

/** `loud`: the app writes to this terminal, as it would without us. */
export function start(command: string[], cwd: string, env: Record<string, string | undefined>, loud: boolean): Started {
  const hook = hookFile().replace(/\\/g, "/");
  const options = `${process.env.NODE_OPTIONS || ""} --require "${hook}"`.trim();
  const all = { ...process.env, ...env, NODE_OPTIONS: options };
  const win = process.platform === "win32";
  const hidden = JSON.parse(env.CTRLWHY_HIDE || "[]") as string[], replay = env.CTRLWHY_HOOK === "replay";
  if (replay) command = startable(command, cwd, hidden);
  const d = loud ? null : direct(command, cwd);
  if (d && replay) d.script = withoutLost(d.script, cwd, hidden);
  if (d) Object.assign(all, d.env);
  // On Windows npm, npx, tsx and the like are .cmd files, which only a shell can start.
  const child = d ? spawn(d.script, { cwd, env: all, shell: true, stdio: ["ignore", "pipe", "pipe"], detached: !win, windowsHide: true })
    : win && !/(?:^|[\\/])node(?:\.exe)?$/i.test(command[0])
    ? spawn(command.map(quoteWin).join(" "), { cwd, env: all, shell: true, stdio: loud ? "inherit" : ["ignore", "pipe", "pipe"], windowsHide: true })
    : spawn(command[0], command.slice(1), { cwd, env: all, stdio: loud ? "inherit" : ["ignore", "pipe", "pipe"], detached: !win && !loud, windowsHide: true });
  let text = "";
  const keep = (b: Buffer): void => { text = (text + b.toString("utf8")).slice(-20_000); };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  let done = false, how = "stopped by itself";
  // Whatever ends us, the app we started must not stay behind.
  const orphan = (): void => { if (!done && child.pid) stopTree(child.pid, !loud); };
  process.once("exit", orphan);
  const exited = new Promise<number | null>((ok) => {
    const end = (code: number | null): void => { done = true; process.off("exit", orphan); ok(code); };
    child.once("error", (e) => { text += `\n${e.message}`; end(-1); });
    child.once("exit", (code, signal) => {
      if (code) how += ` with exit code ${code}`;
      else if (signal) how = `was stopped from outside (${signal}${signal === "SIGKILL" ? ", which is also what the system does when memory runs out" : ""})`;
      end(code);
    });
  });
  const stop = async (): Promise<void> => {
    // Workers the app started can outlive it. On Linux and Mac they share its group; on Windows the hook ends them.
    if (done && child.pid && !win && !loud) stopTree(child.pid, true);
    if (done || !child.pid) return;
    stopTree(child.pid, !loud);
    await Promise.race([exited, new Promise((ok) => setTimeout(ok, 3000))]);
  };
  return { child, exited, output: () => text, stop, how: () => how };
}

export interface Played {
  results: Map<number, Result>;
  ok: boolean;          // the app started and every request was tried
  why?: string;         // why not
  twice?: boolean;      // because it is running already
  output: string;
  ms: number;
}

export interface PlayOptions { env?: Record<string, string | undefined>; hide?: string[]; last?: number; only?: number[]; patience?: number; each?: (r: Result) => void }

/** Starts the app on nothing but the recording and sends it every recorded request, in order. */
export async function play(cwd: string, dir: string, app: App, o: PlayOptions = {}): Promise<Played> {
  // A request that brings the whole app down is one result, not the end of all others: start again without it.
  const fatal = new Map<number, Result>();
  for (;;) {
    const p = await playOnce(cwd, dir, app, o, [...fatal.keys()]);
    if (TWICE.test(p.output)) return { ...p, results: new Map(), ok: false, twice: true, why: "`next dev` is already running in this folder, and Next.js allows only one. Stop it and try again." };
    if (p.died === undefined || fatal.size >= 5) { fatal.forEach((r, n) => p.results.set(n, r)); return p; }
    const answered = p.results.get(p.died);
    if (answered) { fatal.set(p.died, answered); continue; }
    const why = trouble(p.output.slice(p.output.length - 6000), fs.realpathSync(cwd));
    const r: Result = { t: "result", n: p.died, answer: null, differs: [], seen: { calls: 0, missing: [], extra: [], changed: [], unknown: p.asked }, ms: 0, error: "The app stopped while it was answering.", trouble: why };
    fatal.set(p.died, r);
    o.each?.(r);
  }
}

async function playOnce(cwd: string, dir: string, app: App, o: PlayOptions, leave: number[]): Promise<Played & { died?: number; asked: Asked[] }> {
  const began = Date.now();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ctrlwhy-"));
  const out = path.join(tmp, "notes");
  fs.writeFileSync(out, "");
  const real = fs.realpathSync(cwd);
  const results = new Map<number, Result>();
  const told = new Set<number>();
  let end: Extract<Note, { t: "end" }> | undefined;
  let listening = false, died: number | undefined, asked: Asked[] = [];
  const patience = o.patience ?? 45_000, wait = patient(patience);
  const tail = new Tail(out, (n) => {
    wait.again();
    if (n.t === "result") { if (n.said) { n.trouble = trouble(n.said, real); delete n.said; } results.set(n.n, n); if (!leave.length || !told.has(n.n)) o.each?.(n); told.add(n.n); } else if (n.t === "end") end = n; else if (n.t === "died") { died = n.n; asked = n.unknown || []; } else if (n.t === "shut") died = n.n; else if (n.t === "listening") listening = true;
  }).start(15);
  const run = start(app.command, cwd, { CTRLWHY_HOOK: "replay", CTRLWHY_OUT: out, CTRLWHY_DIR: dir, CTRLWHY_LAST: o.last === undefined ? undefined : String(o.last), CTRLWHY_ONLY: o.only?.join(","), CTRLWHY_LEAVE: leave.join(",") || undefined, TZ: app.tz || undefined, NODE_ENV: process.env.NODE_ENV, CTRLWHY_HIDE: o.hide?.length ? JSON.stringify(o.hide) : undefined, ...fill(cwd, app), ...o.env }, false);
  let code: number | null | undefined;
  void run.exited.then((c) => { code = c; });
  while (!end && died === undefined) {
    await new Promise((ok) => setTimeout(ok, 15));
    if (code !== undefined) { tail.read(); break; }
    if (wait.over()) break;
  }
  const left = code !== undefined;       // by itself, before we stop it
  await Promise.race([run.exited, new Promise((ok) => setTimeout(ok, end ? 400 : 0))]);
  await run.stop();
  tail.stop();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* still open for a moment on Windows */ }
  const why = end ? undefined
    : left ? `The app ${run.how()}${listening ? " while requests were being replayed" : " before it was ready"}.`
      : listening ? "The app stopped answering." : `The app did not open a port within ${Math.round(patience / 1000)} s.`;
  return { results, ok: Boolean(end), why, output: run.output(), ms: Date.now() - began, died: end ? undefined : died, asked };
}
