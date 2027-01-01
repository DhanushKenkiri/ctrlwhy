// The terminal side of recording and replaying.
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { git, repoRoot } from "../core/git";
import { Memory } from "../core/memory";
import { accept } from "./accept";
import { annotate, annotated, nameOf } from "./annotate";
import { besides, blameAnswer, changedFiles, findCauses, type Cause, type Found } from "./culprit";
import type { App, Json, Recording } from "./format";
import { makeDemo } from "./demo/demo";
import { direct } from "./direct";
import { runsIn } from "./packages";
import { describe, record } from "./record";
import { annotations, blamed, foundLines, junit, plain, plural, results, summary, type Paint } from "./report";
import { play, type Played, type PlayOptions } from "./run";
import { FILE, filesAmong, lacking } from "./settings";
import { findFolder, foldersBelow, loadApp, loadTests, type Test } from "./store";
import { tell, type Story } from "./story";
import { count, explain, pair, troubleLines, verdict } from "./test";
import { trouble } from "./trouble";
import { build, type Workshop } from "./workshop";

type Flags = Record<string, string | boolean>;
const line = (s = ""): void => { process.stdout.write(s + "\n"); };

/** One line that changes in place, and disappears again. */
function status(): { say(s: string): void; end(): void } {
  const tty = process.stderr.isTTY;
  return { say: (s) => { if (tty) process.stderr.write(`\r\x1b[2K\x1b[2m${s}\x1b[0m`); }, end: () => { if (tty) process.stderr.write("\r\x1b[2K"); } };
}

/** Options before the command are ours; everything from the first other word on is the command to start. */
export function splitRecord(argv: string[]): { flags: Flags; command: string[] } {
  const flags: Flags = {};
  const values = new Set(["with", "build"]);
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { i++; break; }
    if (!a.startsWith("--")) break;
    const [k, v] = a.slice(2).split(/=([\s\S]*)/);
    flags[k] = v !== undefined ? v : values.has(k) ? argv[++i] ?? "" : true;
  }
  return { flags, command: argv.slice(i) };
}

