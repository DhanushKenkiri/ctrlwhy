// Connecting coding agents to Ctrl+Why: the MCP server, Claude Code hooks, the skill, and editor rules files.
// Every config file is merged, never replaced, and backed up once before Ctrl+Why first changes it.
import { execFileSync, execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import SKILL from "../skill/ctrlwhy/SKILL.md";
import { selfCommand } from "./self";
import { readJson } from "./core/util";

export type Scope = "user" | "project";
export interface Step { done: boolean; what: string; detail?: string }

/** How to install the command line. */
export const INSTALL_CMD = "npm install -g ctrlwhy";

/** A path to the CLI inside a VS Code extension folder, which is renamed on every update of the extension. */
export const inExtensionFolder = (p: string): boolean => /[\\/]avethai\.aveth-code-[^\\/]+[\\/]dist[\\/]cli\.js$/i.test(p);

const HOOK_EVENTS: Array<{ event: string; matcher?: string; timeout: number }> = [
  { event: "SessionStart", timeout: 15 },
  { event: "UserPromptSubmit", timeout: 10 },
  { event: "PreToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell", timeout: 10 },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell", timeout: 10 },
  { event: "PostToolUseFailure", matcher: "Bash|PowerShell", timeout: 10 },
  { event: "Stop", timeout: 15 },
  { event: "SessionEnd", timeout: 10 },
];

function backupOnce(file: string): void {
  const bak = file + ".ctrlwhy-backup";
  // An older version (named aveth) may already have kept the original.
  if (fs.existsSync(file) && !fs.existsSync(bak) && !fs.existsSync(file + ".aveth-backup")) fs.copyFileSync(file, bak);
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  backupOnce(file);
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function which(cmd: string): string | null {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    return out.split(/\r?\n/).find(Boolean) || null;
  } catch { return null; }
}

/** Run a tool found on PATH. Windows `.cmd` shims need a shell, and then every argument needs quoting. */
function runTool(file: string, args: string[], cwd: string): void {
  const shim = process.platform === "win32" && !/\.exe$/i.test(file);
  const quote = (a: string) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  // One command string: Node warns (DEP0190) when an argument list is passed together with a shell.
  if (shim) execSync([`"${file}"`, ...args.map(quote)].join(" "), { cwd, stdio: "ignore", windowsHide: true });
  else execFileSync(file, args, { cwd, stdio: "ignore", windowsHide: true });
}

/** Is this entry one of ours? Identified by the "hook" argument after a ctrlwhy program (or an older aveth one). */
function isOurs(h: { command?: string; args?: string[] }): boolean {
  const words = [h.command || "", ...(h.args || [])];
  // This very copy, wherever it lives: a clone may sit in a folder of any name.
  const self = selfCommand();
  if ([self.command, ...self.args, "hook"].every((x, i) => words[i] === x)) return true;
  const all = words.join(" ").toLowerCase();
  return /ctrlwhy|aveth/.test(all) && /\bhook\b/.test(all);
}

export function serverCommand(): { command: string; args: string[] } {
  const s = selfCommand();
  return { command: s.command, args: [...s.args, "mcp"] };
}

// ------------------------------------------------------------------------------------------------ Claude Code

export function claudeSettingsFile(scope: Scope, root: string): string {
  return scope === "user" ? path.join(os.homedir(), ".claude", "settings.json") : path.join(root, ".claude", "settings.local.json");
}

export function installHooks(scope: Scope, root: string): Step {
  const file = claudeSettingsFile(scope, root);
  const settings = readJson<Record<string, any>>(file, {}); // eslint-disable-line @typescript-eslint/no-explicit-any
  settings.hooks ||= {};
  const self = selfCommand();
  for (const h of HOOK_EVENTS) {
    const groups: Array<{ matcher?: string; hooks: Array<{ type: string; command?: string; args?: string[] }> }> = settings.hooks[h.event] || [];
    // Remove our old entries (paths may have changed), keep everyone else's.
    const cleaned = groups.map((g) => ({ ...g, hooks: (g.hooks || []).filter((x) => !isOurs(x)) })).filter((g) => g.hooks.length);
    const entry: Record<string, unknown> = { type: "command", command: self.command, args: [...self.args, "hook", h.event], timeout: h.timeout };
    cleaned.push(h.matcher ? { matcher: h.matcher, hooks: [entry as never] } : { hooks: [entry as never] });
    settings.hooks[h.event] = cleaned;
  }
  // Ctrl+Why's read-only tools need no approval each time; tools that write (remember, record_decision) still ask.
  settings.permissions ||= {};
  const allow: string[] = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
  settings.permissions.allow = [...allow.filter((x) => !READ_ONLY_TOOLS.includes(x) && !OLD_TOOLS.includes(x)), ...READ_ONLY_TOOLS];
  writeJson(file, settings);
  return { done: true, what: `Claude Code hooks (${HOOK_EVENTS.length} events) and permission for Ctrl+Why's read-only tools`, detail: file };
}

const READ_ONLY = ["context", "why", "search", "history", "check", "rules", "status", "explain_commit"];
const READ_ONLY_TOOLS = READ_ONLY.map((t) => `mcp__ctrlwhy__${t}`);
// Before the rename the MCP server was called "aveth": what an older version set up is replaced, never left behind.
const OLD_NAME = "aveth";
const OLD_TOOLS = READ_ONLY.map((t) => `mcp__${OLD_NAME}__${t}`);

/** The scripts our Claude Code hooks run (the CLI's own file), to tell whether they still exist. */
export function ourHookScripts(scope: Scope, root: string): string[] {
  const settings = readJson<Record<string, any>>(claudeSettingsFile(scope, root), {}); // eslint-disable-line @typescript-eslint/no-explicit-any
  const out = new Set<string>();
  for (const groups of Object.values(settings.hooks || {})) {
    for (const g of (Array.isArray(groups) ? groups : []) as Array<{ hooks?: Array<{ command?: string; args?: string[] }> }>) {
      for (const h of g.hooks || []) if (isOurs(h)) for (const a of [h.command, ...(h.args || [])]) if (typeof a === "string" && /\.[cm]?js$/i.test(a)) out.add(a);
    }
  }
  return [...out];
}

export function removeHooks(scope: Scope, root: string): Step {
  const file = claudeSettingsFile(scope, root);
  if (!fs.existsSync(file)) return { done: false, what: "Claude Code hooks", detail: "none installed" };
  const settings = readJson<Record<string, any>>(file, {}); // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const ev of Object.keys(settings.hooks || {})) {
    settings.hooks[ev] = (settings.hooks[ev] || []).map((g: { hooks?: unknown[] }) => ({ ...g, hooks: ((g.hooks || []) as Array<{ command?: string; args?: string[] }>).filter((x) => !isOurs(x)) })).filter((g: { hooks: unknown[] }) => g.hooks.length);
    if (!settings.hooks[ev].length) delete settings.hooks[ev];
  }
  if (Array.isArray(settings.permissions?.allow)) {
    settings.permissions.allow = settings.permissions.allow.filter((x: string) => !READ_ONLY_TOOLS.includes(x) && !OLD_TOOLS.includes(x));
    if (!settings.permissions.allow.length) delete settings.permissions.allow;
    if (!Object.keys(settings.permissions).length) delete settings.permissions;
  }
  writeJson(file, settings);
  return { done: true, what: "Removed Claude Code hooks", detail: file };
}

