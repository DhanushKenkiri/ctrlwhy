// ctrlwhy: the memory layer for coding with git, GitHub and GitLab repositories.
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import * as C from "./connect";
import { check, renderCheck, renderGitHub } from "./core/guard";
import { deleteRule, learnFromSession, setRule, upsertRule } from "./core/learn";
import { isGitLabHost } from "./core/gitlab";
import { Memory } from "./core/memory";
import { explainedComebacks, renderComebacks } from "./core/packages";
import { renderContext, renderDecision, renderHistory, renderRule, renderSearch, renderSessions, renderWhy } from "./core/render";
import { listStores } from "./core/store";
import { VERSION, ago, ctrlwhyHome, day, envVar } from "./core/util";
import { runHook } from "./hooks/claude";
import { startMcp } from "./mcp/server";
import { acceptCommand, blameCommand, demoCommand, isRequest, recordCommand, testCommand, whyAnswerCommand } from "./replay/commands";
import { exportMemory } from "./share";
import { startUi } from "./ui/server";

type Flags = Record<string, string | boolean>;

function parse(argv: string[]): { cmd: string; args: string[]; flags: Flags } {
  const args: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("-") && VALUE_FLAGS.has(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a.startsWith("-") && a.length === 2) {
      const k = { j: "json", q: "quiet", h: "help", n: "limit", t: "task", v: "version" }[a[1]] || a[1];
      if (VALUE_FLAGS.has(k) && i + 1 < argv.length) flags[k] = argv[++i]; else flags[k] = true;
    } else args.push(a);
  }
  return { cmd: args.shift() || "", args, flags };
}

const VALUE_FLAGS = new Set(["limit", "task", "path", "said", "why", "forbid", "port", "repo", "scope", "format", "out", "github-limit", "status", "topic", "base", "budget"]);

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  teal: (s: string) => (tty ? `\x1b[38;2;46;196;182m${s}\x1b[0m` : s),
  coral: (s: string) => (tty ? `\x1b[38;2;255;122;136m${s}\x1b[0m` : s),
  dim: (s: string) => (tty ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (tty ? `\x1b[1m${s}\x1b[0m` : s),
};