export async function recordCommand(argv: string[], c: Paint): Promise<number> {
  const { flags, command } = splitRecord(argv);
  if (!command.length) throw new Error("Usage: ctrlwhy record [--with \"<command that sends requests>\"] [--add] <how you start your app>\n\nFor example:\n  ctrlwhy record node server.js\n  ctrlwhy record npm run dev");
  const mark = (r: Recording): void => {
    const s = r.response.status;
    line(`${s < 400 ? c.teal("●") : c.coral("●")} ${r.request.length > 70 ? r.request.slice(0, 69) + "…" : r.request} ${c.dim(`${s}  ${describe(r)}`)}`);
  };
  const root = await repoRoot(process.cwd()).catch(() => null);
  const app = root ? await runsIn(command, process.cwd(), path.resolve(root)) : { command, cwd: process.cwd() };
  const res = await record({
    cwd: app.cwd, command: app.command, from: process.cwd(), build: typeof flags.build === "string" ? flags.build : undefined, with: typeof flags.with === "string" ? flags.with : undefined,
    add: Boolean(flags.add), assets: Boolean(flags.assets),
    onListening: (port) => line(c.teal(`\n  Recording http://localhost:${port}`) + c.dim(flags.with ? "" : "  Use your app, then press Ctrl+C.") + "\n"),
    onRequest: mark,
    onChecking: (k) => process.stdout.write(c.dim(`\nReplaying ${plural(k, "request")} once, to be sure they repeat… `)),
    onAway: (what) => process.stdout.write(c.teal("done.\n") + c.dim(`Once more without ${what}, as in CI… `)),
  });
  if (!res.tests.length) {
    line(c.coral(res.failed?.why || "Nothing was recorded.") + (res.failed ? "\n" + tailOf(res.failed.output, c) : res.cannot.length ? `\n${notYet(res.cannot, c)}` : c.dim(" No request reached the app while it was running.")));
    return 1;
  }
  if (res.failed) {
    line(c.coral("it doesn't start that way.\n") + `\n${res.failed.why}\n${tailOf(res.failed.output, c)}\n\nThe requests are in ${rel(res.dir)}, but can't be replayed yet. ${notYet(res.cannot, c)}`);
    return 1;
  }
  const bad = res.tests.filter((t) => t.r.skip);
  const good = res.tests.length - bad.length;
  line(c.teal("done.\n"));
  line(`${good ? c.teal("✓") : c.coral("✗")} ${c.bold(plural(good, "request"))} in ${rel(res.dir)}${c.dim(res.same ? `, ${plural(res.same, "repeat")} left out` : "")}${c.dim(res.assets ? `, ${plural(res.assets, "file")} (css, js, images) left out` : "")}`);
  const varies = new Map<string, number>();
  const steady = res.steady || [];
  for (const t of res.tests) if (!t.r.skip) for (const v of t.r.varies || []) if (!steady.some((s) => s.test === t && s.at === v)) varies.set(v, (varies.get(v) || 0) + 1);
  if (varies.size) line(c.dim(`  Different on every run, so not compared: ${[...varies].slice(0, 6).map(([v]) => v).join(", ")}${varies.size > 6 ? ` and ${varies.size - 6} more` : ""}`));
  for (const s of steady.slice(0, 5)) line(`${c.coral("!")} ${s.test.r.request} ${c.dim("is not compared at")} ${s.at}${c.dim(": every replay gives the same, but not what was recorded.")}\n    ${pair(s.was, s.now)}`);
  if (steady.length > 5) line(c.dim(`  … and ${steady.length - 5} more`));
  if (steady.length) line(c.dim("  It may follow from an earlier request that was left out, or from something Ctrl+Why doesn't record yet. Tell us: https://github.com/DhanushKenkiri/ctrlwhy/issues"));
  for (const t of bad.slice(0, 8)) line(`${c.coral("!")} ${t.r.request} ${c.dim("can't be replayed: " + t.r.skip)}`);
  if (bad.length > 8) line(c.dim(`  … and ${bad.length - 8} more`));
  if (res.app.build && !flags.build) line(c.dim(`  It runs from built files, so \`${res.app.build}\` comes before every test. Another command? record --build "…"`));
  for (const name of res.stale || []) line(`${c.coral("!")} ${name} runs from built files that git doesn't have, and it has no build script, ${c.dim("so a change to it would not be seen. How is it built? record --build \"…\"")}`);
  if (res.cannot.length) line(`${c.coral("!")} ${notYet(res.cannot, c)}`);
  for (const [host, x] of Object.entries(res.app.services)) if (x.is === "nobody") line(`${c.coral("!")} Nobody answered at ${host} while recording ${c.dim(`(${x.hello}). It will be the same in every test. If that was a mistake, start it and record again.`)}`);
  if (res.needs?.length) {
    if (res.needs[0].name === FILE) line(`${c.coral("!")} The app doesn't work without the file .env itself. ${c.dim(writeIt)}`);
    else {
      const values = res.needs.filter((x) => !x.file).map((x) => x.name);
      if (values.length) line(`${c.coral("!")} Without ${res.without} they need the real value of ${list(values)}. ${c.dim(howTo(values))}`);
      for (const x of res.needs) if (x.file) line(`${c.coral("!")} They need the file that ${x.name} names, and git doesn't have it: ${x.file} ${c.dim(howToFile([x.name]))}`);
    }
    if (res.needs[0].name !== FILE) for (const x of res.needs.slice(0, 5)) line(c.dim(`    ${x.name}: ${x.tests.length ? `${x.tests.slice(0, 3).map((t) => t.r.request).join(", ")}${x.tests.length > 3 ? ` and ${x.tests.length - 3} more` : ""}` : "the app doesn't start with another one"}`));
  } else if (res.needs) line(c.dim(`  They also replay without ${res.without}, as in CI. The secrets in there are not in the recording.`));
  line(c.dim(`\nNext: change something, then run `) + "ctrlwhy test");
  return 0;
}