export function addClaudeMcp(scope: Scope, root: string): Step {
  const s = serverCommand();
  const claude = which("claude");
  if (claude) {
    try {
      for (const name of ["ctrlwhy", OLD_NAME]) { try { runTool(claude, ["mcp", "remove", "--scope", scope, name], root); } catch { /* not there */ } }
      runTool(claude, ["mcp", "add", "--scope", scope, "ctrlwhy", "--", s.command, ...s.args], root);
      return { done: true, what: `Claude Code MCP server "ctrlwhy" (${scope} scope)`, detail: `claude mcp add --scope ${scope} ctrlwhy -- ${[s.command, ...s.args].join(" ")}` };
    } catch (e) {
      // fall through to writing the project file
      if (scope === "user") return { done: false, what: "Claude Code MCP server", detail: `\`claude mcp add\` failed: ${(e as Error).message.split("\n")[0]}` };
    }
  }
  if (scope === "project") {
    const file = path.join(root, ".mcp.json");
    const cfg = readJson<{ mcpServers?: Record<string, unknown> }>(file, {});
    const servers = { ...(cfg.mcpServers || {}) };
    delete servers[OLD_NAME];
    cfg.mcpServers = { ...servers, ctrlwhy: serverCommand() };
    writeJson(file, cfg);
    return { done: true, what: "Claude Code MCP server in .mcp.json", detail: file };
  }
  return { done: false, what: "Claude Code MCP server", detail: "The `claude` command was not found. Install Claude Code, then run `ctrlwhy connect claude` again." };
}

