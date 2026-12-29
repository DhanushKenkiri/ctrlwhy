// Packages that were taken out of a manifest and later put back. Someone who thinks a package is unused is often
// not the first to think so. This reads the main line of history only, so work on a branch that never landed is left out.
import * as G from "./git";
import type { Memory } from "./memory";
import type { Decision } from "./types";
import { clip, day } from "./util";

export interface PackageStep { what: "removed" | "back"; sha: string; at: string; author: string; subject: string; decision?: Decision }
export interface Comeback { file: string; name: string; here: boolean; steps: PackageStep[] }

const DAY = 86_400_000;
const SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
export interface Version { sha: string; at: string; author: string; subject: string; deps: Set<string> }
const FILES = [":(glob)**/package.json", ":(glob)**/Cargo.toml", ":(glob)**/requirements.txt"];
const manifest = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const OURS = (file: string) => !/(?:^|\/)node_modules\//.test(file);

// Extract crate keys, not TOML values. Keep statements together across arrays, tables and
// multiline strings so metadata that looks like a dependency declaration cannot become one.
function tomlStatements(text: string): string[] | null {
  const statements: string[] = [], stack: string[] = [];
  let line = "", quote = "";
  const flush = () => { if (line.trim()) statements.push(line.trim()); line = ""; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (quote.startsWith('"') && c === "\\") {
        line += c + (text[++i] || "");
      } else if (text.startsWith(quote, i)) {
        line += quote;
        i += quote.length - 1;
        // TOML multiline strings may have one or two quote characters at their end.
        if (quote.length === 3) {
          for (let j = 0; j < 2 && text[i + 1] === c; j++) line += text[++i];
        }
        quote = "";
      } else {
        if (c === "\n" && quote.length === 1) return null;
        line += c;
      }
    } else if (c === '"' || c === "'") {
      quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      line += quote;
      i += quote.length - 1;
    } else if (c === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "\n" && !stack.length) {
      flush();
    } else {
      if (c === "[" || c === "{") stack.push(c === "[" ? "]" : "}");
      if ((c === "]" || c === "}") && stack.pop() !== c) return null;
      line += c;
    }
  }
  if (quote || stack.length) return null;
  flush();
  return statements;
}