const list = (l: string[]): string => (l.length > 1 ? `${l.slice(0, -1).join(", ")} and ${l[l.length - 1]}` : l[0]);
const writeIt = "In CI, write it before the test, for example from a secret: echo \"$DOTENV\" > .env";
const missing = (no: string[], app: App): string => {
  if (no.includes(FILE)) return `There is no .env here, and the app doesn't work without that file.\n${writeIt}`;
  const files = filesAmong(no, app), values = no.filter((k) => !files.includes(k)), many = no.length > 1;
  return [`${list(no)} ${many ? "are" : "is"} not set here, and the recorded requests need the value ${many ? "they" : "it"} had while recording.`, ...(values.length ? [howTo(values)] : []), ...(files.length ? [howToFile(files)] : [])].join("\n");
};
const howToFile = (names: string[]): string => names.map((k) => `In CI, write that file before the test, for example from a secret, and set ${k} to where it is.`).join("\n");
const howTo = (names: string[]): string => `In CI, add ${names.length > 1 ? "them as secrets" : "it as a secret"}: env: { ${names.map((k) => `${k}: "\${{ secrets.${k} }}"`).join(", ")} }`;

const notYet = (what: string[], c: Paint): string => (what.length ? `Not understood yet: ${what.slice(0, 4).join(", ")}. ${c.dim("Tell us: https://github.com/DhanushKenkiri/ctrlwhy/issues")}` : "");
const rel = (p: string): string => path.relative(process.cwd(), p).replace(/\\/g, "/") || ".";
/** What the app said before it stopped: the error itself first, because the end of the output is mostly the stack. */
const failure = (p: Played, cwd: string, c: Paint): string => {
  const t = trouble(p.output, fs.realpathSync(cwd)), asks = p.output.match(/Not in the Ctrl\+Why recording: ([^\n]+)/)?.[1];
  if (asks) return `${c.coral("✗")} When it starts, the app now asks for something that was not recorded:\n    ${asks.trim().replace(/\s+/g, " ").slice(0, 200)}\n${c.dim("Record it again with its database running, and it is known.")}`;
  return `${c.coral("✗")} ${p.why}\n${t ? troubleLines(t).map((l) => `    ${l}`).join("\n") : tailOf(p.output, c)}`;
};
/** The end of what the app said, without the lines of the stack that are not in its own files: they would push out the error itself. */
const tailOf = (s: string, c: Paint): string => s.trim().split("\n").filter((l) => l.trim() && !/^\s+at .*(?:node_modules|\(?node:)|^Node\.js v\d/.test(l)).slice(-12).map((l) => c.dim("  │ ") + l.slice(0, 200)).join("\n");

interface Project { dir: string; cwd: string; app: App; tests: Test[]; copy?: Workshop }
function project(): Project {
  const below = findFolder(process.cwd()) ? [] : foldersBelow(process.cwd());
  if (below.length > 1) throw new Error(`There are recordings of ${below.length} apps here: ${below.map((d) => rel(path.dirname(d))).join(", ")}. Go into the folder of one of them.`);
  const dir = findFolder(process.cwd()) || below[0];
  if (!dir) throw new Error("There is no recording here yet. Make one first, for example: ctrlwhy record node server.js");
  const app = loadApp(dir), tests = loadTests(dir);
  if (!tests.length) throw new Error(`${dir} holds no requests. Record some: ctrlwhy record ${app.command.join(" ")}`);
  return { dir, app, tests, cwd: path.dirname(dir) };
}

/** Requests by number, or by any part of "POST /orders". */
export function choose(tests: Test[], args: string[]): Test[] {
  if (!args.length) return tests;
  const list = tests.filter((t) => args.some((a) => (/^\d+$/.test(a) ? t.n === Number(a) : t.r.request.toLowerCase().includes(a.toLowerCase()))));
  if (!list.length) throw new Error(`No recorded request matches ${args.map((a) => JSON.stringify(a)).join(" or ")}. There are ${tests.length}, such as "${tests[0].r.request}".`);
  return list;
}

const start = (p: Project, o: PlayOptions): Promise<Played> => (p.copy ? p.copy.play(o) : play(p.cwd, p.dir, p.app, o));

/** `next dev` runs once per folder. If yours is running, the test gets a copy of the folder as it is now. */
async function nextTo(p: Project): Promise<void> {
  const root = await repoRoot(p.cwd).catch(() => null);
  if (root) p.copy = await besides(path.resolve(root), p.cwd, p.dir, p.app).catch(() => undefined);
}
const taken = (port: number): Promise<boolean> => new Promise((ok) => { const s = net.connect(port, "127.0.0.1"); const end = (is: boolean): void => { s.destroy(); ok(is); }; s.once("connect", () => end(true)); s.once("error", () => end(false)); s.setTimeout(500, () => end(false)); });

/** Runs what is in the folder now. */
async function replay(p: Project, flags: Flags, chosen: Test[], c: Paint): Promise<Played> {
  const s = status(), no = lacking(p.cwd, p.app);
  if (no.length) throw new Error(missing(no, p.app));
  if (p.app.build && !flags["no-build"]) {
    s.say(`Building (${p.app.build})…`);
    const b = await build(p.app.build, p.cwd, p.app);
    s.end();
    if (b.code) throw new Error(`The build failed: ${p.app.build}\n${tailOf(b.output, c)}`);
  }
  s.say(`Replaying ${plural(chosen.length, "request")}…`);
  const o = { last: Math.max(...chosen.map((t) => t.n)) };
  const dev = !p.copy && /\bnext\s+dev\b/.test(direct(p.app.command, p.cwd)?.script || p.app.command.join(" "));
  if (dev && (await Promise.all((p.app.ports || []).map(taken))).some(Boolean)) await nextTo(p);
  let r = await start(p, o);
  if (r.twice && !p.copy) { await nextTo(p); if (p.copy) r = await start(p, o); }
  s.end();
  return r;
}

export async function testCommand(args: string[], flags: Flags, c: Paint): Promise<number> {
  const p = project(), chosen = choose(p.tests, args), began = Date.now();
  const json = Boolean(flags.json), asJUnit = !json && flags.format === "junit";
  const no = lacking(p.cwd, p.app);
  if (no.length) {
    if (json) line(JSON.stringify({ ok: false, error: missing(no, p.app), needs: no }, null, 2));
    else if (asJUnit) line(junit(chosen, { error: missing(no, p.app) }));
    else line(`${c.coral("✗")} ${missing(no, p.app)}`);
    return 2;
  }
  // A green tick for nothing would be the worst answer of all.
  if (chosen.every((t) => t.r.skip)) {
    const why = `${chosen.length > 1 ? `None of the ${chosen.length} requests` : chosen[0].r.request} can be replayed, so nothing was tested.`.replace(/^(\S+ \S+) can be/, "$1 can't be");
    if (json) line(JSON.stringify({ ok: false, error: why, requests: chosen.map((t) => ({ n: t.n, request: t.r.request, skip: t.r.skip })) }, null, 2));
    else if (asJUnit) line(junit(chosen, { error: why }));
    else line(`${c.coral("✗")} ${why}\n${chosen.slice(0, 5).map((t) => `    ${t.r.request}   ${c.dim(t.r.skip!)}`).join("\n")}\n${c.dim("Record them again: ")}ctrlwhy record ${p.app.command.join(" ")}`);
    return 2;
  }
  let played: Played;
  try { played = await replay(p, flags, chosen, json || asJUnit ? plain : c); } catch (e) {
    // Whoever reads the report should find out there that the build failed.
    if (!json && !asJUnit) throw e;
    line(json ? JSON.stringify({ ok: false, error: (e as Error).message }, null, 2) : junit(chosen, { error: (e as Error).message }));
    return 2;
  }
  const ms = Date.now() - began;
  if (!played.ok && !played.results.size) {
    if (json) line(JSON.stringify({ ok: false, error: played.why, output: played.output.slice(-4000) }, null, 2));
    else if (asJUnit) line(junit(chosen, { error: failure(played, p.cwd, plain) }));
    else line(failure(played, p.cwd, c));
    return 2;
  }
  const fails = (r: Played) => (t: Test): boolean => ["changed", "asks", ...(flags.strict ? ["reads"] : [])].includes(verdict(r.results.get(t.n), t));
  let failing = chosen.filter(fails(played)).map((t) => t.n);
  // An answer that is as recorded when asked again was not changed by anybody. Saying otherwise would send you looking for nothing.
  const unsteady: Array<{ t: Test; was: string }> = [];
  if (failing.length) {
    const st = status();
    st.say("Asking once more…");
    const again = await start(p, { last: Math.max(...failing) });
    st.end();
    for (const t of chosen) {
      const first = played.results.get(t.n), second = again.results.get(t.n);
      if (!first || !second || !failing.includes(t.n) || fails(again)(t)) continue;
      unsteady.push({ t, was: explain(first, 1)[0] || "" });
      played.results.set(t.n, second);
    }
    failing = failing.filter((n) => !unsteady.some((u) => u.t.n === n));
  }
  const s = count(chosen, played.results);
  if (!json && !asJUnit) {
    for (const l of results(chosen, played, c)) line(l);
    for (const u of unsteady) line(`${c.coral("!")} ${u.t.r.request} ${c.dim(`answered as recorded when it was asked again, so this is not counted: ${u.was}`)}`);
    line(summary(chosen, played, c, ms));
  }
  let found: Found | undefined;
  const stories = new Map<Cause, Story>();
  if (failing.length && !flags["no-find"]) {
    const root = await repoRoot(p.cwd).catch(() => null);
    if (root && await git(["rev-parse", "HEAD"], root).catch(() => "")) {
      const st = status();
      try {
        found = await findCauses({ root, cwd: p.cwd, dir: p.dir, app: p.app, tests: p.tests, now: played, failing, strict: Boolean(flags.strict), budget: Number(flags.budget) * 1000 || undefined, onStep: (x) => st.say(`Looking for the commit… ${x}`) });
        if (found.causes.length) {
          st.say("Reading why…");
          const m = await Memory.open(root, { github: flags["no-github"] ? "off" : undefined });
          for (const x of found.causes) stories.set(x, await tell(m, x).catch((): Story => ({})));
        }
      } finally { st.end(); }
    }
  }
  if (json) { line(JSON.stringify({ ...asJson(chosen, played, s, found, stories), unsteady: unsteady.map((u) => ({ request: u.t.r.request, was: u.was })) }, null, 2)); return failing.length ? 1 : 0; }
  if (asJUnit) { line(junit(chosen, { played, failing, found, stories, notes: new Map(unsteady.map((u) => [u.t.n, `It answered as recorded when it was asked again, so this is not counted: ${u.was}`])) })); return failing.length ? 1 : 0; }
  if (found) {
    line();
    for (const l of foundLines(found, stories, p.tests, c)) line(l);
    if (flags.format === "github") for (const l of annotations(found, stories, p.tests)) line(l);
  }
  if (s.changed || (flags.strict && s.reads)) line(c.dim("If the new answer is right: ") + "ctrlwhy accept");
  if (s.asks) line(c.dim("If the new question is right, record again with the database running: ") + `ctrlwhy record ${p.app.command.join(" ")}`);
  if (flags.format === "github" && process.env.GITHUB_STEP_SUMMARY) {
    const text = [...results(chosen, played, plain), summary(chosen, played, plain, ms), "", ...(found ? foundLines(found, stories, p.tests, plain) : [])].join("\n");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Ctrl+Why\n\n\`\`\`diff\n${text}\n\`\`\`\n\n`, "utf8");
  }
  return failing.length ? 1 : 0;
}

