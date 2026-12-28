// When an answer turns into an error, the app usually says why on its own console: "TypeError … at bannedDomain
// (validators.handler.js:529)". That line is worth more than any difference in the answer.
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface Trouble { message: string; file?: string; line?: number; in?: string }

const HEAD = /^(?:.*?\b(?:Uncaught|Unhandled|\[[\w ]+\]:?)\s+)?((?:[A-Z][\w$]*)?(?:Error|Exception|Rejection)\b[^\n]*)$/;
const FRAME = /^\s+at (?:async )?(?:(.+?) \()?((?:file:\/\/\/?|[A-Za-z]:)?[^():\n]+):(\d+):(\d+)\)?/;

/** The first error in what the app printed, with the first place in the project's own files. `file` is relative to `cwd`. */
export function trouble(said: string, cwd: string): Trouble | undefined {
  // Loggers put the whole stack into one line of JSON.
  const lines = said.replace(/\\\\/g, "\\").replace(/\\n/g, "\n").split("\n");
  let first: Trouble | undefined;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEAD) || lines[i].match(/"stack":\s*"([^"]+)/);
    if (!m) continue;
    const t: Trouble = { message: m[1].trim().slice(0, 300) };
    for (let k = i + 1; k < lines.length && k < i + 60; k++) {
      const f = lines[k].match(FRAME);
      if (!f) { if (k > i + 6 || lines[k].match(HEAD)) break; continue; }
      if (/^node:|[\\/]node_modules[\\/]|^<|^internal/.test(f[2])) continue;
      const at = original(own(f[2]), Number(f[3]), Number(f[4]));
      const rel = path.relative(cwd, at.file);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      Object.assign(t, { file: rel.replace(/\\/g, "/"), line: at.line, in: f[1]?.replace(/^(?:Object|Module|exports|module\.exports)\./, "") });
      return t;
    }
    first ||= t;
  }
  return first;
}

const own = (f: string): string => { const p = f.startsWith("file:") ? fileURLToPath(f) : f; try { return fs.realpathSync(p); } catch { return p; } };

/** From the built file back to the one somebody wrote. */
function original(file: string, line: number, column: number): { file: string; line: number } {
  try {
    const { SourceMap } = createRequire(__filename)("node:module") as { SourceMap: new (p: unknown) => { findEntry(l: number, c: number): { originalSource?: string; originalLine?: number } } };
    const inline = fs.readFileSync(file, "utf8").match(/\/\/# sourceMappingURL=(?:data:application\/json[^,]*;base64,([\w+/=]+)|(\S+))\s*$/);
    if (!inline) return { file, line };
    const map = JSON.parse(inline[1] ? Buffer.from(inline[1], "base64").toString("utf8") : fs.readFileSync(path.resolve(path.dirname(file), inline[2]), "utf8")) as { sourceRoot?: string };
    const e = new SourceMap(map).findEntry(line - 1, column - 1);
    if (!e.originalSource || e.originalLine === undefined) return { file, line };
    const src = e.originalSource.startsWith("file:") ? fileURLToPath(e.originalSource) : path.resolve(path.dirname(file), map.sourceRoot || "", e.originalSource);
    return { file: src, line: e.originalLine + 1 };
  } catch { return { file, line }; }
}
