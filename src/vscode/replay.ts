// Ctrl+Why: Replay recorded requests. Runs `ctrlwhy test` in its own process and puts what changed an answer in the
// Problems panel, on the line that did it.
import { spawn } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import { repoRoot } from "../core/git";
import { ago, clip } from "../core/util";

interface Told { commit: string; title: string; author: string; at: string; url?: string; quote?: string }
interface Difference { at: string; was?: unknown; now?: unknown }
interface Line { file: string; line: number; was: string[]; now: string[] }
export interface Report {
  ok: boolean; error?: string; output?: string; same: number; changed: number; asks: number; skipped: number;
  requests: { request: string; verdict: string; differs?: Difference[]; error?: string; calls?: { missing: { ask: string }[]; changed: { was: { ask: string }; differs: Difference[] }[]; unknown: { ask: string }[] } }[];
  causes?: { requests: string[]; uncommitted?: boolean; commit?: string; title?: string; author?: string; at?: string; between?: string[]; proven: boolean; lines: Line[]; why?: Told; whyBefore?: Told }[];
  outside?: { requests: string[]; why: string; hints: string[] }[];
  searched?: { commits: number; runs: number; ms: number };
}

const show = (v: unknown): string => (v === undefined ? "nothing" : clip(typeof v === "string" ? v : JSON.stringify(v), 60));

/** What changed about one request, in a few words: "total 54.56 → 54.55". */
export function changeOf(r: Report["requests"][number]): string {
  const d = r.differs?.[0];
  if (d) return `${d.at.replace(/^body\./, "")} ${show(d.was)} → ${show(d.now)}${r.differs!.length > 1 ? ` and ${r.differs!.length - 1} more` : ""}`;
  const c = r.calls;
  if (c?.missing.length) return `no longer asks: ${clip(c.missing[0].ask, 80)}`;
  if (c?.changed.length) return `${clip(c.changed[0].was.ask, 60)}: ${show(c.changed[0].differs[0]?.was)} → ${show(c.changed[0].differs[0]?.now)}`;
  if (c?.unknown.length) return `asks something that was not recorded: ${clip(c.unknown[0].ask, 80)}`;
  return clip(r.error || "a different answer", 120);
}

/** The whole report as plain text, for the output channel. */
export function asText(r: Report): string {
  if (r.error) return `${r.error}\n${r.output || ""}`;
  const out: string[] = [];
  for (const x of r.requests) if (x.verdict === "changed" || x.verdict === "asks") out.push(`✗ ${x.request}`, `    ${changeOf(x)}`);
  out.push(`${r.requests.length} requests: ${r.same} the same, ${r.changed} changed${r.asks ? `, ${r.asks} not recorded` : ""}`);
  for (const c of r.causes || []) {
    out.push("", `${c.requests.join(", ")} changed in ${c.uncommitted ? "your uncommitted changes" : c.commit ? `${c.commit.slice(0, 7)} ${c.title}` : `one of ${(c.between || []).map((s) => s.slice(0, 7)).join(", ")}`}`);
    for (const l of c.lines) out.push(`  ${l.file}:${l.line}`, ...l.was.map((s) => `  - ${s}`), ...l.now.map((s) => `  + ${s}`));
    if (c.proven) out.push("  ✓ Without these lines the old answer is back. Checked by running it.");
    if (c.whyBefore) out.push(`  Why it was that way: ${c.whyBefore.commit.slice(0, 7)} ${c.whyBefore.title} (${c.whyBefore.author}, ${ago(c.whyBefore.at)})`, ...(c.whyBefore.quote ? [`  "${c.whyBefore.quote}"`] : []));
  }
  for (const o of r.outside || []) out.push("", `${o.requests.join(", ")}: ${o.why}`, ...o.hints.map((h) => `  ${h}`));
  return out.join("\n");
}

