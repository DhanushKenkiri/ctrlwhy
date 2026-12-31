// A private copy of the project in which any commit can be run. The folder you work in is never touched: this is a
// git worktree in the temporary folder, with your node_modules linked into it.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { git } from "../core/git";
import { direct, steps } from "./direct";
import type { App } from "./format";
import { play, stopTree, type Played, type PlayOptions } from "./run";
import { fill } from "./settings";

const OUTPUT = /^(?:node_modules|dist|build|out|lib-cov|coverage|\.next|\.nuxt|\.output|\.svelte-kit|\.turbo|\.cache|\.parcel-cache|\.vite|\.git|\.venv|venv|__pycache__|logs?|tmp|temp|uploads?|\.idea|\.vscode|\.ctrlwhy)$/i;
// Leave these out and a build would think it has nothing to do, or a log would grow in two places.
const LOCKS = /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?)$/;
const LEAVE = /(?:\.log|\.tsbuildinfo|\.DS_Store|\.pid|\.sock|\.eslintcache)$/i;

export class Workshop {
  readonly tree: string;
  private readonly base: string;
  private links: string[] = [];
  private onExit = (): void => this.closeNow();
  private onSignal = (): void => process.exit(130);
  private extra = new Set<string>();
  runs = 0;
  private constructor(readonly root: string, readonly sub: string, readonly dir: string, readonly app: App, readonly inside: boolean) {
    if (inside) fs.mkdirSync(path.join(root, ".git", "ctrlwhy"), { recursive: true });
    this.base = fs.realpathSync(fs.mkdtempSync(path.join(inside ? path.join(root, ".git", "ctrlwhy") : os.tmpdir(), "ctrlwhy-")));
    this.tree = path.join(this.base, path.basename(root));
  }

  /** `cwd` is where the app is started, `dir` holds the recording. */
  static async open(root: string, cwd: string, dir: string, app: App, sha: string): Promise<Workshop> {
    const real = fs.realpathSync(root);
    // Next.js refuses packages that are linked from outside. Inside .git no editor or watcher looks, and Node finds the
    // project's own node_modules from there without a link.
    const text = [app.build, app.command.join(" "), direct(app.command, cwd)?.script, scriptOf(app.build, cwd)].join(" ");
    const inside = /\bnext\s+(?:build|dev|start)\b/.test(text) && fs.statSync(path.join(real, ".git"), { throwIfNoEntry: false })?.isDirectory() === true;
    const w = new Workshop(real, path.relative(real, fs.realpathSync(cwd)), dir, app, inside);
    process.once("exit", w.onExit);
    process.once("SIGINT", w.onSignal);
    fs.mkdirSync(path.join(w.base, "hooks"));
    try {
      await w.git(["worktree", "add", "--detach", "--force", w.tree, sha], w.root);
      if (inside) {
        // Next.js looks for packages no further up than the nearest repository, so this copy must not look like one.
        const f = path.join(w.tree, ".git");
        w.own = ["--git-dir", fs.readFileSync(f, "utf8").replace(/^gitdir:\s*/, "").trim(), "--work-tree", w.tree];
        fs.rmSync(f);
      }
      await w.bringAlong();
    } catch (e) { w.closeNow(); throw e; }
    return w;
  }

  /** git without the project's own hooks, and without fetching large files. */
  private own: string[] = [];
  private git(args: string[], cwd = this.tree): Promise<string> {
    return git([...(cwd === this.tree ? this.own : []), "-c", `core.hooksPath=${path.join(this.base, "hooks")}`, "-c", "filter.lfs.smudge=cat", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "-c", "advice.detachedHead=false", ...args], cwd);
  }

  get cwd(): string { return path.join(this.tree, this.sub); }