function asJson(tests: Test[], p: Played, s: ReturnType<typeof count>, f: Found | undefined, stories: Map<Cause, Story>): object {
  const name = (n: number): string => tests.find((t) => t.n === n)?.r.request || String(n);
  const told = (t: Story["before"]): unknown => t && { commit: t.commit.sha, title: t.title, author: t.commit.author, at: t.commit.at, pr: t.pr, url: t.url, quote: t.quote?.text || t.words };
  return {
    ok: !s.changed && !s.asks, ...s,
    requests: tests.map((t) => { const r = p.results.get(t.n), v = verdict(r, t); return { n: t.n, request: t.r.request, verdict: v, ...(v === "same" || v === "skipped" || !r ? {} : { differs: r.differs, calls: { missing: r.seen.missing, extra: r.seen.extra, changed: r.seen.changed, unknown: r.seen.unknown }, error: r.error }) }; }),
    causes: f?.causes.map((x) => ({
      requests: x.tests.map(name), uncommitted: x.commit || x.between ? undefined : true, commit: x.commit?.sha, title: x.commit?.subject, author: x.commit?.author, at: x.commit?.at,
      between: x.between?.map((m) => m.sha), proven: x.proven, lines: x.hunks.map((h) => ({ file: h.file, line: h.at, was: h.was, now: h.now, words: h.words })), why: told(stories.get(x)?.changed), whyBefore: told(stories.get(x)?.before), comment: stories.get(x)?.comment,
    })),
    outside: f?.outside.map((o) => ({ requests: o.tests.map(name), why: o.why, hints: o.hints })),
    searched: f && { commits: f.commits, runs: f.ran, ms: f.ms },
  };
}