function run(node: string, cli: string, cwd: string, token: vscode.CancellationToken, githubToken?: string): Promise<Report> {
  return new Promise((done, fail) => {
    const env = { ...process.env, ...(githubToken ? { CTRLWHY_GITHUB_TOKEN: githubToken } : {}) };
    // The app must not start as if it were a part of the editor.
    for (const k of Object.keys(env)) if (/^(ELECTRON_|VSCODE_)/.test(k)) delete (env as Record<string, string | undefined>)[k];
    const p = spawn(node, [cli, "test", "--json"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    token.onCancellationRequested(() => p.kill());
    p.on("error", fail);
    p.on("close", () => {
      try { done(JSON.parse(out) as Report); } catch { fail(new Error(token.isCancellationRequested ? "Stopped." : err.trim() || out.trim() || "ctrlwhy test gave no result")); }
    });
  });
}

export class Replay {
  private readonly marks = vscode.languages.createDiagnosticCollection("ctrlwhy-replay");
  private readonly log = vscode.window.createOutputChannel("Ctrl+Why");
  private busy = false;

  constructor(private readonly tools: { node: () => string | null; cli: () => string; githubToken: () => string | undefined }) {}

  register(context: vscode.ExtensionContext): void {
    context.subscriptions.push(this.marks, this.log, vscode.commands.registerCommand("ctrlwhy.test", () => this.test()),
      // The line may be the fix, or have moved: a mark stays only as long as its file is as it was when it was tested.
      vscode.workspace.onDidSaveTextDocument((d) => this.marks.delete(d.uri)));
  }

  /** The folders with recordings. One that belongs to the file being edited comes first. */
  private async folders(): Promise<string[]> {
    const found = (await vscode.workspace.findFiles("**/.ctrlwhy/app.json", "**/node_modules/**", 20)).map((u) => path.dirname(path.dirname(u.fsPath)));
    const active = vscode.window.activeTextEditor?.document.uri.fsPath || "";
    const holds = (d: string): number => (active.startsWith(d + path.sep) ? d.length : 0);
    return found.sort((a, b) => holds(b) - holds(a) || a.localeCompare(b));
  }

  async test(): Promise<Report | undefined> {
    if (this.busy) return;
    const all = await this.folders();
    if (!all.length) {
      void vscode.window.showInformationMessage("Ctrl+Why: no recorded requests here yet. Start your app through Ctrl+Why once, use it, and stop it with Ctrl+C.", "Show me").then((pick) => {
        if (!pick) return;
        const t = vscode.window.createTerminal("Ctrl+Why");
        t.show();
        t.sendText("npx ctrlwhy record npm start", false); // typed, not run: the start command may be another one
      });
      return;
    }
    const node = this.tools.node();
    if (!node) { void vscode.window.showWarningMessage("Ctrl+Why: replaying needs Node.js 18 or newer on PATH, and none was found."); return; }
    const holds = vscode.window.activeTextEditor?.document.uri.fsPath.startsWith(all[0] + path.sep);
    const dir = all.length === 1 || holds ? all[0] : await vscode.window.showQuickPick(all, { title: "Which app?" });
    if (!dir) return;
    this.busy = true;
    try {
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Ctrl+Why is replaying the recorded requests", cancellable: true },
        (_p, token) => run(node, this.tools.cli(), dir, token, this.tools.githubToken()));
      await this.mark(dir, r);
      return r;
    } catch (e) {
      if ((e as Error).message !== "Stopped.") void vscode.window.showWarningMessage(`Ctrl+Why: ${clip((e as Error).message, 300)}`);
    } finally { this.busy = false; }
  }

  private async mark(dir: string, r: Report): Promise<void> {
    this.marks.clear();
    this.log.clear();
    this.log.appendLine(asText(r));
    const report = (pick?: string): void => { if (pick) this.log.show(); };
    if (r.error) { void vscode.window.showWarningMessage(`Ctrl+Why: your app didn't start. ${clip(r.error, 200)}`, "Show the report").then(report); return; }
    const files = new Map<string, vscode.Diagnostic[]>();
    const root = await repoRoot(dir).catch(() => dir); // paths in the report are the repository's
    for (const c of r.causes || []) {
      const what = r.requests.filter((x) => c.requests.includes(x.request) && x.verdict !== "same");
      const since = c.uncommitted ? "since your uncommitted changes" : c.commit ? `since ${c.commit.slice(0, 7)} "${c.title}" (${c.author}, ${ago(c.at || "")})` : "since one of a few commits";
      const b = c.whyBefore;
      const message = [`${c.requests[0]}${c.requests.length > 1 ? ` and ${c.requests.length - 1} more` : ""}: ${what[0] ? changeOf(what[0]) : "a different answer"}, ${since}.`,
        ...(b ? [`Why it was that way: ${b.quote ? `"${b.quote}"` : `"${b.title}"`} (${b.author}, ${b.commit.slice(0, 7)})`] : [])].join("\n");
      for (const l of c.lines) {
        const uri = vscode.Uri.file(path.join(root, l.file));
        let range = new vscode.Range(Math.max(0, l.line - 1), 0, Math.max(0, l.line - 1), 1);
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          const want = l.now.find((s) => s.trim())?.trim();
          const lines = doc.getText().split(/\r?\n/);
          // Later commits may have moved the line: look for its text if it isn't where that commit left it.
          let i = l.line - 1;
          if (want && !lines[i]?.includes(want)) { const j = lines.findIndex((s) => s.includes(want)); if (j >= 0) i = j; }
          range = doc.lineAt(Math.min(Math.max(0, i), doc.lineCount - 1)).range;
        } catch { /* the file is gone: the mark goes on its name */ }
        const d = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Error);
        d.source = "Ctrl+Why";
        if (b?.url) d.code = { value: b.commit.slice(0, 7), target: vscode.Uri.parse(b.url) };
        files.set(uri.toString(), [...(files.get(uri.toString()) || []), d]);
      }
    }
    for (const [u, ds] of files) this.marks.set(vscode.Uri.parse(u), ds);
    const n = r.requests.length, bad = r.changed + r.asks;
    if (!bad) { void vscode.window.showInformationMessage(`Ctrl+Why: ${n} recorded request${n === 1 ? "" : "s"}, ${r.skipped ? `${r.same} answered` : "all answered"} as before.`); return; }
    void vscode.window.showWarningMessage(`Ctrl+Why: ${bad} of ${n} recorded requests ${bad === 1 ? "answers" : "answer"} differently.`, ...(files.size ? ["Show Problems"] : []), "Show the report")
      .then((pick) => { if (pick === "Show Problems") void vscode.commands.executeCommand("workbench.actions.view.problems"); else report(pick); });
  }
}
