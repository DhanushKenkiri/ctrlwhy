// Checks a change against what the repository has decided: bringing back code or a dependency that a decision
// removed on purpose, breaking an accepted rule, or touching code that a decision asked later changes to respect.
// Works on the working tree, on staged changes (pre-commit), or on a whole branch against its base (pull requests).
import * as G from "./git";
import type { Memory } from "./memory";
import { explainedComebacks, gone, saidOf } from "./packages";
import type { Decision, Rule } from "./types";
import { clip, matchesAny } from "./util";

export interface Finding {
  level: "block" | "warn" | "info";
  file: string;
  line?: string;        // the offending text
  lineNo?: number;      // where it is in the new version of the file
  message: string;
  decision?: Decision;
  rule?: Rule;
}

export interface CheckOptions {
  diff?: string; staged?: boolean; base?: string;
  /** For an edit that is not made yet: the one file in `diff`, as it is now and as the edit will leave it. */
  edit?: { before: string[]; after: string[] };
}
export interface CheckReport { findings: Finding[]; files: number; base?: string }

const SIGNIFICANT = (l: string) => {
  const t = l.trim();
  return t.length >= 18 && !/^(?:[{}()[\];,]+|import .* from .*|from \S+ import .*|#include .*|\/\/.*|#.*|\*.*|<\/?\w+>|return;?|else\s*\{?|\}\s*else\s*\{?|end|pass|break;?|continue;?)$/.test(t);
};
// Compare code the way a formatter would leave it: spacing, quote style and trailing ; or , do not matter.
const norm = (l: string) => l.trim().replace(/\s+/g, " ").replace(/[;,]+$/, "").replace(/'/g, '"').replace(/\s*([(){}[\],:])\s*/g, "$1");
const MANIFEST = /(?:^|\/)(?:package\.json|requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|Gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|[^/]+\.csproj|pubspec\.yaml|[^/]+\.versions\.toml|Directory\.Packages\.props|Package\.swift|mix\.exs|environment\.ya?ml)$/;
const NUGET = /(?:\.csproj|(?:^|\/)Directory\.Packages\.props)$/;
const MAVEN = /(?:^|\/)pom\.xml$/;
const CONDA = /(?:^|\/)environment\.ya?ml$/;

/** The dependency a manifest line names, if it names one. */
function depName(line: string, file: string): string | null {
  const t = line.trim();
  // Dart and Flutter: `name: ^1.2.0`, quoted or not, one level in. Deeper lines are settings (a git ref, a font weight), and
  // `sdk` and `flutter` are constraints, not packages.
  if (/(?:^|\/)pubspec\.yaml$/.test(file)) {
    const m = line.match(/^ {2}([a-z_][a-z0-9_]*)\s*:\s*["']?(?:[\^<>=]*\s*\d+\.\d|any\b)/);
    return m && m[1] !== "sdk" && m[1] !== "flutter" ? m[1] : null;
  }
  // Gradle version catalog: `alias = { module = "g:a", ... }`, `{ group = "g", name = "a", ... }` or `alias = "g:a:v"`.
  if (/\.versions\.toml$/.test(file)) {
    const alias = String.raw`^[A-Za-z][\w.-]*\s*=\s*`;
    const short = t.match(new RegExp(alias + String.raw`["']([\w.-]+:[\w.-]+):[^"'\s]+["']`));
    if (short) return short[1];
    const mod = t.match(new RegExp(alias + String.raw`\{[^}]*\bmodule\s*=\s*["']([\w.-]+:[\w.-]+)["']`));
    if (mod) return mod[1];
    const gn = t.match(new RegExp(alias + String.raw`\{[^}]*\bgroup\s*=\s*["']([\w.-]+)["']\s*,\s*name\s*=\s*["']([\w.-]+)["']`));
    return gn ? `${gn[1]}:${gn[2]}` : null;
  }
  // Swift: `.package(url: ".../swift-nio.git", from: "2.0.0")` names the package after the last URL segment.
  if (/(?:^|\/)Package\.swift$/.test(file)) return t.match(/^\.package\(\s*(?:name\s*:\s*"[^"]*"\s*,\s*)?url\s*:\s*"[^"]*?\/([\w.-]+?)(?:\.git)?\/?"/)?.[1] || null;
  // Elixir: `{:jason, "~> 1.4"}` or `{:phoenix, github: "..."}`; the atom is the package. A long entry goes on in the next line.
  if (/(?:^|\/)mix\.exs$/.test(file)) return t.match(/^\{:([a-z][a-z0-9_]*)\s*,\s*(?:"|[a-z_]+:|\[|$)/)?.[1] || null;
  // NuGet: an Include attribute adds a PackageReference (or a central PackageVersion); Update does not.
  if (NUGET.test(file)) return t.match(/^<Package(?:Reference|Version)\s+(?:[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*')\s+)*Include\s*=\s*(["'])([\w.-]+)\1/)?.[2] || null;
  if (/\.gradle(?:\.kts)?$/.test(file)) {
    // implementation 'group:artifact:version', whatever the configuration is called, also inside platform(...).
    const s = t.match(/^[A-Za-z_][\w.]*\s*\(?\s*(?:(?:platform|enforcedPlatform|testFixtures)\s*\(\s*)?["']([\w.-]+:[\w.-]+)(?::[^"'\s]*)?["']/);
    if (s) return s[1];
    // group: 'g', name: 'a' (Groovy) or group = "g", name = "a" (Kotlin).
    const m = t.match(/\bgroup\s*[:=]\s*["']([\w.-]+)["']\s*,\s*name\s*[:=]\s*["']([\w.-]+)["']/);
    return m ? `${m[1]}:${m[2]}` : null;
  }
  return (t.match(/^"(@?[\w./-]+)"\s*:\s*"[~^<>=*\d]/) || t.match(/^([A-Za-z0-9_.-]+)\s*(?:==|>=|~=|<=|>|<|\[)/) || t.match(/^(?:require\s+)?([\w./-]+)\s+v\d/) || t.match(/^([\w-]+)\s*=\s*["{]/) || t.match(/^gem\s+["']([\w-]+)["']/))?.[1] || null;
}

interface Dependency { key: string; name: string; lineNo: number }

/** Only dependency tables name packages. In particular, [[source]] has a name of its own. */
function pipfileDependencies(lines: string[]): Dependency[] {
  const dependencies: Dependency[] = [];
  let inPackages = false;
  for (const [i, line] of lines.entries()) {
    if (/^\s*\[/.test(line)) inPackages = /^\s*\[\s*(?:dev-)?packages\s*\]\s*(?:#.*)?$/.test(line);
    if (!inPackages) continue;
    const name = line.match(/^\s*(["']?)([\w.-]+)\1\s*=/)?.[2];
    if (name) dependencies.push({ key: name, name, lineNo: i + 1 });
  }
  return dependencies;
}

function sectionReader(file: string) {
  if (/(?:^|\/)Pipfile$/.test(file)) return pipfileDependencies;
  if (CONDA.test(file)) return condaDependencies;
}

/** Read Conda dependencies from environment.yml, leaving channels and section keys out. */
function condaDependencies(lines: string[]): Dependency[] {
  const dependencies: Dependency[] = [];
  let inDependencies = false;
  for (const [i, line] of lines.entries()) {
    const section = line.match(/^([A-Za-z_][\w-]*)\s*:/);
    if (section) inDependencies = section[1] === "dependencies";
    if (!inDependencies) continue;
    const value = line.match(/^\s*-\s+(.+)$/)?.[1].replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2").replace(/^[^:\s]+::/, "");
    // `pip:`, pip options (`-r dev.txt`, `-e .`), paths and addresses name no package; `name @ address` does.
    const name = value?.match(/^(\w[\w.-]*)(?=$|[\s=<>!~@;[])/)?.[1];
    if (name) dependencies.push({ key: name, name, lineNo: i + 1 });
  }
  return dependencies;
}

/** Read complete Maven dependency blocks so group and artifact identify a library together. */
function mavenDependencies(lines: string[], addedAt?: ReadonlySet<number>): Dependency[] {
  // Blank comments without changing their offsets or line count.
  const text = lines.join("\n").replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, " "));
  const dependencies: Dependency[] = [];
  for (const block of text.matchAll(/<dependency\s*>([\s\S]*?)<\/dependency\s*>/g)) {
    const group = block[1].match(/<groupId>\s*([\w.-]+)\s*<\/groupId>/);
    const artifact = block[1].match(/<artifactId>\s*([\w.-]+)\s*<\/artifactId>/);
    if (!group || !artifact) continue;
    const offset = block.index! + block[0].indexOf(">") + 1;
    const artifactLine = text.slice(0, offset + artifact.index!).split("\n").length;
    const groupLine = text.slice(0, offset + group.index!).split("\n").length;
    const lineNo = addedAt?.has(groupLine) && !addedAt.has(artifactLine) ? groupLine : artifactLine;
    dependencies.push({ key: `${group[1]}:${artifact[1]}`, name: artifact[1], lineNo });
  }
  return dependencies;
}

/** The lines a coding agent's edit would add, from the tool's own input (Edit, MultiEdit, Write, NotebookEdit). */
export function linesAddedByEdit(tool: string, input: Record<string, unknown>, current: string | null): string[] {
  const lines = (s: unknown) => (typeof s === "string" ? s.split(/\r?\n/) : []);
  const pairs: Array<[unknown, unknown]> = tool === "MultiEdit" && Array.isArray(input.edits)
    ? (input.edits as Array<Record<string, unknown>>).map((e) => [e.old_string, e.new_string])
    : tool === "Edit" ? [[input.old_string, input.new_string]] : [];
  if (pairs.length) return pairs.flatMap(([o, n]) => { const before = new Set(lines(o).map((l) => l.trim())); return lines(n).filter((l) => !before.has(l.trim())); });
  const whole = tool === "Write" ? input.content : tool === "NotebookEdit" ? input.new_source : undefined;
  const before = new Set(lines(current).map((l) => l.trim()));
  return lines(whole).filter((l) => !before.has(l.trim()));
}

/** The file as a coding agent's edit will leave it, or null when the edit names text that is not there. */
export function textAfterEdit(tool: string, input: Record<string, unknown>, current: string | null): string | null {
  const text = (s: unknown) => (typeof s === "string" ? s.replace(/\r\n/g, "\n") : null);
  if (tool === "Write") return text(input.content);
  const edits = tool === "MultiEdit" && Array.isArray(input.edits) ? (input.edits as Array<Record<string, unknown>>) : tool === "Edit" ? [input] : [];
  let after = text(current ?? "")!;
  for (const e of edits) {
    const old = text(e.old_string), now = text(e.new_string);
    if (old === null || now === null || !after.includes(old)) return null;
    after = e.replace_all && old ? after.split(old).join(now) : after.replace(old, () => now);
  }
  return edits.length ? after : null;
}

/**
 * Checks an edit before a coding agent makes it. Returns the most serious conflict (a broken team rule, or code or a
 * dependency that a decision removed coming back), or null. Notes about earlier decisions are left to the briefing.
 * Give the file before and after the edit too: in a Pipfile, a pom.xml or an environment.yml, an added line only names a
 * package because of the lines around it.
 */
export async function checkEdit(mem: Memory, rel: string, added: string[], edit?: CheckOptions["edit"]): Promise<Finding | null> {
  const body = added.filter((l) => l.trim());
  if (!body.length) return null;
  // This synthetic diff has no source positions; without `edit`, Maven can only identify complete declarations in it.
  const diff = [`diff --git a/${rel} b/${rel}`, `--- a/${rel}`, `+++ b/${rel}`, `@@ -1,0 +1,${body.length} @@`, ...body.map((l) => "+" + l)].join("\n");
  const r = await check(mem, { diff, edit });
  return r.findings.find((f) => f.level === "block") || r.findings.find((f) => f.level === "warn") || null;
}

// NuGet package IDs are case-insensitive; retain the manifest spelling in the finding.
function depKey(name: string | null, file: string): string | null {
  return name && NUGET.test(file) ? name.toLowerCase() : name;
}

/** The commit that took a dependency out of a manifest for the last time, if one did. */
async function removalOf(mem: Memory, ref: string, file: string, name: string): Promise<string | null> {
  const maven = MAVEN.test(file);
  const readSection = sectionReader(file);
  const text = file.endsWith(".json") ? `"${name}"` : name.split(":").pop()!;
  const shas = await G.touchedText(mem.root, ref, file, text, 5, NUGET.test(file));
  // A new group on the same artifact leaves its name in place, so look at the lines too. This comes second: a group is
  // often shared by many packages, and their changes would hide the one that matters.
  if (maven) shas.push(...await G.touchedText(mem.root, ref, file, name.replace(/\./g, "\\.").replace(":", "|"), 5, false, true));
  for (const sha of new Set(shas)) {
    if (maven) {
      const before = mavenDependencies(await G.linesAt(mem.root, `${sha}^`, file));
      const after = mavenDependencies(await G.linesAt(mem.root, sha, file));
      if (before.some(d => d.key === name) && !after.some(d => d.key === name)) return sha;
    } else if (readSection) {
      const before = readSection(await G.linesAt(mem.root, `${sha}^`, file));
      const after = readSection(await G.linesAt(mem.root, sha, file));
      if (before.some(d => d.key === name) && !after.some(d => d.key === name)) return sha;
    } else if ((await G.removedLines(mem.root, sha, file)).some((l) => depKey(depName(l, file), file) === depKey(name, file))) return sha;
  }
  return null;
}

export async function check(mem: Memory, o: CheckOptions = {}): Promise<CheckReport> {
  const diff = o.diff ?? (o.base ? await G.branchDiff(mem.root, o.base) : await G.workingDiff(mem.root, o.staged));
  const files = G.parseDiff(diff);
  const idx = mem.store.fileIndex();
  const ds = mem.store.decisions();
  const rules = mem.store.rules().filter((r) => r.status === "accepted");
  // A pull request's own commits are not "earlier decisions" for that same pull request.
  const own = new Set(o.base ? await G.shasSince(mem.root, o.base) : []);
  const earlier = (d: Decision) => !d.commits.length || d.commits.some((s) => !own.has(s));
  const findings: Finding[] = [];
  const removedCache = new Map<string, string[]>();
  const start = (o.base && await G.mergeBase(mem.root, o.base, "HEAD")) || "HEAD"; // the code before this change

  for (const f of files) {
    const at = (text: string): number | undefined => {
      const i = f.added.findIndex((l) => norm(l) === norm(text) || l.includes(text));
      return i >= 0 ? f.addedAt[i] : undefined;
    };
    const added = f.added.filter(SIGNIFICANT).map(norm);
    // 1. Accepted rules with a pattern the change must not contain.
    for (const r of rules) {
      if (!r.forbid || (r.paths.length && !matchesAny(f.path, r.paths))) continue;
      let re: RegExp;
      try { re = new RegExp(r.forbid); } catch { continue; }
      const i = f.added.findIndex((l) => re.test(l));
      if (i >= 0) findings.push({ level: "block", file: f.path, line: clip(f.added[i].trim(), 120), lineNo: f.addedAt[i], message: `Breaks a team rule: ${r.text}`, rule: r });
    }
    const decisions = (idx.decisions[f.path] || []).map((id) => ds[id]).filter((d) => d && earlier(d));
    // 2. Code that a decision removed on purpose, coming back.
    // Any decision that gave a reason and whose commits deleted lines from this file.
    const removers = decisions.filter((d) => !d.revertedBy && (d.why.length || d.constraints.length || d.rejected.length)).slice(0, 8);
    if (added.length) {
      const addedSet = new Set(added);
      for (const d of removers) {
        let removed: string[] = [];
        for (const sha of d.commits.filter((s) => !own.has(s)).slice(0, 4)) {
          const key = sha + "\n" + f.path;
          if (!removedCache.has(key)) removedCache.set(key, (await G.removedLines(mem.root, sha, f.path)).filter(SIGNIFICANT).map(norm));
          removed = removed.concat(removedCache.get(key)!);
        }
        const back = removed.filter((l) => addedSet.has(l));
        if (back.length >= 2 || back.some((l) => l.length >= 30)) {
          const reason = d.why[0] || d.constraints[0];
          // Show the most telling line as its author wrote it, not in the normalised form used to compare.
          const telling = back.reduce((a, b) => (b.length > a.length ? b : a));
          const i = f.added.findIndex((l) => norm(l) === telling);
          findings.push({ level: "warn", file: f.path, line: clip(i >= 0 ? f.added[i].trim() : telling, 120), lineNo: i >= 0 ? f.addedAt[i] : at(telling), decision: d,
            message: `Brings back code that "${d.title}" removed${reason ? `. Why it was removed: "${clip(reason.text, 220)}"` : ""}` });
        }
      }
    }
    // 3. A dependency that was taken out, added again. Git knows when it left, whatever the commit was called.
    if (MANIFEST.test(f.path)) {
      const before = await G.linesAt(mem.root, start, f.path);
      // An agent's edit adds only what is neither committed nor in the file already.
      const known = o.edit ? [before, o.edit.before] : [before];
      let had: Set<string | null>;
      let candidates: Dependency[];
      const maven = MAVEN.test(f.path);
      const readSection = maven ? mavenDependencies : sectionReader(f.path);
      if (readSection) {
        had = new Set(known.flatMap((lines) => readSection(lines)).map(d => d.key));
        if (o.edit) candidates = readSection(o.edit.after);
        else {
          // Section headers and XML tags give the added lines their meaning, so apply the diff before reading them.
          const removed = new Set(f.removedAt);
          const after = before.filter((_, i) => !removed.has(i + 1));
          for (const [i, line] of f.added.entries()) after.splice(f.addedAt[i] - 1, 0, line);
          const addedAt = new Set(f.addedAt);
          candidates = maven ? mavenDependencies(after, addedAt) : readSection(after).filter(d => addedAt.has(d.lineNo));
        }
      } else {
        had = new Set(known.flat().map(l => depKey(depName(l, f.path), f.path)));
        candidates = f.added.flatMap((line, i) => {
          const name = depName(line, f.path);
          return name ? [{ key: depKey(name, f.path)!, name, lineNo: f.addedAt[i] }] : [];
        });
      }
      for (const { key, name, lineNo } of candidates) {
        if (had.has(key)) continue; // new to the file, not a version bump or a move within it
        const sha = await removalOf(mem, start, f.path, maven ? key : name);
        if (!sha) continue;
        const d = mem.decisionForSha(sha);
        const c = mem.store.commits()[sha];
        const said = d && (d.why[0] || d.rejected[0] || d.constraints[0]);
        const by = d?.decidedBy.name || c?.author;
        findings.push({ level: said ? "warn" : "info", file: f.path, line: name, lineNo, decision: d,
          message: `Adds back ${name}, which "${d?.title || c?.subject || sha.slice(0, 7)}" removed${said ? `. Why: "${clip(said.text, 200)}"` : `${by ? ` (${by})` : ""}. No reason was written down`}` });
      }
    }
    // 4. A package taken out that was taken out before and had to come back.
    if (/(?:^|\/)package\.json$/.test(f.path)) {
      const names = (lines: string[]) => lines.map((l) => depName(l, f.path)).filter((n): n is string => n !== null);
      const removed = names(f.removed), stays = new Set(names(f.added));
      const before = removed.length ? names(await G.linesAt(mem.root, start, f.path)) : [];
      const count = (list: string[], n: string) => list.filter((x) => x === n).length;
      const out = [...new Set(removed)].filter((n) => !stays.has(n) && count(before, n) === count(removed, n));
      const past = out.length ? await explainedComebacks(mem, { ref: start, file: f.path }) : [];
      for (const name of out) {
        const steps = past.find((c) => c.name === name)?.steps;
        const [was, back] = steps?.slice(-2) || [];
        if (back?.what !== "back" || was?.what !== "removed") continue;
        const said = saidOf(back);
        findings.push({ level: "warn", file: f.path, line: name, decision: back.decision,
          message: `Removes ${name}, which was removed before ("${clip(was.decision?.title || was.subject, 90)}") and put back after ${gone(was.at, back.at)} by "${clip(back.decision?.title || back.subject, 90)}"${said ? `. Why it came back: "${clip(said, 220)}"` : ""}` });
      }
    }
    // 5. What earlier decisions asked of changes to this file.
    const asked = decisions.filter((d) => d.constraints.length && !d.revertedBy).slice(0, 2);
    for (const d of asked) findings.push({ level: "info", file: f.path, lineNo: f.addedAt[0], decision: d, message: `"${d.title}" asks: "${clip(d.constraints[0].text, 220)}"` });
    // 6. Recently reverted here.
    const reverts = (idx.reverts[f.path] || []).filter((s) => !own.has(s)).map((s) => mem.store.commits()[s]).filter((c) => c && Date.now() - new Date(c.at).getTime() < 120 * 86_400_000);
    if (reverts.length) findings.push({ level: "info", file: f.path, message: `Changes here were reverted recently: "${reverts[0].subject}"` });
  }
  const order = { block: 0, warn: 1, info: 2 };
  return { findings: findings.sort((a, b) => order[a.level] - order[b.level]), files: files.length, base: o.base };
}

export function renderCheck(r: CheckReport): string {
  const what = r.base ? ` since ${r.base}` : "";
  if (!r.files) return `No changes to check${what}.`;
  if (!r.findings.length) return `Checked ${r.files} changed file${r.files > 1 ? "s" : ""}${what}: nothing conflicts with recorded decisions or rules.`;
  const icon = { block: "✖", warn: "⚠", info: "•" };
  return [`## Checked ${r.files} changed file${r.files > 1 ? "s" : ""}${what}`, ...r.findings.map((f) => `${icon[f.level]} ${f.file}${f.lineNo ? `:${f.lineNo}` : ""}${f.line ? ` (\`${f.line}\`)` : ""}: ${f.message}${f.decision?.url ? ` ${f.decision.url}` : ""}`)].join("\n");
}

/** GitHub Actions workflow commands: each finding becomes an annotation on the pull request's changed line. */
export function renderGitHub(r: CheckReport): string {
  const data = (s: string) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  const prop = (s: string) => data(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
  const kind = { block: "error", warn: "warning", info: "notice" };
  return r.findings.map((f) => `::${kind[f.level]} file=${prop(f.file)}${f.lineNo ? `,line=${f.lineNo}` : ""},title=${prop(f.level === "info" ? "Ctrl+Why: an earlier decision" : "Ctrl+Why: conflicts with a decision")}::${data(f.message + (f.decision?.url ? ` (${f.decision.url})` : ""))}`).join("\n");
}
