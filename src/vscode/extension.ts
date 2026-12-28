// Ctrl+Why for VS Code: the repository's memory beside the editor, the decision behind the current line, checks in
// the Problems panel, and an MCP server Copilot agent mode (and any other agent) can use.
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import * as C from "../connect";
import { check } from "../core/guard";
import { setEditorToken } from "../core/github";
import { Memory } from "../core/memory";
import type { Decision, Quote } from "../core/types";
import * as G from "../core/git";
import { setSelf } from "../self";
import { api } from "../ui/api";
import { appHtml, startUi } from "../ui/server";
import { Replay } from "./replay";
import { VERSION, ago, clip, ctrlwhyHome, day, prRef } from "../core/util";

let mem: Memory | null = null;
let ctx: vscode.ExtensionContext;
let status: vscode.StatusBarItem;
let panel: PanelProvider;
let diagnostics: vscode.DiagnosticCollection;
let lineDecoration: vscode.TextEditorDecorationType;
let githubToken: string | undefined;
// Once someone runs Ctrl+Why: Check, its findings stay current: the check runs again when files or the branch change.
let liveCheck = false;
let recheckTimer: NodeJS.Timeout | undefined;
const mcpChanged = new vscode.EventEmitter<void>();

function cliPath(): string { return path.join(ctx.extensionPath, "dist", "cli.js"); }

/**
 * Agents outside VS Code run a copy of the CLI at ~/.ctrlwhy/bin/ctrlwhy.js: the extension's own folder is renamed on
 * every update, which would break them. The copy is refreshed whenever this version's CLI differs from it.
 * With create false, a copy is only refreshed, never made (nothing is written for people who never connect an agent).
 */
function stableCli(create: boolean): string | null {
  const dest = path.join(ctrlwhyHome(), "bin", "ctrlwhy.js");
  try {
    if (!create && !fs.existsSync(dest)) return null;
    // Beside the CLI goes what it puts into an app that it records or replays.
    const hook = path.join(path.dirname(cliPath()), "hook.js"), hookDest = path.join(path.dirname(dest), "hook.js");
    if (fs.existsSync(hook) && !(fs.existsSync(hookDest) && fs.readFileSync(hookDest).equals(fs.readFileSync(hook)))) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(hookDest + ".tmp", fs.readFileSync(hook));
      fs.renameSync(hookDest + ".tmp", hookDest);
    }
    const mine = fs.readFileSync(cliPath());
    if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(mine)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest + ".tmp", mine);
      fs.renameSync(dest + ".tmp", dest);
    }
    return dest;
  } catch { return null; }
}

function findNode(): string | null {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", ["node"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    return out.split(/\r?\n/).find((l) => l && fs.existsSync(l)) || null;
  } catch { return null; }
}

/** A setting, or the value the user gave it under the name older versions used (aveth.*). */
function setting<T>(key: string, fallback: T): T {
  const now = vscode.workspace.getConfiguration("ctrlwhy").inspect<T>(key);
  const set = now?.workspaceFolderValue ?? now?.workspaceValue ?? now?.globalValue;
  if (set !== undefined) return set;
  const old = vscode.workspace.getConfiguration("aveth").get<T>(key);
  return old !== undefined ? old : fallback;
}

async function openMemory(): Promise<Memory | null> {
  if (mem) return mem;
  const folders = vscode.workspace.workspaceFolders || [];
  const active = vscode.window.activeTextEditor?.document.uri;
  const candidates = [...(active?.scheme === "file" ? [path.dirname(active.fsPath)] : []), ...folders.map((f) => f.uri.fsPath)];
  for (const c of candidates) {
    try {
      mem = await Memory.open(c, { github: setting<string>("github", "auto") === "off" ? "off" : "auto" });
      break;
    } catch { /* not a git repository */ }
  }
  if (mem) {
    watchGit(mem);
    watchStore(mem);
    vscode.commands.executeCommand("setContext", "ctrlwhy.ready", true);
    mcpChanged.fire();
  }
  return mem;
}

