// What people see in the terminal, on a pull request and in CI reports.
import type { CommitMeta } from "../core/git";
import { ago, clip } from "../core/util";
import type { Blamed, Cause, Found, Hunk } from "./culprit";
import type { Played } from "./run";
import type { Test } from "./store";
import type { Story, Told } from "./story";
import { calls, count, explain, show, verdict } from "./test";

export interface Paint { teal(s: string): string; coral(s: string): string; dim(s: string): string; bold(s: string): string }
export const plain: Paint = { teal: (x) => x, coral: (x) => x, dim: (x) => x, bold: (x) => x };
export const plural = (n: number, one: string, many = one + "s"): string => `${n} ${n === 1 ? one : many}`;
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

export function results(tests: Test[], p: Played, c: Paint): string[] {
  const out: string[] = [];
  for (const t of tests) {
    const r = p.results.get(t.n), v = verdict(r, t);
    if (v === "changed" || v === "asks") {
      out.push(`${c.coral("✗")} ${c.bold(t.r.request)}`, ...(r ? explain(r) : [p.why || "It was not tried."]).map((l) => `    ${l}`), "");
    } else if (v === "reads") {
      out.push(`${c.coral("~")} ${t.r.request} ${c.dim("asks differently. With the recorded data the answer is the same.")}`, ...calls(r!.seen).map((l) => c.dim(`    ${l}`)), "");
    }
  }
  return out;
}

export function summary(tests: Test[], p: Played, c: Paint, ms: number): string {
  const s = count(tests, p.results);
  const bits = [s.same ? `${s.same} the same` : "", s.reads ? `${s.reads} asking differently` : "", s.changed ? c.coral(`${s.changed} changed`) : "", s.asks ? c.coral(`${s.asks} not recorded`) : "", s.skipped ? `${s.skipped} skipped` : ""].filter(Boolean);
  const mark = s.changed || s.asks ? "" : c.teal("✓ ");
  return `${mark}${plural(tests.length, "request")}: ${bits.join(", ")}${c.dim(`   ${secs(ms)}, no database`)}`;
}

const who = (m: CommitMeta, pr?: number): string => `${m.author}, ${ago(m.at)}${pr ? `, #${pr}` : ""}`;

function lines(h: Hunk, c: Paint, max = 6): string[] {
  const out = [`  ${c.bold(`${h.file}:${Math.max(1, h.at)}`)}${h.whole ? c.dim(h.whole === "added" ? "  new file" : "  deleted") : ""}`];
  const pad = Math.min(...[...h.was, ...h.now].filter((x) => x.trim()).map((x) => x.match(/^\s*/)![0].length), 40);
  // One long line for another: start shortly before the place where they part.
  let from = 0;
  const [x, y] = [h.was[0] ?? "", h.now[0] ?? ""];
  if (h.was.length === 1 && h.now.length === 1 && Math.max(x.length, y.length) - pad > 140) { while (from < x.length && x[from] === y[from]) from++; from = Math.max(0, from - pad - 50); if (from < 20) from = 0; }
  const put = (l: string[], sign: string, paint: (s: string) => string): void => {
    for (const z of l.slice(0, max)) { const t = z.slice(pad + from); out.push(paint(`  ${sign} ${from ? "…" : ""}${t.length > 140 ? t.slice(0, 139) + "…" : t}`)); }
    if (l.length > max) out.push(c.dim(`    … ${l.length - max} more lines`));
  };
  put(h.was, "-", c.coral);
  put(h.now, "+", c.teal);
  return out;
}

function quote(t: Told, c: Paint): string[] {
  const words = (t.quote?.text || t.words || "").replace(/\s+/g, " ").trim();
  return words ? [`  ${c.dim("“")}${clip(words, 320)}${c.dim("”")}`] : [];
}

/** What this change, and no earlier one, made different: "it is 54.56 again". `field` is what was asked about, if anything. */
function again(x: Cause, field?: { name: string; before: unknown }): string {
  const short = (v: unknown): boolean => show(v).length < 60;
  if (field) return field.before === undefined ? `the answer has no ${field.name} again` : short(field.before) ? `it is ${show(field.before)} again` : "the old answer is back";
  const n = x.tests[0], now = x.results.get(n)?.differs || [], old = x.earlier?.get(n)?.differs || [];
  const d = now.find((y) => !old.some((z) => z.at === y.at && JSON.stringify(z.now) === JSON.stringify(y.now)));
  if (!d) return now.length ? "the old answer is back" : "it does what it did before";
  const was = old.find((z) => z.at === d.at)?.now ?? d.was;
  return was !== undefined && short(was) ? `it is ${show(was)} again` : "the old answer is back";
}

