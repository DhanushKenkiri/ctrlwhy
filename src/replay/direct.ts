// `npm start` starts npm, which starts a shell, which starts the app. That costs up to a second every time, and the app is
// started many times while looking for a commit. So the script is read from package.json and started the way npm would.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { builtFor, buildIn, toolOf } from "./packages";

export interface Direct { script: string; env: Record<string, string> }

const shellIn = (dir: string): boolean => [".npmrc", "pnpm-workspace.yaml"].some((f) => { try { return /^\s*(?:script-?shell|shell-?emulator)\s*[=:]/im.test(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return false; } });

export function direct(command: string[], cwd: string): Direct | null {
  const [tool, ...rest] = command;
  if (!/^(?:npm|yarn|pnpm)$/.test(tool)) return null;
  const i = rest[0] === "run" || rest[0] === "run-script" ? 1 : 0;
  const name = rest[i];
  if (!name || name.startsWith("-") || (tool === "npm" && i === 0 && name !== "start")) return null;
  let pkg: { name?: string; version?: string; scripts?: Record<string, string> };
  const file = path.join(cwd, "package.json");
  try { pkg = JSON.parse(fs.readFileSync(file, "utf8")) as typeof pkg; } catch { return null; }
  const script = pkg.scripts?.[name];
  if (!script || pkg.scripts![`pre${name}`] || pkg.scripts![`post${name}`]) return null;
  const more = rest.slice(i + 1).filter((x, k) => !(k === 0 && x === "--"));
  if (more.some((x) => !/^[\w./:=@-]+$/.test(x))) return null;
  const bins: string[] = [];
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    // Yarn without node_modules knows where the programs are, and some projects have their scripts run by another shell.
    if (fs.existsSync(path.join(d, ".pnp.cjs")) || shellIn(d)) return null;
    bins.push(path.join(d, "node_modules", ".bin"));
    if (d === path.dirname(d)) break;
  }
  if (shellIn(os.homedir())) return null;
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  return {
    script: [script, ...more].join(" "),
    env: { [key]: [...bins, process.env[key] || ""].join(path.delimiter), npm_lifecycle_event: name, npm_lifecycle_script: script, npm_package_name: pkg.name || "", npm_package_version: pkg.version || "", npm_package_json: file, INIT_CWD: cwd },
  };
}

/** The scripts behind "npm --prefix ../shared run build && npm run build", each with its folder. None if there is more to it. */
export function steps(command: string, cwd: string): (Direct & { cwd: string })[] | null {
  const out: (Direct & { cwd: string })[] = [];
  for (const step of command.split(" && ")) {
    const [tool, ...rest] = step.split(" "), into = /^--(?:prefix|dir|cwd)$/.test(rest[0]) ? path.resolve(cwd, rest.splice(0, 2)[1]) : cwd;
    const d = /["'$%`;|&<>]/.test(step) ? null : direct([tool, ...rest], into);
    if (!d) return null;
    out.push({ ...d, cwd: into });
  }
  return out;
}

/**
 * The app runs from built files that git doesn't have, its own or those of another package in the repository: then all of that has
 * to be built before a commit can be tried. `stale`: built too, but nobody says how, so a change to it can't be seen.
 */
export async function buildFor(command: string[], cwd: string, root: string, ignored: (files: string[]) => Promise<string[]>): Promise<{ build?: string; stale: string[] }> {
  let pkg: { name?: string; scripts?: Record<string, string> } = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as typeof pkg; } catch { /* started without one */ }
  const scripts = pkg.scripts || {}, tool = toolOf(cwd, root);
  const text = direct(command, cwd)?.script || (/^(?:npm|yarn|pnpm)$/.test(command[0]) ? scripts[command[command.length - 1]] || "" : command.join(" "));
  const files = text.split(/\s+/).filter((w) => /[\\/.]/.test(w) && !w.startsWith("-") && !/node_modules/.test(w)).map((w) => path.resolve(cwd, w)).filter((f) => f !== path.resolve(cwd) && [f, `${f}.js`, path.join(f, "index.js")].some((x) => fs.existsSync(x)));
  // The package that is started. From the top of the repository, that can be another one: node apps/api/dist/main.js
  const home = (f: string): string => { let d = path.dirname(f); while (d !== path.dirname(d) && d !== path.resolve(root) && !fs.existsSync(path.join(d, "package.json"))) d = path.dirname(d); return d; };
  const built = files.length ? await ignored(files) : [], main = built.length && !scripts.build ? home(files[0]) : cwd;
  const does = main === cwd ? scripts.build : (JSON.parse(fs.readFileSync(path.join(main, "package.json"), "utf8")) as typeof pkg).scripts?.build;
  // A start script that builds by itself needs no help.
  const itself = /\bbuild\b|(?:^|&&\s*)tsc\b/.test(text), needs = !itself && (built.length > 0 || /\b(?:next|nuxt|vite|astro)\s+(?:start|preview)\b/.test(text));
  const others = await builtFor(main, root, ignored);
  const steps = [...others.build.map((d) => buildIn(tool, d, cwd)), ...(needs && does ? [buildIn(tool, main, cwd)] : [])];
  return { build: steps.join(" && ") || undefined, stale: [...others.stale, ...(needs && !does ? [pkg.name || path.basename(cwd)] : [])] };
}