export async function acceptCommand(args: string[], flags: Flags, c: Paint): Promise<number> {
  const p = project(), chosen = choose(p.tests, args);
  const played = await replay(p, flags, chosen, c);
  if (!played.ok && !played.results.size) { line(failure(played, p.cwd, c)); return 2; }
  const root = await repoRoot(p.cwd).catch(() => null);
  const clean = root ? !(await changedFiles(root)).length : false;
  const said = new Map(chosen.map((t) => [t.n, played.results.get(t.n) ? explain(played.results.get(t.n)!, 3) : []]));
  const res = await accept(p.cwd, p.dir, p.app, chosen, played.results, { commit: clean ? (await git(["rev-parse", "HEAD"], root!)).trim() : undefined, why: typeof flags.why === "string" ? flags.why : undefined, play: (x) => start(p, x) });
  for (const t of res.done) { line(`${c.teal("✓")} ${c.bold(t.r.request)}`); for (const l of said.get(t.n)!) line(`    ${l}`); }
  for (const x of res.cannot) line(`${c.coral("✗")} ${c.bold(x.test.r.request)}\n    ${x.why}`);
  if (!res.done.length && !res.cannot.length) line("Nothing to accept: every answer is the recorded one.");
  else if (res.done.length) line(c.dim(`\nCommit ${rel(p.dir)} together with your change.${flags.why ? "" : ' Next time, say why: ctrlwhy accept --why "…"'}`));
  return res.cannot.length ? 1 : 0;
}