  /** What the app needs and git doesn't have: node_modules, .env and other small ignored files. */
  private async bringAlong(): Promise<void> {
    const ignored = (await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], this.root)).split("\0").filter(Boolean).map((f) => f.replace(/\/$/, ""));
    const loose = (await git(["ls-files", "-z", "--others", "--exclude-standard", "--", ":(glob)**/.env*"], this.root)).split("\0").filter(Boolean);
    let room = 50 * 1024 * 1024;
    for (const f of [...ignored, ...loose]) {
      const from = path.join(this.root, f), to = path.join(this.tree, f), name = path.basename(f);
      if (name === "node_modules") { this.link(from, to, this.inside && path.dirname(from) === this.root); continue; }
      if (OUTPUT.test(name) || LEAVE.test(name) || f.split("/").some((p) => p === "node_modules")) continue;
      try {
        const size = weigh(from, room);
        if (size > room || fs.existsSync(to)) continue;
        room -= size;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
      } catch { /* a file that is in use or out of reach is not worth failing for */ }
    }
    // A node_modules that is not ignored, or lies above the repository's own folders.
    for (const d of new Set(this.inside ? [this.sub || "."].filter((x) => x !== ".") : [".", this.sub || "."])) {
      const from = path.join(this.root, d, "node_modules"), to = path.join(this.tree, d, "node_modules");
      if (fs.existsSync(from) && !fs.existsSync(to)) this.link(from, to);
    }
  }

  /** `found`: Node finds these packages without a link, all but the project's own ones: it would find today's. */
  private link(from: string, to: string, found = false): void {
    if (!fs.existsSync(path.dirname(to)) || fs.existsSync(to)) return;
    const inside = (p: string): string | null => {
      try { const r = path.relative(this.root, fs.realpathSync(p)); return r.startsWith("..") || path.isAbsolute(r) || r.split(path.sep).includes("node_modules") ? null : r; } catch { return null; }
    };
    const names = fs.readdirSync(from).flatMap((n) => (n.startsWith("@") ? fs.readdirSync(path.join(from, n)).map((m) => path.join(n, m)) : [n]));
    const own = new Map(names.map((n) => [n, isLink(path.join(from, n)) ? inside(path.join(from, n)) : null]));
    if (found) for (const n of names) if (!own.get(n)) own.delete(n);
    if (found && !own.size) return;
    const generated = found ? [] : names.filter((n) => n === ".prisma" || n === path.join("@prisma", "client"));
    if (!generated.length && ![...own.values()].some(Boolean)) { this.join(from, to); return; }
    // Workspace packages point back into the project: here they must point into the copy.
    fs.mkdirSync(to);
    for (const n of found ? own.keys() : names) {
      const target = own.get(n) ? path.join(this.tree, own.get(n)!) : path.join(from, n);
      fs.mkdirSync(path.dirname(path.join(to, n)), { recursive: true });
      if (generated.includes(n)) fs.cpSync(path.join(from, n), path.join(to, n), { recursive: true, dereference: true });
      else if (own.get(n) || fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) this.join(target, path.join(to, n));
    }
  }

  private join(from: string, to: string): void {
    // pnpm's packages are links already, and Turbopack doesn't follow a link to a link.
    fs.symlinkSync(isLink(from) ? fs.realpathSync(from) : from, to, "junction");
    this.links.push(to);
  }

  /** Puts the copy at a commit, exactly as it was committed. */
  async at(sha: string): Promise<void> {
    for (const f of this.extra) fs.rmSync(path.join(this.tree, f), { force: true });
    this.extra.clear();
    await this.git(["checkout", "--detach", "--force", "--quiet", sha]);
    // Next.js takes the nearest lock file for the top of the project, and the packages lie above this copy.
    if (this.inside) for (const f of fs.readdirSync(this.tree)) if (LOCKS.test(f)) fs.rmSync(path.join(this.tree, f));
    if (this.inside) this.noDeclarations();
  }

  /**
   * TypeScript looks past every link in a folder called .git, and then can't name the types it would write to .d.ts files. Nobody
   * reads those here, but `next build` stops at the error.
   */
  private noDeclarations(): void {
    const f = path.join(this.cwd, "tsconfig.json");
    if (!fs.existsSync(f)) return;
    const text = fs.readFileSync(f, "utf8").replace(/^(\s*)"(?:declaration|declarationMap|composite)"\s*:\s*true\s*,?/gm, "$1"), off = '"declaration": false, "declarationMap": false, "composite": false';
    const at = text.match(/"compilerOptions"\s*:\s*\{(\s*\})?/);
    fs.writeFileSync(f, at ? text.replace(at[0], () => `"compilerOptions": { ${off}${at[1] ? " }" : ","}`) : text.replace("{", () => `{ "compilerOptions": { ${off} },`));
  }

  write(file: string, content: Buffer | null): void {
    const to = path.join(this.tree, file);
    this.extra.add(file);
    if (content === null) { fs.rmSync(to, { force: true }); return; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, content);
    if (this.inside && to === path.join(this.cwd, "tsconfig.json")) this.noDeclarations();
  }

  /** Before it runs a script, pnpm installs what it thinks is missing. Here that would go through the links into your node_modules. */
  private get still(): Record<string, string> {
    return fs.existsSync(path.join(this.root, "pnpm-lock.yaml")) ? { npm_config_verify_deps_before_run: "false", pnpm_config_verify_deps_before_run: "false" } : {};
  }

  async run(only?: number[], last?: number): Promise<Played> {
    this.runs++;
    if (this.app.build) {
      const b = await build(this.app.build, this.cwd, this.app, this.still);
      if (b.code && process.env.CTRLWHY_DEBUG) console.error(b.output);
      if (b.code) return { results: new Map(), ok: false, why: `The build failed (${this.app.build}).`, output: b.output, ms: 0 };
    }
    return this.play({ only, last, patience: 30_000 });
  }

  play(o: PlayOptions): Promise<Played> { return play(this.cwd, this.dir, this.app, { ...o, env: { ...this.still, CTRLWHY_COPY: JSON.stringify(this.names()) } }); }

  /** What this copy is called in an answer, and what the project itself is called there. */
  private names(): Array<[string, string]> {
    const both = (a: string, b: string): Array<[string, string]> => [[a, b], [a.replace(/\\/g, "/"), b.replace(/\\/g, "/")], [a.replace(/\\/g, "\\\\"), b.replace(/\\/g, "\\\\")], [encodeURIComponent(a), encodeURIComponent(b)]];
    const list = both(this.tree, this.root), rel = path.relative(this.root, this.tree).replace(/\\/g, "/");
    if (this.inside) list.push([`${rel}/`, ""], [`${rel.replace(/[^\w-]/g, "_")}_`, ""]);
    return list.filter(([a], i) => list.findIndex(([x]) => x === a) === i);
  }

  async close(): Promise<void> {
    this.closeNow();
    await git(["worktree", "prune"], this.root).catch(() => "");
  }

  /** The links go first, one by one, so nothing behind them can be deleted. */
  private closeNow(): void {
    process.off("exit", this.onExit);
    process.off("SIGINT", this.onSignal);
    for (const l of this.links.splice(0)) { try { fs.unlinkSync(l); } catch { try { fs.rmdirSync(l); } catch { /* checked below */ } } if (isLink(l)) return; }
    for (let i = 0; i < 5; i++) { try { fs.rmSync(this.base, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); if (this.inside) fs.rmdirSync(path.dirname(this.base)); return; } catch { /* Windows still holds a file for a moment */ } }
  }
}

