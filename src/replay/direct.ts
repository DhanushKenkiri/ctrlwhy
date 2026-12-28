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