export function cause(x: Cause, story: Story | undefined, tests: Test[], c: Paint, field?: { name: string; before: unknown }): string[] {
  const names = x.tests.map((n) => tests.find((t) => t.n === n)!.r.request);
  const what = names.length === 1 ? names[0] : names.length === 2 ? names.join(" and ") : `${names[0]} and ${names.length - 1} more`;
  if (x.between) return [
    `${c.bold(what)} changed in one of these commits. The ones in between don't start with the packages installed now:`,
    ...x.between.slice(0, 6).map((m) => `  ${c.teal(m.sha.slice(0, 7))} ${m.subject} ${c.dim(who(m))}`), ...(x.between.length > 6 ? [c.dim(`  … and ${x.between.length - 6} more`)] : []),
  ];
  const out: string[] = [];
  if (x.commit) out.push(`${c.bold(what)} changed in ${c.teal(x.commit.sha.slice(0, 7))} ${c.bold(story?.changed?.title || x.commit.subject)}`, `  ${c.dim(who(x.commit, story?.changed?.pr ?? x.commit.prs[0]))}`);
  else out.push(`${c.bold(what)} changed by ${c.bold("your uncommitted changes")}`);
  if (story?.changed) out.push(...quote(story.changed, c));
  if (x.hunks.length) out.push("", ...x.hunks.slice(0, 4).flatMap((h) => lines(h, c)), ...(x.hunks.length > 4 ? [c.dim(`  … and ${x.hunks.length - 4} more places`)] : []));
  if (x.proven) {
    const one = x.hunks.length === 1 && x.hunks[0].was.length <= 1 && x.hunks[0].now.length <= 1;
    const [x0, x1] = x.hunks[0].words || ["", ""];
    const it = x.hunks.length === 1 && x0 && x1 ? `${c.bold(x0)} back in place of ${c.bold(x1)}` : x.hunks.length === 1 && (x0 || x1) ? (x0 ? `${c.bold(x0)} put back` : `${c.bold(x1)} taken out`) : one ? (x.hunks[0].was.length ? "this line put back" : "this line taken out") : x.hunks.length === 1 ? "this change undone" : "these changes undone";
    out.push("", `  ${c.teal("✓")} With only ${it}, ${again(x, field)}. ${c.dim("Checked by running it.")}`);
  }
  // Somebody looked at this answer before and said what for.
  const agreed = x.tests.flatMap((n) => tests.find((t) => t.n === n)!.r.accepted || []).filter((a) => a.why).pop();
  const b = story?.before && story.before.commit.sha !== x.commit?.sha ? story.before : undefined, note = story?.comment;
  if (b || note) {
    out.push("", `  ${c.bold("Why it was that way:")}${b ? ` ${c.teal(b.commit.sha.slice(0, 7))} ${b.title} ${c.dim(who(b.commit, b.pr))}` : ""}`, ...(b ? quote(b, c) : []));
    if (note) out.push(`  ${c.dim("“")}${clip(note.text, 320)}${c.dim(`”  comment in ${note.file}:${note.line}`)}`);
    else if (!b!.quote && !b!.words && !agreed) out.push(c.dim("  Nobody wrote down a reason."));
  }
  if (agreed) out.push("", `  ${c.bold("The recorded answer was accepted")} ${c.dim(ago(agreed.at))}`, `  ${c.dim("“")}${clip(agreed.why!, 320)}${c.dim("”")}`);
  return out;
}

export function foundLines(f: Found, stories: Map<Cause, Story>, tests: Test[], c: Paint): string[] {
  const out: string[] = [];
  for (const x of f.causes) out.push(...cause(x, stories.get(x), tests, c), "");
  for (const o of f.outside) {
    const names = o.tests.map((n) => tests.find((t) => t.n === n)!.r.request);
    out.push(`${c.bold(names.slice(0, 2).join(" and ") + (names.length > 2 ? ` and ${names.length - 2} more` : ""))}: ${o.why}`, ...o.hints.map((h) => `  ${h}`), "");
  }
  out.push(c.dim(`${plural(f.commits, "commit")} searched in ${plural(f.ran, "run")}, ${secs(f.ms)}. Your folder was not touched.`));
  return out;
}