export const isRequest = (s: string): boolean => /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i.test(s);

/** `ctrlwhy why "POST /orders" total`: since when, by whom and why is that the answer? */
export async function whyAnswerCommand(args: string[], flags: Flags, c: Paint): Promise<number> {
  const p = project();
  const all = choose(p.tests, [args[0]]).filter((x) => !x.r.skip);
  let t = all[0];
  if (!t) throw new Error(`${args[0]} can't be replayed.`);
  // The same request was recorded more than once: the one whose answer changed is the interesting one.
  if (all.length > 1) { const now = await replay(p, flags, all, c); t = all.find((x) => ["changed", "asks"].includes(verdict(now.results.get(x.n), x))) || t; }
  const root = await repoRoot(p.cwd);
  const st = status();
  try {
    const field = args[1]?.replace(/^body\./, "");
    const none: Played = { results: new Map(), ok: false, output: "", ms: 0 };
    const b = await blameAnswer({ root, cwd: p.cwd, dir: p.dir, app: p.app, tests: p.tests, now: none, failing: [t.n], budget: Number(flags.budget) * 1000 || undefined, onStep: (x) => st.say(`Looking for the commit… ${x}`) }, t.n, field);
    let story: Story | undefined;
    if (b.cause) story = await tell(await Memory.open(root, { github: flags["no-github"] ? "off" : undefined }), b.cause).catch(() => undefined);
    st.end();
    if (flags.json) line(JSON.stringify(b, (k, v: unknown) => (v instanceof Map ? undefined : v), 2));
    else for (const l of blamed(b, t, field, story, c)) line(l);
    return 0;
  } finally { st.end(); }
}