// Agents write to the memory from their own processes (Claude Code's hooks propose rules when a session ends): show
// it here as soon as they do, in the status bar and the panel.
function watchStore(m: Memory): void {
  let timer: NodeJS.Timeout | undefined;
  try {
    const w = fs.watch(m.store.dir, (_event, name) => {
      if (name && !/^(rules|sessions)\.json$/.test(String(name))) return;
      clearTimeout(timer);
      timer = setTimeout(() => { updateStatus(); panel?.post({ type: "refresh" }); }, 400);
    });
    w.on("error", () => {});
    ctx.subscriptions.push({ dispose: () => w.close() });
  } catch { /* no store folder yet */ }
}

function watchGit(m: Memory): void {
  G.gitCommonDir(m.root).then((dir) => {
    let timer: NodeJS.Timeout | undefined;
    const kick = () => {
      clearTimeout(timer);
      timer = setTimeout(async () => { if (await m.refresh().catch(() => false)) { updateStatus(); panel?.post({ type: "refresh" }); } recheckSoon(); }, 1500);
    };
    for (const t of [path.join(dir, "HEAD"), path.join(dir, "refs", "heads"), path.join(dir, "logs", "HEAD")]) {
      try { const w = fs.watch(t, kick); w.on("error", () => {}); ctx.subscriptions.push({ dispose: () => w.close() }); } catch { /* missing */ }
    }
  }).catch(() => {});
}

async function syncNow(withProgress: boolean, github = true): Promise<void> {
  const m = await openMemory();
  if (!m) { vscode.window.showWarningMessage("Ctrl+Why: open a folder that is a git repository."); return; }
  const run = async (progress?: vscode.Progress<{ message?: string }>) => {
    const r = await m.sync({ github, onProgress: (s) => progress?.report({ message: s }) });
    updateStatus();
    panel?.post({ type: "refresh" });
    if (withProgress) vscode.window.setStatusBarMessage(`Ctrl+Why: ${r.commits} commits, ${r.decisions} decisions${r.prsFetched ? `, ${r.prsFetched} PRs` : ""}`, 6000);
    if (r.githubNote && withProgress && !githubToken && m.remote?.isGitHub && !ctx.globalState.get("ctrlwhy.askedGitHub")) {
      void ctx.globalState.update("ctrlwhy.askedGitHub", true);
      void vscode.window.showInformationMessage("Ctrl+Why reads pull requests and reviews too, which hold most of the reasons. Sign in to GitHub to include them.", "Sign in to GitHub")
        .then((pick) => { if (pick) vscode.commands.executeCommand("ctrlwhy.signInGitHub"); });
    }
  };
  if (withProgress) await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Ctrl+Why is reading the history", cancellable: false }, run);
  else await run();
}

function updateStatus(): void {
  if (!mem) { status.hide(); return; }
  const s = mem.state();
  const proposed = mem.store.rules().filter((r) => r.status === "proposed").length;
  status.text = `$(history) Ctrl+Why${proposed ? ` $(lightbulb) ${proposed}` : ""}`;
  status.tooltip = new vscode.MarkdownString(`**Ctrl+Why memory**\n\n${s.decisions} decisions from ${s.commits} commits${s.github?.prsFetched ? ` and ${s.github.prsFetched} pull requests` : ""}.\n\n${proposed ? `${proposed} learned rule${proposed === 1 ? "" : "s"} waiting for review.\n\n` : ""}Last sync ${s.lastSync ? ago(s.lastSync) : "never"}.`);
  status.show();
}

// ------------------------------------------------------------------------------------------------ the panel