const scriptOf = (build: string | undefined, cwd: string): string => (build && direct(build.split(" "), cwd)?.script) || "";
const isLink = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** Bytes in a file or folder; stops counting once it is more than `max`. */
function weigh(p: string, max: number): number {
  const s = fs.lstatSync(p);
  if (!s.isDirectory()) return s.isFile() ? s.size : 0;
  let n = 0;
  for (const f of fs.readdirSync(p)) { n += weigh(path.join(p, f), max) + 512; if (n > max) break; }
  return n;
}

export async function build(command: string, cwd: string, app?: App, more: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  const env = { ...process.env, ...(app ? fill(cwd, app) : {}), ...more }, list = steps(command, cwd);
  let ok = Boolean(list), output = "";
  for (const s of list || []) {
    const r = await shell(s.script, s.cwd, { ...env, ...s.env });
    output += r.output;
    if (r.code) { ok = false; break; }
  }
  // Only what npm itself says about it counts as a failed build.
  return ok ? { code: 0, output } : shell(command, cwd, env);
}

function shell(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  return new Promise((ok) => {
    const p = spawn(command, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    let output = "";
    const keep = (b: Buffer): void => { output = (output + b.toString("utf8")).slice(-8000); };
    p.stdout.on("data", keep); p.stderr.on("data", keep);
    const t = setTimeout(() => { if (p.pid) stopTree(p.pid, true); }, 300_000);
    p.on("error", (e) => { clearTimeout(t); ok({ code: 1, output: e.message }); });
    p.on("close", (code) => { clearTimeout(t); ok({ code: code ?? 1, output }); });
  });
}