export function removeClaudeMcp(scope: Scope, root: string): Step {
  const claude = which("claude");
  if (!claude) return { done: false, what: "Claude Code MCP server", detail: "`claude` not found" };
  let removed = false;
  for (const name of ["ctrlwhy", OLD_NAME]) { try { runTool(claude, ["mcp", "remove", "--scope", scope, name], root); removed = true; } catch { /* not registered */ } }
  return removed ? { done: true, what: "Removed the Claude Code MCP server" } : { done: false, what: "Claude Code MCP server", detail: "was not registered" };
}

export function installSkill(scope: Scope, root: string, agent: "claude" | "codex" | "agents" = "claude"): Step {
  const base = agent === "claude" ? ".claude" : agent === "codex" ? ".codex" : ".agents";
  const skills = scope === "user" ? path.join(os.homedir(), base, "skills") : path.join(root, base, "skills");
  const dir = path.join(skills, "ctrlwhy");
  removeOldSkill(skills);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), SKILL, "utf8");
  return { done: true, what: `Skill "ctrlwhy" for ${agent === "claude" ? "Claude Code" : agent}`, detail: path.join(dir, "SKILL.md") };
}

/** The skill an older version installed under its old name, if it is ours. */
function removeOldSkill(skills: string): boolean {
  const old = path.join(skills, OLD_NAME);
  const file = path.join(old, "SKILL.md");
  if (!fs.existsSync(file) || !/^---\s*\nname: aveth\b/.test(fs.readFileSync(file, "utf8"))) return false;
  fs.rmSync(old, { recursive: true, force: true });
  return true;
}

export function connectClaude(o: { scope: Scope; root: string; hooks?: boolean; skill?: boolean; mcp?: boolean }): Step[] {
  const steps: Step[] = [];
  if (o.mcp !== false) steps.push(addClaudeMcp(o.scope, o.root));
  if (o.hooks !== false) steps.push(installHooks(o.scope, o.root));
  if (o.skill !== false) steps.push(installSkill(o.scope, o.root, "claude"));
  return steps;
}

export function disconnectClaude(scope: Scope, root: string): Step[] {
  const steps = [removeClaudeMcp(scope, root), removeHooks(scope, root)];
  const skills = scope === "user" ? path.join(os.homedir(), ".claude", "skills") : path.join(root, ".claude", "skills");
  const skill = path.join(skills, "ctrlwhy");
  const old = removeOldSkill(skills);
  if (fs.existsSync(skill)) { fs.rmSync(skill, { recursive: true, force: true }); steps.push({ done: true, what: "Removed the skill", detail: skill }); }
  else if (old) steps.push({ done: true, what: "Removed the skill", detail: path.join(skills, OLD_NAME) });
  return steps;
}

// ------------------------------------------------------------------------------------------------ other agents

function mergeMcpJson(file: string, key = "mcpServers"): Step {
  const cfg = readJson<Record<string, Record<string, unknown>>>(file, {});
  const servers = { ...(cfg[key] || {}) };
  delete servers[OLD_NAME];
  cfg[key] = { ...servers, ctrlwhy: serverCommand() };
  writeJson(file, cfg);
  return { done: true, what: "MCP server", detail: file };
}

export function connectCursor(scope: Scope, root: string): Step[] {
  const file = scope === "user" ? path.join(os.homedir(), ".cursor", "mcp.json") : path.join(root, ".cursor", "mcp.json");
  const steps = [{ ...mergeMcpJson(file), what: "Cursor MCP server" }];
  const rules = path.join(root, ".cursor", "rules", "ctrlwhy.mdc");
  const oldRules = path.join(root, ".cursor", "rules", `${OLD_NAME}.mdc`);
  if (fs.existsSync(oldRules) && /from Aveth\n/.test(fs.readFileSync(oldRules, "utf8"))) fs.rmSync(oldRules);
  fs.mkdirSync(path.dirname(rules), { recursive: true });
  fs.writeFileSync(rules, `---\ndescription: Repository memory (decisions, reasons, team rules) from Ctrl+Why\nalwaysApply: true\n---\n\n${SKILL.replace(/^---[\s\S]*?---\s*/, "")}`, "utf8");
  steps.push({ done: true, what: "Cursor rule", detail: rules });
  return steps;
}