/** `ctrlwhy blame "POST /orders"`: the whole answer, with the commit next to every field. */
export async function blameCommand(args: string[], flags: Flags, c: Paint): Promise<number> {
  if (!args[0]) throw new Error('Say which request: ctrlwhy blame "POST /orders"');
  if (args[1]) return whyAnswerCommand(args, flags, c);
  const p = project(), all = choose(p.tests, [args[0]]).filter((x) => !x.r.skip);
  if (!all.length) throw new Error(`${args[0]} can't be replayed.`);
  const now = await replay(p, flags, all, c);
  // The same request was recorded more than once: the one whose answer changed is the interesting one.
  const t = all.find((x) => ["changed", "asks"].includes(verdict(now.results.get(x.n), x))) || all[0];
  const st = status();
  try {
    const a = await annotate({ root: await repoRoot(p.cwd), cwd: p.cwd, dir: p.dir, app: p.app, tests: p.tests, now, failing: [t.n], budget: Number(flags.budget) * 1000 || undefined, onStep: (x) => st.say(`Asking older commits… ${x}`) }, t);
    st.end();
    const field = (f: typeof a.status): unknown => ({ value: f.value, commit: f.commit?.sha, title: f.commit?.subject, author: f.commit?.author, at: f.commit?.at, uncommitted: f.commit ? undefined : true, earlier: f.earlier || undefined, before: f.before, madeUp: f.made });
    if (flags.json) line(JSON.stringify({ request: t.r.request, status: field(a.status), fields: Object.fromEntries(a.fields.map((f) => [nameOf(f.at), field(f)])), searched: { commits: a.searched, runs: a.ran, ms: a.ms } }, null, 2));
    else for (const l of annotated(a, now.results.get(t.n)?.answer?.body as Json | undefined, t, c)) line(l);
    return 0;
  } finally { st.end(); }
}

/** `ctrlwhy demo`: a shop to look at and to break, before recording an app of your own. */
export async function demoCommand(c: Paint): Promise<number> {
  const dir = await makeDemo();
  process.chdir(dir);
  line(`A small shop in ${dir}`);
  line(c.dim("Three people, 15 commits, and 5 requests that were recorded while it was talking to Postgres.\nPostgres is not needed any more: what it said is in .ctrlwhy, next to the code.\n"));
  line(`${c.dim("$")} ${c.bold("ctrlwhy test")}\n`);
  const code = await testCommand([], { "no-github": true }, c);
  line(`\n${c.dim("$")} ${c.bold('ctrlwhy blame "POST /orders"')}\n`);
  await blameCommand(["POST /orders"], { "no-github": true }, c);
  line(`\n${c.bold("Now break it yourself")}\n  cd ${dir}\n  ${c.dim("change something in server.js, then")}\n  npx ctrlwhy test\n\n${c.bold("Your own app")}\n  npx ctrlwhy record npm start`);
  return code === 1 ? 0 : code;
}