export function blamed(b: Blamed, t: Test, field: string | undefined, story: Story | undefined, c: Paint): string[] {
  const it = field ? `${t.r.request} ${field}` : t.r.request;
  const out = [`${c.bold(it)} is ${show(b.value)}`, ""];
  if (b.cause) {
    if (b.before !== undefined && b.before !== b.value) out.push(`It was ${show(b.before)} before.`, "");
    out.push(...cause(b.cause, story, [t], c, field ? { name: field, before: b.before } : undefined));
  } else if (b.stopped) out.push(`It has been since at least ${c.teal(b.first!.sha.slice(0, 7))} ${b.first!.subject} ${c.dim(who(b.first!))}.`, c.dim(`Older commits don't start with the packages installed now: ${b.stopped.why}`));
  else out.push(`It has been since the first commit, ${c.teal(b.first!.sha.slice(0, 7))} ${b.first!.subject} ${c.dim(who(b.first!))}.`);
  out.push("", c.dim(`${plural(b.searched, "commit")} searched in ${plural(b.ran, "run")}, ${secs(b.ms)}.`));
  return out;
}

// Request names and explanations can contain markup or characters XML 1.0 cannot represent.
function xml(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/gu, "�")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

type JUnitRun = { played: Played; failing: number[]; found?: Found; stories: Map<Cause, Story>; notes?: Map<number, string> } | { error: string };

export function junit(tests: Test[], run: JUnitRun): string {
  const failed = new Set("error" in run ? [] : run.failing);
  let skipped = 0, errors = 0;
  const cases = tests.map((t) => {
    // CI tools merge cases with identical names. A route can have several recordings.
    const tag = `  <testcase classname="ctrlwhy" name="${xml(t.r.request)} (#${t.n})"`;
    if (t.r.skip) {
      skipped++;
      return `${tag}><skipped message="${xml(t.r.skip)}"/></testcase>`;
    }
    if ("error" in run) {
      errors++;
      return `${tag}><error message="Replay failed">${xml(run.error)}</error></testcase>`;
    }
    const note = run.notes?.get(t.n);
    if (!failed.has(t.n)) return note ? `${tag}><system-out>${xml(note)}</system-out></testcase>` : `${tag}/>`;
    const detail = results([t], run.played, plain);
    const message = detail[1]?.trim() || detail[0];
    if (run.found) {
      const causes = run.found.causes.filter((x) => x.tests.includes(t.n));
      const outside = run.found.outside.filter((x) => x.tests.includes(t.n));
      if (causes.length || outside.length) detail.push(...foundLines({ ...run.found, causes, outside }, run.stories, tests, plain));
    }
    return `${tag}><failure message="${xml(message)}">${xml(detail.join("\n").trimEnd())}</failure></testcase>`;
  });
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="Ctrl+Why" tests="${tests.length}" failures="${failed.size}" errors="${errors}" skipped="${skipped}">`,
    ...cases, "</testsuite>"].join("\n");
}

/** GitHub shows these on the changed lines of a pull request. */
export function annotations(f: Found, stories: Map<Cause, Story>, tests: Test[]): string[] {
  const esc = (s: string): string => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return f.causes.flatMap((x) => x.hunks.slice(0, 3).map((h) => {
    const t = tests.find((y) => y.n === x.tests[0])!, r = x.results.get(t.n)!, b = stories.get(x)?.before, note = stories.get(x)?.comment;
    const text = [`${t.r.request}: ${explain(r, 2).join("; ")}`, x.tests.length > 1 ? `${x.tests.length} recorded requests changed.` : "", b?.quote || b?.words ? `Why it was that way: "${clip((b.quote?.text || b.words)!.replace(/\s+/g, " "), 200)}" (${b.commit.author}, ${b.commit.sha.slice(0, 7)})` : "", note ? `The comment there said: "${clip(note.text, 200)}" (${note.file}:${note.line})` : ""].filter(Boolean).join("\n");
    return `::error file=${h.file},line=${Math.max(1, h.at)},title=${esc("This line changes an answer").replace(/,/g, "%2C")}::${esc(text)}`;
  }));
}