export function connectWindsurf(): Step[] {
  return [{ ...mergeMcpJson(path.join(os.homedir(), ".codeium", "windsurf", "mcp_config.json")), what: "Windsurf MCP server" }];
}

const codexFile = (): string => path.join(os.homedir(), ".codex", "config.toml");
// Our table in config.toml: its header and the lines after it, up to the next table. (Its args line holds a "[".)
const codexTable = (name: string, flags = "m"): RegExp => new RegExp(`^\\[mcp_servers\\.(${name})\\][^\\n]*(?:\\r?\\n(?!\\[)[^\\n]*)*`, flags);

function writeCodexServer(): Step {
  const file = codexFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let toml = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const s = serverCommand();
  const block = `[mcp_servers.ctrlwhy]\ncommand = ${JSON.stringify(s.command)}\nargs = ${JSON.stringify(s.args)}\n`;
  backupOnce(file);
  toml = toml.replace(codexTable("ctrlwhy|aveth", "gm"), "").replace(/\n{3,}/g, "\n\n").trimEnd();
  fs.writeFileSync(file, (toml ? toml + "\n\n" : "") + block, "utf8");
  return { done: true, what: "Codex MCP server", detail: file };
}

export function connectCodex(root: string): Step[] {
  return [writeCodexServer(), agentsSnippet(root)];
}

/**
 * Agents connected from VS Code before 0.3.1 run the CLI from inside the extension's folder, which the next update
 * removes. Point every such MCP entry (Cursor, Windsurf, Codex, a project's .mcp.json) at the current command.
 * With write false, only lists the files that need it.
 */
export function repointMcpServers(root: string | undefined, stale: (p: string) => boolean, write = true): Step[] {
  const out: Step[] = [];
  const usesStale = (args: unknown): boolean => Array.isArray(args) && args.some((a) => typeof a === "string" && stale(a));
  const files = [path.join(os.homedir(), ".cursor", "mcp.json"), path.join(os.homedir(), ".codeium", "windsurf", "mcp_config.json")];
  if (root) files.push(path.join(root, ".cursor", "mcp.json"), path.join(root, ".mcp.json"));
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const cfg = readJson<{ mcpServers?: Record<string, { args?: unknown }> }>(file, {});
    if (!cfg.mcpServers?.ctrlwhy || !usesStale(cfg.mcpServers.ctrlwhy.args)) continue;
    if (!write) { out.push({ done: false, what: "MCP server", detail: file }); continue; }
    cfg.mcpServers.ctrlwhy = serverCommand();
    writeJson(file, cfg);
    out.push({ done: true, what: "MCP server", detail: file });
  }
  const toml = codexFile();
  if (fs.existsSync(toml)) {
    const block = codexTable("ctrlwhy").exec(fs.readFileSync(toml, "utf8"))?.[0] || "";
    const args = /^args = (\[.*\])$/m.exec(block)?.[1];
    let parsed: unknown = null;
    try { parsed = args ? JSON.parse(args) : null; } catch { /* not ours to fix */ }
    if (usesStale(parsed)) out.push(write ? writeCodexServer() : { done: false, what: "Codex MCP server", detail: toml });
  }
  return out;
}

export function connectVSCode(): Step[] {
  const code = which("code");
  const s = serverCommand();
  if (!code) return [{ done: false, what: "VS Code", detail: "Install the Ctrl+Why extension from the Marketplace (it registers the MCP server for Copilot itself), or put `code` on PATH." }];
  try {
    runTool(code, ["--add-mcp", JSON.stringify({ name: "ctrlwhy", command: s.command, args: s.args })], process.cwd());
    return [{ done: true, what: "VS Code (Copilot) MCP server", detail: "code --add-mcp" }];
  } catch (e) {
    return [{ done: false, what: "VS Code", detail: (e as Error).message.split("\n")[0] }];
  }
}

