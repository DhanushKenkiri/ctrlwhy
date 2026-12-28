// The recordings of a project: .ctrlwhy/app.json, .ctrlwhy/boot.json and one file per request in .ctrlwhy/requests.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileName, pretty, type App, type Call, type Json, type Recording } from "./format";

export const FOLDER = ".ctrlwhy";
export interface Test { n: number; file: string; r: Recording }

/** The nearest folder with recordings, from `cwd` upwards. */
export function findFolder(cwd: string): string | null {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, FOLDER, "app.json"))) return path.join(d, FOLDER);
    if (d === path.dirname(d)) return null;
  }
}

export function loadApp(dir: string): App {
  const app = JSON.parse(fs.readFileSync(path.join(dir, "app.json"), "utf8")) as App;
  if (app.version !== 1) throw new Error(`${path.join(dir, "app.json")} was written by a newer Ctrl+Why. Update with: npm install -g ctrlwhy`);
  return app;
}

export function loadTests(dir: string): Test[] {
  const folder = path.join(dir, "requests");
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter((f) => /^\d+.*\.json$/.test(f)).sort().map((file) => {
    try { return { n: parseInt(file, 10), file, r: JSON.parse(fs.readFileSync(path.join(folder, file), "utf8")) as Recording }; }
    catch (e) { throw new Error(`${path.join(folder, file)} is not readable: ${(e as Error).message}`); }
  });
}

const put = (file: string, v: unknown): void => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, pretty(v as Json) + "\n", "utf8"); };

export const saveTest = (dir: string, t: Test): void => put(path.join(dir, "requests", t.file), t.r);
export const saveApp = (dir: string, app: App): void => put(path.join(dir, "app.json"), app);

/** Writes a new set of recordings over the old one. Only files Ctrl+Why wrote are replaced. */
export function save(dir: string, app: App, boot: Call[], list: Recording[], from = 1): Test[] {
  const folder = path.join(dir, "requests");
  if (from === 1 && fs.existsSync(folder)) for (const f of fs.readdirSync(folder)) if (/^\d{3,}-[A-Z]+.*\.json$/.test(f)) fs.rmSync(path.join(folder, f));
  saveApp(dir, app);
  put(path.join(dir, "boot.json"), boot);
  return list.map((r, i) => { const t = { n: from + i, file: fileName(from + i, r.request), r }; saveTest(dir, t); return t; });
}