class PanelProvider implements vscode.WebviewViewProvider {
  view?: vscode.WebviewView;
  private queue: unknown[] = [];

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const nonce = crypto.randomBytes(16).toString("base64");
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">`;
    view.webview.html = appHtml("vscode", { view: "why", focus: currentFocus() }, nonce).replace("<head>", "<head>" + csp);
    view.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.type === "open" && typeof msg.url === "string" && /^https?:\/\//.test(msg.url)) { vscode.env.openExternal(vscode.Uri.parse(msg.url)); return; }
      if (msg?.type === "openFile" && mem) { const doc = await vscode.workspace.openTextDocument(path.join(mem.root, msg.file)); vscode.window.showTextDocument(doc, { selection: msg.line ? new vscode.Range(msg.line - 1, 0, msg.line - 1, 0) : undefined }); return; }
      if (!msg?.id) return;
      try {
        const m = await openMemory();
        if (!m) throw new Error("Open a folder that is a git repository.");
        if (!m.state().lastSync) await syncNow(false, false);
        const result = await api(m, String(msg.method), msg.params || {});
        if (String(msg.method).startsWith("rule.")) updateStatus();
        view.webview.postMessage({ id: msg.id, result });
      } catch (e) {
        view.webview.postMessage({ id: msg.id, error: (e as Error).message });
      }
    });
    for (const q of this.queue.splice(0)) view.webview.postMessage(q);
  }

  post(msg: unknown): void {
    if (this.view) this.view.webview.postMessage(msg); else this.queue.push(msg);
  }
}

function currentFocus(): { file: string; line: number } | null {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.uri.scheme !== "file" || !mem) return null;
  const rel = mem.rel(ed.document.uri.fsPath);
  if (rel.startsWith("..")) return null;
  return { file: rel, line: ed.selection.active.line + 1 };
}

// ------------------------------------------------------------------------------------------------ the current line

let lineTimer: NodeJS.Timeout | undefined;
const lineCache = new Map<string, { title?: string; md?: vscode.MarkdownString }>();

/** Shorten at a word boundary, so the hint after a line ends around column 120 instead of running off the screen. */
function fitHint(text: string, lineLength: number): string {
  const room = Math.max(24, Math.min(90, 110 - lineLength));
  if (text.length <= room) return text;
  const cut = text.slice(0, room - 1);
  const space = cut.lastIndexOf(" ");
  return (space > room * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "") + "…";
}

function scheduleLine(editor?: vscode.TextEditor): void {
  clearTimeout(lineTimer);
  lineTimer = setTimeout(() => void showLine(editor), 350);
}