const TOML_KEY = /[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*'/g;
const KEY_PATH = new RegExp(`^(?:${TOML_KEY.source})(?:\\s*\\.\\s*(?:${TOML_KEY.source}))*$`);
const ASSIGNMENT = new RegExp(`^((?:${TOML_KEY.source})(?:\\s*\\.\\s*(?:${TOML_KEY.source}))*)\\s*=\\s*\\S[\\s\\S]*$`);

function tomlKeys(text: string): string[] | null {
  if (!KEY_PATH.test(text)) return null;
  try {
    return (text.match(TOML_KEY) || []).map(key => key.startsWith('"') ? JSON.parse(key) as string
      : key.startsWith("'") ? key.slice(1, -1) : key);
  } catch { return null; }
}

const CARGO_DEPS = /^(?:dependencies|dev[-_]dependencies|build[-_]dependencies)$/;

// The package identity is its manifest key (as in package.json), not its version or settings.
// Recognise ordinary, workspace and target-specific tables, including [dependencies.foo].
// This is a dependency reader, not a full TOML parser; skip unsupported whole-table assignments.
function cargoPackages(text: string): Set<string> | null {
  const statements = tomlStatements(text);
  if (!statements) return null;
  const deps = new Set<string>();
  let table: string[] = [];
  const read = (keys: string[], header: boolean) => {
    const prefix = CARGO_DEPS.test(keys[0] || "") ? 1
      : keys[0] === "workspace" && keys[1] === "dependencies" ? 2
      : keys[0] === "target" && CARGO_DEPS.test(keys[2] || "") ? 3 : 0;
    // A whole inline workspace or target table could itself contain dependencies.
    if (!prefix) return header || !(
      (keys[0] === "workspace" && keys.length === 1)
      || (keys[0] === "target" && keys.length <= 2)
    );
    if (keys.length === prefix) return header; // a table is fine; an inline whole dependency map is not read
    const name = keys[prefix];
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return false;
    deps.add(name);
    return true;
  };
  for (const statement of statements) {
    if (statement.startsWith("[")) {
      const array = statement.startsWith("[[");
      if (!statement.endsWith(array ? "]]" : "]")) return null;
      const keys = tomlKeys(statement.slice(array ? 2 : 1, array ? -2 : -1).trim());
      if (!keys) return null;
      table = array ? [""] : keys; // [[bin]] and other array tables are not dependency sections
      if (!read(table, true)) return null;
    } else {
      const assignment = statement.match(ASSIGNMENT);
      const keys = assignment && tomlKeys(assignment[1]);
      if (!keys || !read([...table, ...keys], false)) return null;
    }
  }
  return deps;
}

// Only named requirements identify a distribution. Do not follow includes, paths or bare URLs.
function requirements(text: string): Set<string> {
  const deps = new Set<string>();
  const lines = text.replace(/^[ \t]*#.*$/gm, "").replace(/\\\r?\n/g, "");
  for (const line of lines.split("\n")) {
    const spec = line.trim().split(/\s+(?:#|--)/, 1)[0];
    const name = spec.match(/^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?=\s*(?:$|\[|@|;|\(|[<>]|[=~!]=))/)?.[1];
    if (name === spec && /\.(?:whl|zip|tgz|tbz|txz|tlz|tar(?:\.(?:gz|bz2|xz|lz|lzma))?)$/i.test(name)) continue;
    if (name) deps.add(name.toLowerCase().replace(/[-_.]+/g, "-"));
  }
  return deps;
}

export function packagesIn(text: string | undefined, file = "package.json"): Set<string> | null {
  if (text === undefined) return null;
  const content = text.replace(/^\uFEFF/, "");
  if (manifest(file) === "Cargo.toml") return cargoPackages(content);
  if (manifest(file) === "requirements.txt") return requirements(content);
  try {
    const j = JSON.parse(content) as Record<string, unknown>;
    return new Set(SECTIONS.flatMap((s) => (j[s] && typeof j[s] === "object" ? Object.keys(j[s] as object) : [])));
  } catch { return null; }
}

interface RawChange { file: string; before: string; after: string; c: string[] }
async function rawChanges(root: string, args: string[], input?: string): Promise<RawChange[]> {
  const log = await G.git(["log", "--first-parent", "-m", "--raw", "--no-abbrev", "--no-renames", "--format=%x01%H%x1f%cI%x1f%an%x1f%s", ...args], root, input);
  return log.split("\x01").slice(1).flatMap((block) => {
    const [head, ...raw] = block.split("\n");
    return raw.flatMap((l) => {
      const m = l.match(/^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) \w\t(.+)$/);
      return m && OURS(m[3]) ? [{ file: m[3], before: m[1], after: m[2], c: head.split("\x1f") }] : [];
    });
  });
}
const real = (blob: string) => !/^0+$/.test(blob);

/** Every version of the manifests on the main line, oldest first. An unreadable version is skipped. */
async function versions(root: string, ref: string, file?: string): Promise<Map<string, Version[]>> {
  const seen = (await rawChanges(root, ["--reverse", ref, "--", ...(file ? [file] : FILES)])).filter((s) => real(s.after));
  const text = await G.readBlobs(root, [...new Set(seen.map((s) => s.after))]);
  const out = new Map<string, Version[]>();
  for (const { file: f, after, c } of seen) {
    const deps = packagesIn(text.get(after), f);
    if (!deps) continue;
    if (!out.has(f)) out.set(f, []);
    out.get(f)!.push({ sha: c[0], at: c[1], author: c[2], subject: c.slice(3).join(" "), deps });
  }
  return out;
}

/** For each commit, the packages that joined a manifest there, as "file\0package". */
async function joinedIn(root: string, shas: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!shas.length) return out;
  const seen = await rawChanges(root, ["--no-walk=unsorted", "--stdin", "--", ...FILES], shas.join("\n") + "\n");
  const text = await G.readBlobs(root, [...new Set(seen.flatMap((s) => [s.before, s.after]).filter(real))]);
  for (const s of seen) {
    const had = packagesIn(text.get(s.before), s.file) || new Set();
    if (!out.has(s.c[0])) out.set(s.c[0], new Set());
    for (const d of packagesIn(text.get(s.after), s.file) || []) if (!had.has(d)) out.get(s.c[0])!.add(s.file + "\0" + d);
  }
  return out;
}

/** What one manifest lost and got back. `moved` says whether a package left it for another manifest of the same kind. */
export function storiesOf(file: string, vs: Version[], moved: (sha: string, name: string) => boolean): Comeback[] {
  const story = new Map<string, Array<{ in: boolean; i: number }>>();
  const out: Comeback[] = [];
  const end = (name: string) => {
    const h = story.get(name);
    story.delete(name);
    if (!h?.length) return;
    const steps = h.slice(h[0].in ? 1 : 0).map((e): PackageStep => ({ what: e.in ? "back" : "removed", sha: vs[e.i].sha, at: vs[e.i].at, author: vs[e.i].author, subject: vs[e.i].subject }));
    if (steps.some((s) => s.what === "back")) out.push({ file, name, here: vs[vs.length - 1].deps.has(name), steps });
  };
  let prev = new Set<string>();
  vs.forEach((v, i) => {
    const add = [...v.deps].filter((d) => !prev.has(d)), rem = [...prev].filter((d) => !v.deps.has(d));
    const most = Math.max(prev.size, v.deps.size) / 2;
    prev = v.deps;
    if (i > 0 && ((rem.length >= 8 && rem.length > most) || (i > 1 && add.length >= 8 && add.length > most))) {
      // What this commit moved starts a new story; the packages it left alone keep theirs.
      for (const [name, h] of [...story]) if (h.length && h[h.length - 1].in !== v.deps.has(name)) end(name);
      for (const d of v.deps) if (!story.get(d)?.length) story.set(d, [{ in: true, i }]);
      return;
    }
    for (const [names, isIn] of [[add, true], [rem, false]] as Array<[string[], boolean]>) for (const d of names) {
      if (!isIn && moved(v.sha, d)) { end(d); continue; }
      const h = story.get(d) || [];
      const last = h[h.length - 1];
      if (last && last.in !== isIn && Math.abs(Date.parse(v.at) - Date.parse(vs[last.i].at)) < DAY) h.pop();
      else if (!last || last.in !== isIn) h.push({ in: isIn, i });
      story.set(d, h);
    }
  });
  for (const name of [...story.keys()]) end(name);
  return out;
}

/**
 * The packages that left a manifest and came back. Moving between dependency sections is not leaving,
 * nor is moving to another manifest of the same kind in the repository. Left out: a package gone for less than a day (a bad
 * merge, a quick undo), and commits that swap most of the list at once (a move to a monorepo), because neither was a
 * decision about that one package.
 */
export async function comebacks(root: string, o: { ref?: string; file?: string } = {}): Promise<Comeback[]> {
  const all = await versions(root, o.ref || "HEAD", o.file);
  // Reading every manifest of a big monorepo is slow, so look for moves only where something seems to have come back.
  const maybe = new Map<string, Set<string>>();
  const left = new Set<string>();
  for (const [file, vs] of all) {
    const names = new Set(storiesOf(file, vs, () => false).map((c) => c.name));
    if (names.size) maybe.set(file, names);
    for (const n of names) vs.forEach((v, i) => { if (i && vs[i - 1].deps.has(n) && !v.deps.has(n)) left.add(v.sha); });
  }
  const joined = await joinedIn(root, [...left]);
  const found: Comeback[] = [];
  for (const [file, names] of maybe) {
    const elsewhere = (sha: string, name: string) => [...(joined.get(sha) || [])].some((x) => x.endsWith("\0" + name) && x !== file + "\0" + name && manifest(x.split("\0")[0]) === manifest(file));
    found.push(...storiesOf(file, all.get(file)!, elsewhere).filter((c) => names.has(c.name)));
  }
  const when = (c: Comeback) => Date.parse(c.steps[c.steps.length - 1].at);
  return found.sort((a, b) => when(b) - when(a));
}

/** The same, with what the people who did it wrote, where the memory has it. */
export async function explainedComebacks(mem: Memory, o: { ref?: string; file?: string } = {}): Promise<Comeback[]> {
  const list = await comebacks(mem.root, o);
  for (const c of list) for (const s of c.steps) s.decision = mem.decisionForSha(s.sha);
  return list;
}

/** How long it was gone, as a person would say it. */
export function gone(from: string, to: string): string {
  const d = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / DAY));
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  return d < 60 ? say(d, "day") : d < 700 ? say(Math.round(d / 30.4), "month") : say(Math.round(d / 365.25), "year");
}

const title = (s: PackageStep) => clip(s.decision?.title || s.subject, 100);

/** What was written about why a package came back, unless it only repeats the title. */
export function saidOf(s: PackageStep): string | undefined {
  const text = (s.decision?.why[0] || s.decision?.context?.[0])?.text;
  return text && !text.includes(s.decision!.title) && !s.decision!.title.includes(text) ? text : undefined;
}

export function renderComebacks(list: Comeback[], limit = 20): string {
  if (!list.length) return "No package here was removed and later put back.";
  const out = [`## ${list.length} package${list.length > 1 ? "s" : ""} removed, then put back`];
  for (const c of list.slice(0, limit)) {
    out.push("", `**${c.name}**${c.file === "package.json" ? "" : ` in ${c.file}`}${c.here ? "" : " (not there now)"}`);
    c.steps.forEach((s, i) => {
      const after = s.what === "back" && i ? ` after ${gone(c.steps[i - 1].at, s.at)}` : "";
      out.push(`- ${s.what === "back" ? "put back" : "removed"} ${day(s.at)}${after}: "${title(s)}" (${s.author}, ${s.sha.slice(0, 7)})${s.decision?.url ? ` ${s.decision.url}` : ""}`);
      const said = s.what === "back" && saidOf(s);
      if (said) out.push(`  > "${clip(said, 260)}"`);
    });
  }
  if (list.length > limit) out.push("", `And ${list.length - limit} more. Use --limit ${list.length} to see them all.`);
  return out.join("\n");
}