const SNIPPET_START = "<!-- ctrlwhy:start -->";
const SNIPPET_END = "<!-- ctrlwhy:end -->";
const SNIPPET = `${SNIPPET_START}
## Repository memory (Ctrl+Why)

Before changing code, ask Ctrl+Why what was decided about it and why: \`ctrlwhy context <files>\` (or the \`context\` MCP tool).
When code looks odd or redundant, run \`ctrlwhy why <file>:<line>\` before changing or removing it. Before committing, run
\`ctrlwhy check\`. If there is a \`.ctrlwhy/requests\` folder, also run \`ctrlwhy test\`: it replays recorded requests without a database and
names the line behind every answer you changed. Never run \`ctrlwhy accept\` unless the developer says the new answer is right.
Follow the team rules it lists. When the developer states a lasting preference, run
\`ctrlwhy rules add "<rule>" --said "<their exact words>"\`. If \`ctrlwhy\` is not installed: \`${INSTALL_CMD}\`.
${SNIPPET_END}`;

/** A short section in AGENTS.md (read by Codex, Cursor, Copilot, Jules and others). */
export function agentsSnippet(root: string, file = "AGENTS.md"): Step {
  const target = path.join(root, file);
  let text = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
  const re = new RegExp(`<!-- (ctrlwhy|aveth):start -->[\\s\\S]*?<!-- (ctrlwhy|aveth):end -->`);
  text = re.test(text) ? text.replace(re, SNIPPET) : (text.trimEnd() ? text.trimEnd() + "\n\n" : "") + SNIPPET + "\n";
  fs.writeFileSync(target, text, "utf8");
  return { done: true, what: `Instructions in ${file}`, detail: target };
}

// ------------------------------------------------------------------------------------------------ for teams

export const CI_WORKFLOW = `# Ctrl+Why: checks each pull request against this repository's recorded decisions and team rules.
# Findings appear as annotations on the changed lines. Nothing leaves the runner.
name: Ctrl+Why check
on:
  pull_request:
permissions:
  contents: read
  pull-requests: read
jobs:
  ctrlwhy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install Ctrl+Why
        run: ${INSTALL_CMD}
      - name: Check this pull request against recorded decisions
        run: ctrlwhy check --base "origin/\${{ github.base_ref }}" --format github
        env:
          GITHUB_TOKEN: \${{ github.token }}
`;

/** A GitHub Actions workflow that checks every pull request. */
export function ciWorkflow(root: string, force = false): Step {
  const file = path.join(root, ".github", "workflows", "ctrlwhy.yml");
  if (fs.existsSync(file) && !force) return { done: false, what: "GitHub workflow", detail: `${file} already exists (use --force to replace it)` };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, CI_WORKFLOW, "utf8");
  return { done: true, what: "GitHub workflow that checks every pull request", detail: file };
}

const GUARD_MARK = "# ctrlwhy guard";
const ours = (file: string) => /# (ctrlwhy|aveth) guard/.test(fs.readFileSync(file, "utf8"));

/** A git pre-commit hook that runs `ctrlwhy check --staged --strict`. */
export function installPreCommit(root: string, force = false): Step {
  const dir = execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const file = path.resolve(root, dir, "pre-commit");
  if (fs.existsSync(file) && !ours(file) && !force) {
    return { done: false, what: "Pre-commit check", detail: `${file} already exists and is not Ctrl+Why's. Add this line to it instead: ctrlwhy check --staged --strict` };
  }
  if (fs.existsSync(file)) backupOnce(file);
  const s = selfCommand();
  const q = (p: string) => `"${p.replace(/\\/g, "/").replace(/"/g, '\\"')}"`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    "#!/bin/sh",
    `${GUARD_MARK}: checks staged changes against recorded decisions and team rules.`,
    "# Skip it once with: git commit --no-verify    Remove it with: ctrlwhy guard remove",
    `${[s.command, ...s.args].map(q).join(" ")} check --staged --strict --quiet`,
    "",
  ].join("\n"), { encoding: "utf8", mode: 0o755 });
  return { done: true, what: "Pre-commit check (git commit --no-verify skips it once)", detail: file };
}

export function removePreCommit(root: string): Step {
  const dir = execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const file = path.resolve(root, dir, "pre-commit");
  if (!fs.existsSync(file) || !ours(file)) return { done: false, what: "Pre-commit check", detail: "Ctrl+Why's pre-commit check is not installed" };
  fs.unlinkSync(file);
  return { done: true, what: "Removed the pre-commit check", detail: file };
}