// The hover on the line hint: compact Markdown that fits the editor's hover (about 250px tall) without scrolling, one
// paragraph per quote with its label in bold. Text is escaped here rather than with appendText, which turns every
// space into a non-breaking one, so lines could then only break inside words.
const SOURCE: Record<string, string> = { commit: "commit", pr: "pull request", review: "review", comment: "comment", issue: "issue", agent: "agent", user: "user", session: "session" };
const esc = (t: string) => t.replace(/\s+/g, " ").trim().replace(/[\\`*_{}[\]()#+\-!~<>|$]/g, "\\$&");
function hoverMarkdown(d: Decision, l: { sha: string; author: string; at: string }): vscode.MarkdownString {
  const by = `decided by ${d.decidedBy.name}${d.decidedBy.how !== "author" ? ` (${d.decidedBy.how})` : ""}${d.approvedBy?.length ? `, approved by ${d.approvedBy.join(", ")}` : ""}`;
  const ref = d.pr ? prRef(d) : d.commits[0]?.slice(0, 7) || "";
  const out = [`$(history) **${esc(d.title)}** · ${esc(`${by}, ${day(d.at)} · ${ref}${l.sha !== d.commits[0] ? ` · line last changed in ${l.sha.slice(0, 7)}, ${ago(l.at)}` : ""}`)}`];
  const part = (label: string, qs: Quote[], n: number) => qs.slice(0, n).forEach((x, i) =>
    out.push(`${i ? "" : `**${label}:** `}"${esc(clip(x.text, 300))}" — *${esc([x.author, SOURCE[x.source] || x.source].filter(Boolean).join(", "))}*`));
  if (d.why.length) part("Why", d.why, 2);
  else if (d.context?.length) part("In the author's words", d.context, 1);
  part("Rejected", d.rejected, 1);
  part("Asks of later changes", d.constraints, 2);
  if (d.revertedBy) out.push(esc(`⚠ Later reverted by ${d.revertedBy.slice(0, 7)}.`));
  out.push(`[Open in the Ctrl+Why panel](command:ctrlwhy.panel.focus)${d.url ? ` · [${esc(ref)}](${d.url})` : ""}`);
  const md = new vscode.MarkdownString(out.join("\n\n"), true);
  md.isTrusted = { enabledCommands: ["ctrlwhy.panel.focus"] };
  return md;
}

async function showLine(editor?: vscode.TextEditor): Promise<void> {
  if (!editor || !mem) return;
  const focus = currentFocus();
  if (focus) panel?.post({ type: "focus", ...focus });
  if (!setting("currentLine", true) || editor.document.isDirty || !focus) { editor.setDecorations(lineDecoration, []); return; }
  const key = `${focus.file}:${focus.line}:${mem.state().head}`;
  let hit = lineCache.get(key);
  if (!hit) {
    try {
      const a = await mem.why({ file: focus.file, line: focus.line });
      const l = a.lines[0];
      const d = l?.decision;
      hit = d && (d.why.length || d.constraints.length || d.rejected.length)
        ? { title: `${d.decidedBy.name}: ${d.title}`, md: hoverMarkdown(d, l) }
        : {};
    } catch { hit = {}; }
    lineCache.set(key, hit);
    if (lineCache.size > 500) lineCache.delete(lineCache.keys().next().value as string);
  }
  if (editor !== vscode.window.activeTextEditor) return;
  if (!hit.title) { editor.setDecorations(lineDecoration, []); return; }
  const line = editor.selection.active.line;
  const { range, text } = editor.document.lineAt(line);
  const end = range.end;
  editor.setDecorations(lineDecoration, [{ range: new vscode.Range(end, end), hoverMessage: hit.md, renderOptions: { after: { contentText: `  ◆ ${fitHint(hit.title, text.replace(/\t/g, "    ").length)}` } } }]);
}

// ------------------------------------------------------------------------------------------------ commands

async function cmdWhy(): Promise<void> {
  const m = await openMemory();
  const focus = currentFocus();
  if (!m || !focus) { vscode.window.showInformationMessage("Ctrl+Why: put the cursor on a line in a file of this repository."); return; }
  const ed = vscode.window.activeTextEditor!;
  const sel = ed.selection;
  await vscode.commands.executeCommand("ctrlwhy.panel.focus");
  panel.post({ type: "show", view: "why", focus: { file: focus.file, line: sel.isEmpty ? focus.line : `${sel.start.line + 1}` } });
}

async function cmdCheck(): Promise<void> {
  liveCheck = true;
  await runCheck(true);
}

function recheckSoon(): void {
  if (!liveCheck) return;
  clearTimeout(recheckTimer);
  recheckTimer = setTimeout(() => { void runCheck(false).catch(() => {}); }, 700);
}

async function runCheck(notify: boolean): Promise<void> {
  const m = await openMemory();
  if (!m) return;
  const r = await check(m, {});
  diagnostics.clear();
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const f of r.findings) {
    const uri = vscode.Uri.file(path.join(m.root, f.file));
    let range = new vscode.Range(0, 0, 0, 0);
    try {
      if (f.line || f.lineNo) {
        const doc = await vscode.workspace.openTextDocument(uri);
        const lines = doc.getText().split(/\r?\n/);
        const want = f.line ? f.line.replace(/…$/, "").trim().slice(0, 60) : "";
        // The diff's line number, if the editor shows the same text there; otherwise find the text.
        let i = f.lineNo && f.lineNo <= lines.length && (!want || lines[f.lineNo - 1].includes(want)) ? f.lineNo - 1 : -1;
        if (i < 0 && want) i = lines.findIndex((l) => l.includes(want));
        if (i >= 0) range = doc.lineAt(i).range;
        // The editor may still hold the text from before an agent wrote the file. The diff read it from disk.
        else if (f.lineNo) range = new vscode.Range(f.lineNo - 1, 0, f.lineNo - 1, Math.max(1, f.line?.length || 0));
      }
    } catch { /* deleted file */ }
    const d = new vscode.Diagnostic(range, f.message, f.level === "block" ? vscode.DiagnosticSeverity.Error : f.level === "warn" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
    d.source = "Ctrl+Why";
    if (f.decision?.url) d.code = { value: f.decision.pr ? prRef(f.decision) : f.decision.commits[0].slice(0, 7), target: vscode.Uri.parse(f.decision.url) };
    byFile.set(uri.toString(), [...(byFile.get(uri.toString()) || []), d]);
  }
  for (const [u, ds] of byFile) diagnostics.set(vscode.Uri.parse(u), ds);
  const serious = r.findings.filter((f) => f.level !== "info").length;
  if (!notify) return;
  if (!r.files) vscode.window.showInformationMessage("Ctrl+Why: no changes to check.");
  else if (serious) {
    // Never wait on the notification: the command finishes now, the button works whenever it is clicked.
    void vscode.window.showWarningMessage(`Ctrl+Why: ${serious === 1 ? "1 change conflicts" : `${serious} changes conflict`} with recorded decisions or rules.`, "Show Problems").then((pick) => { if (pick) vscode.commands.executeCommand("workbench.actions.view.problems"); });
  }
  else vscode.window.showInformationMessage(`Ctrl+Why: checked ${r.files} changed file${r.files === 1 ? "" : "s"}; nothing conflicts with recorded decisions or rules.${r.findings.length ? " Notes are in Problems." : ""}`);
}

type AgentId = "copilot" | "claude" | "cursor" | "codex" | "windsurf" | "agents";

async function cmdConnectAgent(): Promise<void> {
  const m = await openMemory();
  const root = m?.root || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
  const pick = await vscode.window.showQuickPick<vscode.QuickPickItem & { id: AgentId }>([
    { label: "Copilot", description: "already connected: Ctrl+Why gives VS Code its MCP server", id: "copilot" },
    { label: "Claude Code", description: "MCP server, a briefing before each edit, and a stop before an edit that undoes a decision", id: "claude" },
    { label: "Cursor", description: "MCP server and a project rule", id: "cursor" },
    { label: "Codex", description: "MCP server and AGENTS.md", id: "codex" },
    { label: "Windsurf", description: "MCP server", id: "windsurf" },
    { label: "Any other agent", description: "instructions in AGENTS.md", id: "agents" },
  ], { title: "Connect your coding agent to Ctrl+Why", placeHolder: "Which coding agent do you use?" });
  if (!pick) return;
  if (pick.id === "copilot") {
    vscode.window.showInformationMessage("Ctrl+Why: Copilot already has this memory. In Copilot Chat's agent mode, the Ctrl+Why tools are listed under Configure Tools.");
    return;
  }
  const node = findNode();
  if (!node && pick.id !== "agents") {
    vscode.window.showWarningMessage(`Ctrl+Why: ${pick.label} runs Ctrl+Why with Node.js 18 or newer, and none was found on PATH. Install it from nodejs.org, then run Ctrl+Why: Connect your coding agent again.`);
    return;
  }
  let scope: C.Scope = "user";
  if (pick.id === "claude" || pick.id === "cursor") {
    const s = await vscode.window.showQuickPick([
      { label: "For me, in every repository", description: "recommended", scope: "user" as const },
      { label: "Only this repository", description: "a setting inside this repository", scope: "project" as const },
    ], { title: `Connect ${pick.label} to Ctrl+Why` });
    if (!s) return;
    scope = s.scope;
  }
  if (node) setSelf(node, [stableCli(true) || cliPath()]);
  try {
    const steps = pick.id === "claude" ? C.connectClaude({ scope, root })
      : pick.id === "cursor" ? C.connectCursor(scope, root)
      : pick.id === "codex" ? C.connectCodex(root)
      : pick.id === "windsurf" ? C.connectWindsurf()
      : [C.agentsSnippet(root), C.installSkill("project", root, "agents")];
    const failed = steps.filter((s) => !s.done);
    if (failed.length) vscode.window.showWarningMessage(`Ctrl+Why: ${failed.map((s) => `${s.what}: ${s.detail}`).join("; ")}`);
    else if (pick.id === "agents") { const f = steps[0].detail; if (f) vscode.window.showTextDocument(vscode.Uri.file(f)); }
    else vscode.window.showInformationMessage(`Ctrl+Why: ${pick.label} is connected (${steps.map((s) => s.what.replace(/^(Claude Code|Cursor|Codex|Windsurf) /, "")).join(", ")}). Restart ${pick.label} to pick it up.`);
  } finally {
    setSelf(process.execPath, [cliPath()], { ELECTRON_RUN_AS_NODE: "1" });
  }
}

// An update moves the extension to a new folder. Agents set up from an extension folder (before 0.3.1) are pointed at
// the copy in ~/.ctrlwhy/bin instead, which every later version refreshes: Claude Code's hooks, MCP server and skill,
// and the MCP entries of Cursor, Windsurf, Codex and a project's .mcp.json.
function repairAgentSetup(root: string | undefined): void {
  stableCli(false); // agents already pointed at the copy get this version
  const scopes: C.Scope[] = root ? ["user", "project"] : ["user"];
  const claudeStale = scopes.filter((scope) => C.ourHookScripts(scope, root || "").some(C.inExtensionFolder));
  const mcpStale = C.repointMcpServers(root, C.inExtensionFolder, false).length > 0;
  if (!claudeStale.length && !mcpStale) return;
  const node = findNode();
  const stable = node ? stableCli(true) : null;
  if (!node || !stable) return;
  setSelf(node, [stable]);
  try {
    C.repointMcpServers(root, C.inExtensionFolder);
    for (const scope of claudeStale) {
      try { C.connectClaude({ scope, root: root || process.cwd() }); } catch { /* the user can connect again by hand */ }
    }
  } finally {
    setSelf(process.execPath, [cliPath()], { ELECTRON_RUN_AS_NODE: "1" });
  }
}

async function cmdSignIn(): Promise<void> {
  try {
    const session = await vscode.authentication.getSession("github", ["repo"], { createIfNone: true });
    githubToken = session.accessToken;
    setEditorToken(githubToken);
    if (mem) mem.github = undefined;
    mcpChanged.fire();
    await syncNow(true, true);
  } catch (e) {
    vscode.window.showWarningMessage(`Ctrl+Why: GitHub sign-in did not finish (${(e as Error).message}).`);
  }
}

// ------------------------------------------------------------------------------------------------ activation

// What activate gives other code (the host tests read the status bar through it).
export interface CtrlWhyApi { statusText(): string }

export async function activate(context: vscode.ExtensionContext): Promise<CtrlWhyApi> {
  ctx = context;
  setSelf(process.execPath, [cliPath()], { ELECTRON_RUN_AS_NODE: "1" });
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "ctrlwhy.panel.focus";
  diagnostics = vscode.languages.createDiagnosticCollection("ctrlwhy");
  lineDecoration = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), fontStyle: "italic", margin: "0 0 0 1.5em" }, rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen });
  panel = new PanelProvider();
  context.subscriptions.push(status, diagnostics, lineDecoration, mcpChanged,
    vscode.window.registerWebviewViewProvider("ctrlwhy.panel", panel, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("ctrlwhy.why", cmdWhy),
    vscode.commands.registerCommand("ctrlwhy.sync", () => syncNow(true)),
    vscode.commands.registerCommand("ctrlwhy.check", cmdCheck),
    vscode.commands.registerCommand("ctrlwhy.rules", async () => { await vscode.commands.executeCommand("ctrlwhy.panel.focus"); panel.post({ type: "show", view: "rules" }); }),
    vscode.commands.registerCommand("ctrlwhy.search", async () => { await vscode.commands.executeCommand("ctrlwhy.panel.focus"); panel.post({ type: "show", view: "ask" }); }),
    vscode.commands.registerCommand("ctrlwhy.connectAgent", cmdConnectAgent),
    vscode.commands.registerCommand("ctrlwhy.installSkill", async () => { const m = await openMemory(); const s = C.installSkill("project", m?.root || process.cwd(), "claude"); vscode.window.showInformationMessage(`Ctrl+Why: skill written to ${s.detail}`); }),
    vscode.commands.registerCommand("ctrlwhy.agentsFile", async () => { const m = await openMemory(); if (!m) return; const s = C.agentsSnippet(m.root); vscode.window.showTextDocument(vscode.Uri.file(s.detail!)); }),
    vscode.commands.registerCommand("ctrlwhy.openApp", async () => { const m = await openMemory(); if (m) await startUi(m, { open: true }); }),
    vscode.commands.registerCommand("ctrlwhy.signInGitHub", cmdSignIn),
    vscode.window.onDidChangeTextEditorSelection((e) => scheduleLine(e.textEditor)),
    vscode.window.onDidChangeActiveTextEditor((e) => scheduleLine(e)),
    vscode.workspace.onDidSaveTextDocument(() => scheduleLine(vscode.window.activeTextEditor)),
  );
  new Replay({ node: findNode, cli: cliPath, githubToken: () => githubToken }).register(context);
  // Saves, git restore, edits from other tools: anything that changes the working tree re-runs a check already run.
  const files = vscode.workspace.createFileSystemWatcher("**/*");
  const changed = (u: vscode.Uri) => { if (!/[\\/]\.git([\\/]|$)/.test(u.fsPath)) recheckSoon(); };
  context.subscriptions.push(files, files.onDidChange(changed), files.onDidCreate(changed), files.onDidDelete(changed));

  // An MCP server for Copilot agent mode (and anything else in VS Code that speaks MCP).
  const lm = (vscode as unknown as { lm?: { registerMcpServerDefinitionProvider?: Function } }).lm;
  const Def = (vscode as unknown as { McpStdioServerDefinition?: new (...a: unknown[]) => unknown }).McpStdioServerDefinition;
  if (lm?.registerMcpServerDefinitionProvider && Def) {
    context.subscriptions.push(lm.registerMcpServerDefinitionProvider("ctrlwhy.mcp", {
      onDidChangeMcpServerDefinitions: mcpChanged.event,
      provideMcpServerDefinitions: () => {
        if (!mem) return [];
        const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1" };
        if (githubToken) env.CTRLWHY_GITHUB_TOKEN = githubToken;
        return [new Def("Ctrl+Why: repository memory", process.execPath, [cliPath(), "mcp", "--repo", mem.root], env, VERSION)];
      },
    }) as vscode.Disposable);
  }

  // A GitHub sign-in the user already gave VS Code is used quietly; none is ever asked for at startup.
  try {
    const s = await vscode.authentication.getSession("github", ["repo"], { silent: true });
    if (s) { githubToken = s.accessToken; setEditorToken(githubToken); }
  } catch { /* no session */ }

  const m = await openMemory();
  setTimeout(() => repairAgentSetup(m?.root), 4000);
  if (m) {
    updateStatus();
    if (!m.state().lastSync) await syncNow(true);
    else { m.refresh().then(() => updateStatus()).catch(() => {}); }
    scheduleLine(vscode.window.activeTextEditor);
  }
  return { statusText: () => String(status.text) };
}

export function deactivate(): void { /* nothing to clean up beyond subscriptions */ }