/** Light terminal styling for the Markdown the renderers produce. */
function print(md: string): void {
  if (!tty) { process.stdout.write(md + "\n"); return; }
  const out = md.split("\n").map((l) => {
    if (/^#{2,3} /.test(l)) return c.teal(c.bold(l.replace(/^#+ /, "")));
    if (l.startsWith("> ")) return c.dim("  │ ") + l.slice(2);
    if (/^(Why|Rejected|Asks of later changes|Stance):/.test(l)) return c.bold(l);
    if (/^⚠|^✖/.test(l)) return c.coral(l);
    return l.replace(/\*\*([^*]+)\*\*/g, (_, t) => c.bold(t));
  });
  process.stdout.write(out.join("\n") + "\n");
}

function json(v: unknown): void { process.stdout.write(JSON.stringify(v, null, 2) + "\n"); }

const HELP = `${"ctrlwhy"} ${VERSION}: git blame for API responses. Which commit changed the answer, which line, and why it was that way.

Usage: ctrlwhy <command> [options]

  demo                                  See it work on a small shop. Nothing to set up.

Your app's real requests
  record <how you start your app>       Start it, use it, press Ctrl+C: every request is kept in .ctrlwhy.
        [--with "<command>"]            ...or let a command send the requests, such as your e2e tests.
        [--add] [--assets]              Keep what was recorded before. Also keep css, js and images.
        [--build "<command>"]           What to run before every test, for apps that start from built files.
  test [number | "POST /orders" ...]    Send them again, with no database. Names the commit and line behind a changed answer.
        [--no-find] [--strict]          Only compare. Fail also when it asks the database in another way.
        [--budget <seconds>]            How long to look for commits (180). [--format github] marks lines on a pull request.
        [--format junit]                Write JUnit XML to stdout, one test case per recorded request.
  accept [number | "POST /orders" ...]  The new answers are right: keep them. [--why "…"] says what for.
  blame "POST /orders"                  The answer, with the commit next to every field.
  why "POST /orders" [field]            Which line made it answer that, and why it was the other way.

Why is this line here?
  why <file>[:line[-end]] | <commit>   Why is this code here? The decision, reasons, PR, and who decided.
  context <files...> [--task "…"]       Briefing before editing: rules, decisions, reverts, coupled files.
  search <query>                        Search decisions, rules and history.
  history <path>                        Decisions that touched a file or folder.
  recent                                The latest decisions with reasons.
  packages [manifest]                   npm, Cargo and Python packages removed here and later put back, and why.
  check [--staged] [--strict]           Check your changes against decisions and rules.
  check --base origin/main              Check a whole branch (a pull request) against its base.
        [--format github]               ...as GitHub annotations on the changed lines.

For teams
  ci                                    Add a GitHub workflow that checks every pull request.
  guard install|remove                  A git pre-commit check (skip once with git commit --no-verify).
  share                                 Write .ctrlwhy/memory.md (accepted rules + key decisions) to commit.

Building it
  init                                  Read this repository's history (first run).
  sync [--github] [--all] [--limit N]   Read new commits (and pull requests from GitHub).
  status                                What Ctrl+Why knows about this repository.

Rules learned from agent sessions
  rules [--status proposed|accepted|all] List rules.
  rules review                          Accept or reject proposed rules, one by one.
  rules add "<rule>" [--path glob] [--said "user's words"] [--forbid regex]
  rules accept|reject|delete <id>
  sessions                              Recent coding-agent sessions and what was learned.

Connecting your coding agent
  connect <agent> [--project]           Give your agent this memory: claude, cursor, codex, windsurf, vscode (Copilot),
                                        agents (AGENTS.md, for any other agent), or all. Claude Code also gets a briefing
                                        before each edit and a stop before an edit that would undo a decision.
  disconnect claude [--project]
  skill [--project]                     Install the Ctrl+Why skill for Claude Code.
  mcp [--repo <path>]                   Run the MCP server on stdio (agents start this).
  ui [--port N]                         Open the Ctrl+Why app in your browser.

  export [--format md|json] [--out file] Print the team memory (rules + key decisions).
  doctor                                Check git, GitHub access and connections.
  reset                                 Forget everything Ctrl+Why stored for this repository.

Options: --json for machine-readable output, --repo <path> to use another repository, --no-github to stay offline.
Everything stays on this machine. GitHub and GitLab are read only, with your own token (GITHUB_TOKEN, gh auth, or GITLAB_TOKEN).`;

async function open(flags: Flags): Promise<Memory> {
  const cwd = typeof flags.repo === "string" ? path.resolve(flags.repo) : process.cwd();
  try {
    return await Memory.open(cwd, { github: flags["no-github"] ? "off" : undefined, allowGitCredential: Boolean(flags["git-credential"]) || envVar("GIT_CREDENTIAL") === "1" });
  } catch (e) {
    const msg = (e as Error).message;
    if (/not a git repository/i.test(msg)) throw new Error(`${cwd} is not inside a git repository. Run ctrlwhy inside a project, or pass --repo <path>.`);
    throw e;
  }
}

async function ensureSynced(m: Memory, flags: Flags): Promise<void> {
  if (!m.state().lastSync) {
    if (!flags.quiet && !flags.json) process.stderr.write(c.dim("First run: reading this repository's history…\n"));
    await m.sync({ onProgress: (s) => !flags.quiet && !flags.json && process.stderr.write(c.dim(s + "\n")) });
  } else {
    await m.refresh().catch(() => false);
  }
}

function parseTarget(t: string): { file?: string; line?: number; endLine?: number; commit?: string } {
  const m = t.match(/^(.*?):(\d+)(?:[-,](\d+))?$/);
  if (m && !/^[0-9a-f]{7,40}$/i.test(t)) return { file: m[1], line: Number(m[2]), endLine: m[3] ? Number(m[3]) : undefined };
  if (/^[0-9a-f]{7,40}$/i.test(t) || /^(HEAD|[\w./-]+[~^]\d*)$/.test(t) && !fs.existsSync(t)) return { commit: t };
  return { file: t };
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

async function main(argv: string[]): Promise<number> {
  // The words after `record` are somebody's command, with flags of its own.
  if (argv[0] === "record" && !/^(?:-h|--help)$/.test(argv[1] || "")) return recordCommand(argv.slice(1), c);
  const { cmd, args, flags } = parse(argv);
  if (cmd === "hook") { await runHook(args[0] || ""); return 0; }
  if (cmd === "mcp") { await startMcp({ repo: typeof flags.repo === "string" ? flags.repo : undefined }); return -1; }
  if (cmd === "version" || (!cmd && flags.version)) { process.stdout.write(VERSION + "\n"); return 0; }
  if (!cmd || cmd === "help") { print(HELP); return 0; }

  switch (cmd) {
    case "init":
    case "sync": {
      const m = await open(flags);
      const started = !flags.quiet && !flags.json;
      if (started) process.stderr.write(c.dim(`Reading ${m.root}…\n`));
      const r = await m.sync({
        limit: Number(flags.limit) || undefined, all: Boolean(flags.all),
        github: flags["no-github"] ? false : flags.github ? true : undefined,
        githubLimit: flags["github-limit"] ? Number(flags["github-limit"]) : flags.github ? 200 : undefined,
        onProgress: (s) => started && process.stderr.write(c.dim(s + "\n")),
      });
      if (flags.json) json(r);
      else if (!flags.quiet) {
        print(`${c.teal("✓")} ${r.commits} commits read (${r.newCommits} new), ${r.decisions} decisions found${r.prsFetched ? `, ${r.prsFetched} pull requests read` : ""} in ${(r.ms / 1000).toFixed(1)} s.`);
        if (r.githubNote) print(c.dim(r.githubNote));
        if (cmd === "init") print(`\nNext: ${c.bold("ctrlwhy connect claude")} to give Claude Code this memory, or ${c.bold("ctrlwhy why <file>:<line>")} to try it.`);
      }
      return 0;
    }
    case "status": {
      const m = await open(flags);
      const s = m.state();
      const rules = m.store.rules();
      if (flags.json) { json({ ...s, rules: { accepted: rules.filter((r) => r.status === "accepted").length, proposed: rules.filter((r) => r.status === "proposed").length }, store: m.store.dir }); return 0; }
      print([
        `## ${path.basename(m.root)}`,
        `Repository   ${m.root}${m.remote ? `  (${m.remote.webBase})` : ""}`,
        `Memory       ${s.commits} commits, ${s.decisions} decisions, ${s.github?.prsFetched || 0} pull requests`,
        `Rules        ${rules.filter((r) => r.status === "accepted").length} accepted, ${rules.filter((r) => r.status === "proposed").length} proposed`,
        `Sessions     ${m.store.sessions().length} recorded`,
        `Last sync    ${s.lastSync ? `${ago(s.lastSync)} (${day(s.lastSync)})` : "never: run ctrlwhy init"}`,
        `Stored in    ${m.store.dir}`,
        s.github?.note ? c.dim(s.github.note) : "",
      ].filter(Boolean).join("\n"));
      return 0;
    }
    case "why": {
      if (!args[0]) throw new Error("Usage: ctrlwhy why <file>[:line[-end]] | <commit> | \"POST /orders\" [field]");
      if (isRequest(args[0])) return whyAnswerCommand(args, flags, c);
      const m = await open(flags);
      await ensureSynced(m, flags);
      const a = await m.why(parseTarget(args[0]));
      if (flags.json) json(a); else print(renderWhy(a));
      return 0;
    }
    case "context": {
      if (!args.length) throw new Error("Usage: ctrlwhy context <files...> [--task \"…\"]");
      const m = await open(flags);
      await ensureSynced(m, flags);
      const a = m.context({ files: args, task: typeof flags.task === "string" ? flags.task : undefined });
      if (flags.json) json(a); else print(renderContext(a));
      return 0;
    }
    case "search": {
      const query = args.join(" ");
      if (!query) throw new Error("Usage: ctrlwhy search <query>");
      const m = await open(flags);
      await ensureSynced(m, flags);
      const hits = m.search(query, Number(flags.limit) || 8);
      if (flags.json) json(hits); else print(renderSearch(query, hits));
      return 0;
    }
    case "history": {
      if (!args[0]) throw new Error("Usage: ctrlwhy history <path>");
      const m = await open(flags);
      await ensureSynced(m, flags);
      const ds = m.history(args[0], Number(flags.limit) || 15);
      if (flags.json) json(ds); else print(renderHistory(args[0], ds));
      return 0;
    }
    case "recent": {
      const m = await open(flags);
      await ensureSynced(m, flags);
      const ds = m.recent(Number(flags.limit) || 10);
      if (flags.json) json(ds); else print(["## Recent decisions", ...ds.map((d) => "\n" + renderDecision(d, { compact: true }))].join("\n"));
      return 0;
    }
    case "packages": {
      const m = await open(flags);
      await ensureSynced(m, flags);
      const list = await explainedComebacks(m, { file: args[0] ? m.rel(args[0]) : undefined });
      if (flags.json) json(list); else print(renderComebacks(list, Number(flags.limit) || 20));
      return 0;
    }
    case "show": {
      const m = await open(flags);
      const d = m.decision(args[0]) || m.decisionForSha(args[0]);
      if (!d) throw new Error(`No decision ${args[0]}`);
      if (flags.json) json(d); else print(renderDecision(d));
      return 0;
    }
    case "test": return testCommand(args, flags, c);
    case "demo": return demoCommand(c);
    case "accept": return acceptCommand(args, flags, c);
    case "blame": return blameCommand(args, flags, c);
    case "check": {
      const m = await open(flags);
      await ensureSynced(m, { ...flags, quiet: flags.quiet || flags.format === "github" });
      const base = typeof flags.base === "string" ? flags.base : undefined;
      const r = await check(m, { staged: Boolean(flags.staged), base });
      if (flags.json) json(r);
      else if (flags.format === "github") {
        const out = renderGitHub(r);
        if (out) process.stdout.write(out + "\n");
        process.stdout.write(renderCheck(r).split("\n")[0].replace(/^## /, "") + "\n");
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Ctrl+Why\n\n${renderCheck(r)}\n\n`, "utf8");
      } else print(renderCheck(r));
      return flags.strict && r.findings.some((f) => f.level !== "info") ? 1 : 0;
    }
    case "ci": {
      const m = await open(flags).catch(() => null);
      const root = m?.root || process.cwd();
      const s = C.ciWorkflow(root, Boolean(flags.force));
      print(`${s.done ? c.teal("✓") : c.coral("✗")} ${s.what}${s.detail ? c.dim(`\n    ${s.detail}`) : ""}`);
      if (s.done) print(`\nCommit it. Every pull request is then checked against this repository's decisions and team rules, with the findings shown on the changed lines.`);
      return s.done ? 0 : 1;
    }
    case "guard": {
      const m = await open(flags);
      const sub = args[0] || "install";
      const s = sub === "remove" || sub === "uninstall" ? C.removePreCommit(m.root) : C.installPreCommit(m.root, Boolean(flags.force));
      print(`${s.done ? c.teal("✓") : c.coral("✗")} ${s.what}${s.detail ? c.dim(`\n    ${s.detail}`) : ""}`);
      return s.done ? 0 : 1;
    }
    case "rules": return rulesCommand(args, flags);
    case "sessions": {
      const m = await open(flags);
      const list = m.store.sessions().slice(-(Number(flags.limit) || 15)).reverse();
      if (flags.json) json(list); else print(renderSessions(list));
      return 0;
    }
    case "learn": {
      const m = await open(flags);
      let n = 0;
      for (const s of m.store.sessions()) n += learnFromSession(m.store, s.id, (f) => m.rel(f)).length;
      print(n ? `Proposed ${n} new rule${n === 1 ? "" : "s"}. Review ${n === 1 ? "it" : "them"} with ${c.bold("ctrlwhy rules review")}.` : "Nothing new to learn from recorded sessions.");
      return 0;
    }
    case "connect": return connectCommand(args, flags);
    case "disconnect": {
      const m = await open(flags).catch(() => null);
      const root = m?.root || process.cwd();
      const scope: C.Scope = flags.project ? "project" : "user";
      for (const s of C.disconnectClaude(scope, root)) print(`${s.done ? c.teal("✓") : c.dim("·")} ${s.what}${s.detail ? c.dim(`  ${s.detail}`) : ""}`);
      return 0;
    }
    case "skill": {
      const m = await open(flags).catch(() => null);
      const s = C.installSkill(flags.project ? "project" : "user", m?.root || process.cwd(), "claude");
      print(`${c.teal("✓")} ${s.what}${c.dim(`  ${s.detail}`)}`);
      return 0;
    }
    case "export":
    case "share": {
      const m = await open(flags);
      await ensureSynced(m, flags);
      const format = flags.format === "json" ? "json" : "md";
      const out = exportMemory(m, format);
      if (cmd === "share" || flags.out) {
        const file = typeof flags.out === "string" ? flags.out : path.join(m.root, ".ctrlwhy", "memory.md");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, out, "utf8");
        print(`${c.teal("✓")} Wrote ${file}${cmd === "share" ? "\nCommit it so teammates and their agents share the same rules. Agents find it through AGENTS.md (run ctrlwhy connect agents)." : ""}`);
      } else process.stdout.write(out);
      return 0;
    }
    case "ui": {
      const m = await open(flags);
      await ensureSynced(m, flags);
      await startUi(m, { port: Number(flags.port) || 0, open: !flags["no-open"] });
      return -1;
    }
    case "doctor": return doctor(flags);
    case "reset": {
      const m = await open(flags);
      if (!flags.yes) {
        const a = await ask(`Forget everything Ctrl+Why stored for ${m.root} (decisions, rules, sessions)? Type "yes": `);
        if (a !== "yes") { print("Nothing changed."); return 0; }
      }
      m.store.reset();
      print(`${c.teal("✓")} Forgot ${m.root}. Run ctrlwhy init to read it again.`);
      return 0;
    }
    case "repos": {
      const list = listStores();
      if (flags.json) json(list); else print(list.length ? list.map((s) => `- ${s.state?.root || s.repoId}: ${s.state?.decisions ?? 0} decisions, last sync ${s.state?.lastSync ? ago(s.state.lastSync) : "never"}`).join("\n") : "No repositories yet.");
      return 0;
    }
    default:
      print(`Unknown command "${cmd}".\n\n${HELP}`);
      return 2;
  }
}

async function rulesCommand(args: string[], flags: Flags): Promise<number> {
  const m = await open(flags);
  const sub = args[0] || "list";
  if (sub === "list" || sub === "ls") {
    const want = typeof flags.status === "string" ? flags.status : "all";
    const rules = m.store.rules().filter((r) => want === "all" || r.status === want);
    if (flags.json) { json(rules); return 0; }
    if (!rules.length) { print("No rules yet. They are proposed from agent sessions (ctrlwhy connect claude), or add one: ctrlwhy rules add \"…\""); return 0; }
    for (const status of ["accepted", "proposed", "rejected"] as const) {
      const list = rules.filter((r) => r.status === status);
      if (list.length) print(`## ${status[0].toUpperCase() + status.slice(1)} (${list.length})\n` + list.map((r) => renderRule(r, status === "proposed")).join("\n") + "\n");
    }
    return 0;
  }
  if (sub === "add") {
    const text = args.slice(1).join(" ").trim();
    if (!text) throw new Error('Usage: ctrlwhy rules add "<rule>" [--path glob] [--said "user words"]');
    const said = typeof flags.said === "string" ? flags.said : "";
    const { rule, created } = upsertRule(m.store, {
      text, why: typeof flags.why === "string" ? flags.why : undefined, paths: typeof flags.path === "string" ? flags.path.split(",") : [],
      origin: "user", status: "accepted", forbid: typeof flags.forbid === "string" ? flags.forbid : undefined,
      evidence: [{ kind: "user", quote: said || text, at: new Date().toISOString() }],
    });
    print(`${c.teal("✓")} ${created ? "Added" : "Strengthened"} (accepted):\n${renderRule(rule)}`);
    return 0;
  }
  if (sub === "accept" || sub === "reject") {
    const r = setRule(m.store, args[1] || "", { status: sub === "accept" ? "accepted" : "rejected" });
    if (!r) throw new Error(`No rule ${args[1]}`);
    print(`${c.teal("✓")} ${sub === "accept" ? "Accepted" : "Rejected"}: ${r.text}`);
    return 0;
  }
  if (sub === "delete" || sub === "rm") {
    if (!deleteRule(m.store, args[1] || "")) throw new Error(`No rule ${args[1]}`);
    print(`${c.teal("✓")} Deleted ${args[1]}`);
    return 0;
  }
  if (sub === "review") {
    const proposed = m.store.rules().filter((r) => r.status === "proposed");
    if (!proposed.length) { print("No proposed rules to review."); return 0; }
    if (!process.stdin.isTTY) { print(proposed.map((r) => renderRule(r, true)).join("\n") + "\n\nAccept with: ctrlwhy rules accept <id>"); return 0; }
    for (const r of proposed) {
      print("\n" + renderRule(r, true));
      const a = (await ask(c.teal("Accept? [y]es / [n]o / [e]dit / [s]kip / [q]uit: "))).toLowerCase();
      if (a === "q") break;
      if (a === "y") { setRule(m.store, r.id, { status: "accepted" }); print(c.teal("  accepted")); }
      else if (a === "n") { setRule(m.store, r.id, { status: "rejected" }); print(c.dim("  rejected")); }
      else if (a === "e") {
        const text = await ask("  New wording: ");
        if (text) { setRule(m.store, r.id, { text, status: "accepted" }); print(c.teal("  edited and accepted")); }
      }
    }
    return 0;
  }
  throw new Error(`Unknown rules command "${sub}"`);
}

async function connectCommand(args: string[], flags: Flags): Promise<number> {
  if (!args[0]) {
    print(`Which coding agent? ${c.bold("ctrlwhy connect <agent>")}\n\n  claude     Claude Code: MCP server, a briefing before each edit, a stop before undoing a decision\n  cursor     Cursor: MCP server and a project rule\n  codex      Codex: MCP server and AGENTS.md\n  windsurf   Windsurf: MCP server\n  vscode     Copilot in VS Code (the Ctrl+Why extension does this for you)\n  agents     Any other agent: instructions in AGENTS.md\n  all        Claude Code, Cursor, Codex and Windsurf`);
    return 1;
  }
  const target = args[0].toLowerCase();
  const m = await open(flags).catch(() => null);
  const root = m?.root || process.cwd();
  const scope: C.Scope = flags.project ? "project" : "user";
  let steps: C.Step[] = [];
  if (target === "claude" || target === "claude-code") steps = C.connectClaude({ scope, root, hooks: !flags["no-hooks"], skill: !flags["no-skill"] });
  else if (target === "cursor") steps = C.connectCursor(scope, root);
  else if (target === "codex") steps = C.connectCodex(root);
  else if (target === "windsurf") steps = C.connectWindsurf();
  else if (target === "vscode" || target === "copilot") steps = C.connectVSCode();
  else if (target === "agents") steps = [C.agentsSnippet(root), C.installSkill("project", root, "agents")];
  else if (target === "all") steps = [...C.connectClaude({ scope, root }), ...C.connectCursor(scope, root), ...C.connectCodex(root), ...C.connectWindsurf()];
  else throw new Error(`Unknown agent "${target}". Try: claude, cursor, codex, windsurf, vscode, agents, all`);
  if (flags.json) { json(steps); return 0; }
  for (const s of steps) print(`${s.done ? c.teal("✓") : c.coral("✗")} ${s.what}${s.detail ? c.dim(`\n    ${s.detail}`) : ""}`);
  if (m && !m.state().lastSync) {
    print(c.dim("\nReading this repository's history now, so the memory is ready…"));
    const r = await m.sync({});
    print(`${c.teal("✓")} ${r.commits} commits, ${r.decisions} decisions.`);
  }
  if (target.startsWith("claude")) print(`\nStart (or restart) Claude Code in this repository. It now gets a briefing at the start of each session and before editing each file, the ${c.bold("ctrlwhy")} tools (context, why, search, check, remember), and a stop before an edit that would undo a decision.`);
  return steps.every((s) => s.done) ? 0 : 1;
}

async function doctor(flags: Flags): Promise<number> {
  const lines: string[] = [`## Ctrl+Why ${VERSION} doctor`];
  const ok = (b: boolean, s: string) => lines.push(`${b ? c.teal("✓") : c.coral("✗")} ${s}`);
  const { execFileSync } = await import("node:child_process");
  try { ok(true, `git ${execFileSync("git", ["--version"], { encoding: "utf8" }).trim().replace("git version ", "")}`); } catch { ok(false, "git not found on PATH"); }
  ok(true, `Node ${process.version}, store at ${ctrlwhyHome()}`);
  const m = await open(flags).catch(() => null);
  if (m) {
    const s = m.state();
    ok(Boolean(s.lastSync), `Repository ${m.root}: ${s.commits} commits, ${s.decisions} decisions${s.lastSync ? "" : " (not read yet: ctrlwhy init)"}`);
    if (m.remote?.isGitHub) {
      await m.githubClient();
      ok(Boolean(m.github?.token), m.github?.token ? `GitHub token found (${m.github.source}); pull requests can be read` : "No GitHub token: set GITHUB_TOKEN, run `gh auth login`, or pass --git-credential to use git's stored login");
    } else if (m.remote && isGitLabHost(m.remote.host)) {
      await m.gitlabClient();
      ok(Boolean(m.gitlab?.token), m.gitlab?.token ? `GitLab token found (${m.gitlab.source}); merge requests can be read` : "No GitLab token: set GITLAB_TOKEN or CTRLWHY_GITLAB_TOKEN, or pass --git-credential to use git's stored login");
    } else ok(true, m.remote ? `Remote ${m.remote.host} (not GitHub or GitLab: commit history only)` : "No remote: commit history only");
  } else ok(false, "Not inside a git repository");
  const claudeSettings = C.claudeSettingsFile("user", process.cwd());
  const hooked = fs.existsSync(claudeSettings) && /ctrlwhy|aveth/.test(fs.readFileSync(claudeSettings, "utf8"));
  ok(hooked, hooked ? "Claude Code hooks installed (user settings)" : "Claude Code hooks not installed: ctrlwhy connect claude");
  print(lines.join("\n"));
  return 0;
}

// `ctrlwhy test | head`: whoever was reading has had enough. The work goes on, and its exit code still counts.
for (const s of [process.stdout, process.stderr]) s.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE" && e.code !== "EOF") throw e; });

main(process.argv.slice(2)).then((code) => {
  if (code >= 0) process.exitCode = code;
}, (e: Error) => {
  process.stderr.write(`${c.coral("ctrlwhy:")} ${e.message}\n`);
  process.exitCode = 1;
});
