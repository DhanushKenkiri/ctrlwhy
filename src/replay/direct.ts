// `npm start` starts npm, which starts a shell, which starts the app. That costs up to a second every time, and the app is
// started many times while looking for a commit. So the script is read from package.json and started the way npm would.
import * as fs from "node:fs";
import * as path from "node:path";

export interface Direct { script: string; env: Record<string, string> }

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
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) { bins.push(path.join(d, "node_modules", ".bin")); if (d === path.dirname(d)) break; }
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  return {
    script: [script, ...more].join(" "),
    env: { [key]: [...bins, process.env[key] || ""].join(path.delimiter), npm_lifecycle_event: name, npm_lifecycle_script: script, npm_package_name: pkg.name || "", npm_package_version: pkg.version || "", npm_package_json: file, INIT_CWD: cwd },
  };
}

/** The app runs from built files that git doesn't have: then every commit has to be built before it can be tried. */
export async function buildFor(command: string[], cwd: string, ignored: (files: string[]) => Promise<string[]>): Promise<string | undefined> {
  let scripts: Record<string, string> = {};
  try { scripts = (JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts || {}; } catch { return undefined; }
  if (!scripts.build) return undefined;
  const text = direct(command, cwd)?.script || (/^(?:npm|yarn|pnpm)$/.test(command[0]) ? scripts[command[command.length - 1]] || "" : command.join(" "));
  // A start script that builds by itself needs no help.
  if (/\bbuild\b|(?:^|&&\s*)tsc\b/.test(text)) return undefined;
  const tool = fs.existsSync(path.join(cwd, "pnpm-lock.yaml")) ? "pnpm" : fs.existsSync(path.join(cwd, "yarn.lock")) ? "yarn" : "npm";
  if (/\b(?:next|nuxt|vite|astro)\s+(?:start|preview)\b/.test(text)) return `${tool} run build`;
  const files = text.split(/\s+/).filter((w) => /[\\/.]/.test(w) && !w.startsWith("-") && !/node_modules/.test(w)).map((w) => path.resolve(cwd, w)).filter((f) => f !== path.resolve(cwd) && [f, `${f}.js`, path.join(f, "index.js")].some((x) => fs.existsSync(x)));
  return files.length && (await ignored(files)).length ? `${tool} run build` : undefined;
}
