// Several packages in one repository. `npm start -w api` runs in apps/api, and what that app loads from packages/shared may be
// built files, which git doesn't have. Then those have to be built as well before a commit can be tried: with yesterday's
// build of it, a change in packages/shared would go unnoticed.
import * as fs from "node:fs";
import * as path from "node:path";
import { git } from "../core/git";
import { direct } from "./direct";

interface Pkg { name?: string; scripts?: Record<string, string>; main?: string; module?: string; exports?: unknown; [kind: string]: unknown }

const read = (dir: string): Pkg | null => { try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Pkg; } catch { return null; } };
const under = (dir: string, top: string): boolean => { const r = path.relative(top, dir); return !r.startsWith("..") && !path.isAbsolute(r); };
const upTo = (dir: string, top: string): string[] => { const out = [dir]; for (let d = dir; d !== top && under(d, top) && path.dirname(d) !== d; ) out.push(d = path.dirname(d)); return out; };

/** The folders of the repository's own packages, by name. */
export async function packages(root: string): Promise<Map<string, string>> {
  const files = (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/package.json"], root).catch(() => "")).split("\0").filter(Boolean);
  const out = new Map<string, string>();
  for (const f of files.sort((a, b) => a.split("/").length - b.split("/").length)) { const dir = path.join(root, path.dirname(f)), name = read(dir)?.name; if (name && !out.has(name)) out.set(name, dir); }
  return out;
}

const SIMPLE = /^[\w@./:=^{}+-]+$/;
const WITH_VALUE: Record<string, RegExp> = { npm: /^(?:-w|--workspace|--prefix|-C)$/, pnpm: /^(?:-F|--filter|-C|--dir)$/, yarn: /^--cwd$/, turbo: /^(?:-F|--filter)$/ };

/** Where a command really starts the app: `pnpm --filter api start` is `pnpm start` in apps/api. As it is, if that isn't plain to see. */
export async function runsIn(command: string[], cwd: string, root: string, deep = 0): Promise<{ command: string[]; cwd: string }> {
  const same = { command, cwd };
  let rest = [...command];
  if (rest[0] === "npx" || (/^(?:pnpm|yarn)$/.test(rest[0]) && rest[1] === "turbo")) rest.shift();
  if (rest[0] === "exec" && rest[1] === "turbo") rest.shift();
  const tool = rest.shift() || "";
  if (!WITH_VALUE[tool]) return same;
  const more = rest.indexOf("--"), tail = more < 0 ? [] : rest.slice(more);
  if (more >= 0) rest = rest.slice(0, more);
  const words: string[] = [];
  let which: string | undefined, folder: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const [flag, given] = rest[i].split(/=(.*)/s);
    if (!flag.startsWith("-")) { words.push(rest[i]); continue; }
    if (!WITH_VALUE[tool].test(flag)) return same;
    const v = given ?? rest[++i];
    if (!v || which || folder) return same;
    if (/^(?:--prefix|-C|--dir|--cwd)$/.test(flag)) folder = v; else which = v;
  }
  if (tool === "yarn" && words[0] === "workspace") { which = words[1]; words.splice(0, 2); }
  const name = words[0] === "run" || words[0] === "run-script" ? words[1] : words[0];
  if (!name || words.length !== (words[0] === name ? 1 : 2)) return same;
  if (tool === "npm" && words[0] === name && name !== "start") return same;
  const own = await packages(root);
  let at: string | undefined;
  if (folder) at = path.resolve(cwd, folder);
  else if (which) {
    const w = which.replace(/^\.{3}\^?|\^?\.{3}$/g, "").replace(/^\{(.*)\}$/, "$1"), dir = path.resolve(cwd, w);
    const ends = [...own].filter(([n]) => n.endsWith(`/${w}`));
    at = own.get(w) || (read(dir) ? dir : undefined) || (tool !== "npm" && ends.length === 1 ? ends[0][1] : undefined);
    if (!at) return same;
  } else if (tool === "turbo") {
    const all = [...new Set(own.values())].filter((d) => d !== path.resolve(cwd) && read(d)?.scripts?.[name]);
    if (all.length > 1) throw new Error(`This starts ${all.length} apps at once: ${all.map((d) => path.relative(root, d).replace(/\\/g, "/")).join(", ")}. Record one at a time, for example:\n  ctrlwhy record npx turbo run ${name} --filter=${read(all[0])?.name}`);
    if (!all.length) return same;
    at = all[0];
  }
  if (at) {
    if (!under(at, root) || !read(at)?.scripts?.[name]) return same;
    return runsIn([tool === "turbo" ? toolOf(at, root) : tool, ...words[0] === "run-script" ? ["run", name] : tool === "turbo" ? ["run", name] : words, ...tail], at, root, deep + 1);
  }
  // "start": "pnpm --filter api start"
  const text = direct(command, cwd)?.script, into = text?.match(/^cd\s+([\w./-]+)\s*&&\s*(.+)$/);
  const next = (into ? into[2] : text || "").split(/\s+/), there = into ? path.resolve(cwd, into[1]) : cwd;
  if (!text || deep > 3 || !next.every((x) => SIMPLE.test(x)) || !/^(?:npm|pnpm|yarn|npx|turbo)$/.test(next[0]) || !under(there, root)) return same;
  const found = await runsIn(next, there, root, deep + 1);
  return found.cwd === cwd ? same : found;
}

/** The tool that this repository installs its packages with. */
export function toolOf(cwd: string, root: string): string {
  for (const d of upTo(path.resolve(cwd), path.resolve(root))) {
    if (fs.existsSync(path.join(d, "pnpm-lock.yaml"))) return "pnpm";
    if (fs.existsSync(path.join(d, "yarn.lock"))) return "yarn";
    if (fs.existsSync(path.join(d, "package-lock.json"))) return "npm";
  }
  return "npm";
}

/** What somebody who loads this package gets: the files that its package.json names. */
function entries(dir: string, pkg: Pkg): string[] {
  const out: string[] = [], add = (v: unknown): void => {
    if (typeof v === "string") { if (!v.endsWith("package.json")) out.push(path.resolve(dir, v.replace(/\*.*$/, "x"))); }
    else if (v && typeof v === "object") Object.values(v).forEach(add);
  };
  add(pkg.main); add(pkg.module); add(pkg.exports);
  return out.length ? out : [path.join(dir, "index.js")];
}

/** Does this script see to the other packages by itself? */
const SEES_TO_ALL = /\b(?:turbo|nx|lerna|wireit)\b|\bpnpm\b.*(?:\s-r\b|--recursive|\.\.\.)|--workspaces\b|\bworkspaces\s+(?:run|foreach)\b/;

/**
 * The packages of this repository that the one in `dir` loads as built files, those that others need first. `stale`: built files
 * too, but nothing says how they are built.
 */
export async function builtFor(dir: string, root: string, ignored: (files: string[]) => Promise<string[]>): Promise<{ build: string[]; stale: string[] }> {
  const build: string[] = [], stale: string[] = [], own = await packages(root), seen = new Set([dir]), pnp = fs.existsSync(path.join(root, ".pnp.cjs"));
  const visit = async (from: string, kinds: string[]): Promise<void> => {
    const pkg = read(from);
    for (const [name, wants] of kinds.flatMap((k) => Object.entries((pkg?.[k] || {}) as Record<string, string>))) {
      const at = own.get(name);
      if (!at || seen.has(at)) continue;
      const installed = upTo(from, root).map((d) => path.join(d, "node_modules", name)).find((p) => fs.existsSync(p));
      if (installed ? fs.realpathSync(installed) !== fs.realpathSync(at) : !pnp && !/^(?:workspace|link|file|portal):/.test(wants)) continue;
      seen.add(at);
      await visit(at, ["dependencies", "peerDependencies", "optionalDependencies"]);
      const p = read(at)!;
      if (!(await ignored(entries(at, p))).length) continue;
      if (p.scripts?.build) build.push(at); else stale.push(name);
    }
  };
  if (!SEES_TO_ALL.test(read(dir)?.scripts?.build || "")) await visit(dir, ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]);
  return { build, stale };
}

/** `npm run build` in another folder than the one the command is started in. */
export function buildIn(tool: string, dir: string, cwd: string): string {
  const to = path.relative(cwd, dir).replace(/\\/g, "/");
  return to ? `${tool} ${tool === "npm" ? "--prefix" : tool === "pnpm" ? "--dir" : "--cwd"} ${/\s/.test(to) ? `"${to}"` : to} run build` : `${tool} run build`;
}
