import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CLI, makeRepo, tempDir } from "./fixture.mjs";

// A home folder of its own, so nothing here touches the real ~/.ctrlwhy, ~/.claude or ~/.cursor.
const HOME = tempDir("home");
const ENV = { ...process.env, CTRLWHY_HOME: path.join(HOME, ".ctrlwhy"), CTRLWHY_GITHUB: "off", USERPROFILE: HOME, HOME, CLAUDE_CONFIG_DIR: path.join(HOME, ".claude"), NO_COLOR: "1" };
const run = (args, cwd, input) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: ENV, input, encoding: "utf8", windowsHide: true });

let repo;
before(() => {
  repo = makeRepo();
  const r = run(["init"], repo.dir);
  assert.equal(r.status, 0, r.stderr);
});

describe("the CLI", () => {
  it("prints its version for --version, -v and version, and its help with no command", () => {
    const version = JSON.parse(fs.readFileSync(path.join(path.dirname(CLI), "..", "package.json"), "utf8")).version;
    for (const args of [["--version"], ["-v"], ["version"]]) {
      const r = run(args, repo.dir);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), version, args.join(" "));
    }
    assert.match(run([], repo.dir).stdout, /Usage: ctrlwhy <command>/);
    assert.match(run(["--help"], repo.dir).stdout, /Usage: ctrlwhy <command>/);
  });

  it("answers why, context, search, history and status", () => {
    const why = run(["why", "src/db.ts:5"], repo.dir);
    assert.equal(why.status, 0, why.stderr);
    assert.match(why.stdout, /exhausted the database's max_connections/);
    assert.match(why.stdout, /looked past 1 formatting\/move commit/);
    const ctx = run(["context", "src/api.ts"], repo.dir).stdout;
    assert.match(ctx, /docs\/api\.md \(4 of 4 changes\)/);
    assert.doesNotMatch(ctx, /no reason was written down/, "unexplained changes are not presented as decisions");
    assert.match(run(["search", "redis latency"], repo.dir).stdout, /Add redis cache|Revert/);
    assert.match(run(["history", "src"], repo.dir).stdout, /Decisions about src/);
    const st = JSON.parse(run(["status", "--json"], repo.dir).stdout);
    assert.ok(st.decisions >= 4, `decisions: ${st.decisions}`);
  });

  it("checks working-tree changes and exits non-zero with --strict", () => {
    const file = path.join(repo.dir, "src/db.ts");
    const original = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, original + "export const pool = createPool({ size: 20, idleTimeoutMillis: 30000 });\n");
    const r = run(["check", "--strict"], repo.dir);
    fs.writeFileSync(file, original);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /Brings back code/);
  });

  it("adds, lists and accepts rules", () => {
    const add = run(["rules", "add", "Use pnpm, not npm", "--said", "always use pnpm here", "--why", "The lockfile is pnpm's."], repo.dir);
    assert.equal(add.status, 0, add.stderr);
    const list = JSON.parse(run(["rules", "--json"], repo.dir).stdout);
    assert.ok(list.some((r) => r.text === "Use pnpm, not npm" && r.status === "accepted"));
  });

  it("exports the team memory", () => {
    const md = run(["export"], repo.dir).stdout;
    assert.match(md, /# Team memory/);
    assert.match(md, /Use pnpm, not npm/);
    assert.doesNotMatch(md, /\{r[0-9a-f]+\}/, "no internal rule ids in the shared file");
  });
});

describe("Claude Code hooks", () => {
  const hook = (event, payload) => {
    const r = run(["hook", event], repo.dir, JSON.stringify({ session_id: "hook-test", cwd: repo.dir, hook_event_name: event, ...payload }));
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout) : null;
  };

  it("briefs the session, then each file once before it is edited", () => {
    const start = hook("SessionStart", { source: "startup" });
    assert.match(start.hookSpecificOutput.additionalContext, /Ctrl\+Why memory for this repository/);
    assert.match(start.hookSpecificOutput.additionalContext, /Use pnpm, not npm/);
    assert.match(start.hookSpecificOutput.additionalContext, /Why: The lockfile is pnpm's\./);
    assert.doesNotMatch(start.hookSpecificOutput.additionalContext, /\{r[0-9a-f]+\}/, "Ctrl+Why's internal rule ids stay out of the brief");
    const pre = hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(repo.dir, "src", "db.ts"), old_string: "a", new_string: "b" } });
    assert.equal(pre.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(pre.hookSpecificOutput.additionalContext, /Do not reintroduce the connection pool/);
    assert.equal(hook("PreToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(repo.dir, "src", "db.ts") } }), null);
  });

  it("knows a file by a path that goes through a link to the repository", () => {
    // /tmp on a Mac is a link, and git answers with the real folder.
    const link = path.join(tempDir("link"), "repo");
    fs.symlinkSync(repo.dir, link, "junction");
    const at = (name, tool_input) => hook("PreToolUse", { session_id: `link-${name}`, cwd: link, tool_name: "Edit", tool_input });
    const brief = at("brief", { file_path: path.join(link, "src", "db.ts"), old_string: "a", new_string: "b" });
    assert.match(brief?.hookSpecificOutput.additionalContext ?? "", /before you edit src\/db\.ts/);
    const stop = at("stop", { file_path: path.join(link, "src", "db.ts"), old_string: "x", new_string: "export const pool = createPool({ size: 20, idleTimeoutMillis: 30000 });" });
    assert.match(stop?.hookSpecificOutput.permissionDecisionReason ?? "", /this edit to src\/db\.ts/);
  });

  it("stops the first edit that brings back code a decision removed, with the reason, then lets it through", () => {
    const file = path.join(repo.dir, "src", "db.ts");
    const edit = { session_id: "stop-test", tool_name: "Edit", tool_input: { file_path: file, old_string: "x", new_string: "export const pool = createPool({ size: 20, idleTimeoutMillis: 30000 });" } };
    const first = hook("PreToolUse", edit);
    assert.equal(first.hookSpecificOutput.permissionDecision, "deny");
    assert.match(first.hookSpecificOutput.permissionDecisionReason, /Brings back code that "Use a single connection instead of a pool" removed/);
    assert.match(first.hookSpecificOutput.permissionDecisionReason, /max_connections/);
    assert.match(first.hookSpecificOutput.permissionDecisionReason, /ask before going ahead/);
    // The user confirmed, so the agent tries again: this time the edit goes through.
    const again = hook("PreToolUse", edit);
    assert.notEqual(again?.hookSpecificOutput?.permissionDecision, "deny");
    // Rewriting the whole file with the same code, in another style, is caught too.
    const content = fs.readFileSync(file, "utf8") + "\nexport const pool = createPool( { size: 20, idleTimeoutMillis: 30000 } )\n";
    const write = hook("PreToolUse", { session_id: "stop-write", tool_name: "Write", tool_input: { file_path: file, content } });
    assert.equal(write.hookSpecificOutput.permissionDecision, "deny");
    // An ordinary edit is not stopped; it gets the briefing instead.
    const plain = hook("PreToolUse", { session_id: "stop-plain", tool_name: "Edit", tool_input: { file_path: file, old_string: "x", new_string: "// a comment about the query helper" } });
    assert.equal(plain.hookSpecificOutput.permissionDecision, undefined);
    assert.match(plain.hookSpecificOutput.additionalContext, /Ctrl\+Why, before you edit src\/db\.ts/);
  });

  it("stops an agent that puts back a package whose file needs its section to be read", () => {
    const project = makeRepo();
    const maven = (id, version) => `    <dependency>\n      <groupId>org.demo</groupId>\n      <artifactId>${id}</artifactId>\n      <version>${version}</version>\n    </dependency>\n`;
    const files = {
      "Pipfile": (deps) => `[[source]]\nname = "pypi"\n\n[packages]\nclick = "*"\n${deps ? 'requests = "*"\n' : ""}\n[scripts]\nlint = "ruff check"\n`,
      "environment.yml": (deps) => `name: demo\nchannels:\n  - conda-forge\ndependencies:\n  - numpy=1.26\n${deps ? "  - requests=2.31\n" : ""}`,
      "pom.xml": (deps) => `<project>\n  <dependencies>\n${maven("stable", "1.0")}${deps ? maven("requests", "1.0") : ""}  </dependencies>\n</project>\n`,
    };
    for (const [name, text] of Object.entries(files)) project.write(name, text(true));
    project.commit("Add an HTTP client");
    for (const [name, text] of Object.entries(files)) project.write(name, text(false));
    project.commit("Drop requests\n\nWe removed it because the app now runs offline and must never call the network.");
    assert.equal(run(["init"], project.dir).status, 0);
    let n = 0;
    const edit = (name, old_string, new_string) => hook("PreToolUse", { session_id: `packages-${n++}`, cwd: project.dir, tool_name: "Edit", tool_input: { file_path: path.join(project.dir, name), old_string, new_string } })?.hookSpecificOutput;
    const stopped = (out) => {
      assert.equal(out?.permissionDecision, "deny");
      assert.match(out.permissionDecisionReason, /(?:Adds back requests, which|Brings back code that) "Drop requests" removed/);
      assert.match(out.permissionDecisionReason, /must never call the network/);
    };
    const passes = (out) => assert.notEqual(out?.permissionDecision, "deny", out?.permissionDecisionReason);

    stopped(edit("Pipfile", 'click = "*"', 'click = "*"\nrequests = ">=2"'));
    stopped(edit("environment.yml", "  - numpy=1.26\n", "  - numpy=1.26\n  - requests\n"));
    stopped(edit("pom.xml", "  </dependencies>", `${maven("requests", "2.0")}  </dependencies>`));
    // Changing one word of a line counts too: the edit itself never shows a whole package.
    stopped(edit("environment.yml", "numpy", "requests"));
    stopped(edit("pom.xml", "<artifactId>stable", "<artifactId>requests"));
    // Rewriting the whole file is caught as well.
    stopped(hook("PreToolUse", { session_id: "packages-write", cwd: project.dir, tool_name: "Write", tool_input: { file_path: path.join(project.dir, "Pipfile"), content: files.Pipfile(true) } })?.hookSpecificOutput);

    // The same word where it is not a package, and a new version of a package that stayed.
    passes(edit("Pipfile", 'lint = "ruff check"', 'lint = "ruff check"\nrequests = "python get.py"'));
    passes(edit("environment.yml", "  - conda-forge\n", "  - conda-forge\n  - requests\n"));
    passes(edit("Pipfile", 'click = "*"', 'click = ">=8"'));
    // Someone put it back already and has not committed yet: a later edit elsewhere is not to blame for it.
    for (const [name, text] of Object.entries(files)) project.write(name, text(true));
    passes(edit("Pipfile", 'click = "*"', 'click = ">=8"'));
    passes(edit("environment.yml", "numpy=1.26", "numpy=2.0"));
    passes(edit("pom.xml", "<artifactId>stable</artifactId>\n      <version>1.0", "<artifactId>stable</artifactId>\n      <version>1.1"));
  });

  it("learns from a failed command and a correction, and tells the user", () => {
    hook("PostToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(repo.dir, "src", "db.ts") }, tool_response: {} });
    assert.equal(hook("PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "yarn test" }, error: "Exit code 1\nerror Command \"test\" not found." }), null);
    hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "pnpm vitest run" }, tool_response: { stdout: "ok" } });
    hook("UserPromptSubmit", { prompt: "No, never edit the driver directly. Always go through src/db.ts." });
    const stop = hook("Stop", { stop_hook_active: false });
    assert.match(stop.systemMessage, /noticed 2 things worth remembering/);
    const proposed = JSON.parse(run(["rules", "--status", "proposed", "--json"], repo.dir).stdout);
    assert.ok(proposed.some((r) => /use `pnpm vitest run`, not `yarn test`/.test(r.text)));
    assert.ok(proposed.some((r) => /never edit the driver directly/.test(r.text)));
    // Once accepted, the rule is given to the agent when it is about to repeat the mistake.
    const cmdRule = proposed.find((r) => r.signature?.command === "yarn test");
    assert.equal(run(["rules", "accept", cmdRule.id], repo.dir).status, 0);
    const pre = hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "yarn test" } });
    assert.match(pre.hookSpecificOutput.additionalContext, /team rule: To test in this repository, use `pnpm vitest run`/);
    hook("SessionEnd", { reason: "prompt_input_exit" });
    const sessions = JSON.parse(run(["sessions", "--json"], repo.dir).stdout);
    const s = sessions.find((x) => x.id === "hook-test");
    assert.equal(s.failures, 1);
    assert.equal(s.corrections, 1);
    assert.ok(s.endedAt);
  });

  it("returns quickly: hooks run on every tool call", () => {
    const started = Date.now();
    hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "" } });
    const ms = Date.now() - started;
    assert.ok(ms < 2000, `a hook took ${ms} ms; it must not hold the agent up`);
  });

  it("stays silent and succeeds outside a git repository", () => {
    const r = spawnSync(process.execPath, [CLI, "hook", "PreToolUse"], { cwd: HOME, env: ENV, input: JSON.stringify({ cwd: HOME, tool_name: "Edit", tool_input: { file_path: "x" } }), encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  });
});

describe("the MCP server (official SDK client)", () => {
  let client;
  before(async () => {
    client = new Client({ name: "ctrlwhy-test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp", "--repo", repo.dir], env: ENV, stderr: "ignore" }));
  });
  after(async () => { await client?.close(); });

  it("lists its tools with read-only hints", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["check", "context", "explain_commit", "history", "record_decision", "remember", "rules", "search", "status", "why"]);
    assert.equal(tools.find((t) => t.name === "why").annotations.readOnlyHint, true);
    assert.match(client.getInstructions() || "", /call context with those files/);
  });

  it("answers why and context with exact quotes", async () => {
    const why = await client.callTool({ name: "why", arguments: { file: "src/db.ts", line: 5 } });
    assert.ok(!why.isError);
    assert.match(why.content[0].text, /exhausted the database's max_connections/);
    const ctx = await client.callTool({ name: "context", arguments: { files: ["src/db.ts"], task: "add pooling" } });
    assert.match(ctx.content[0].text, /Before you change src\/db\.ts/);
    assert.match(ctx.content[0].text, /Use pnpm, not npm/);
  });

  it("remembers a rule the user asked for, accepted at once", async () => {
    const r = await client.callTool({ name: "remember", arguments: { rule: "Run migrations with make migrate", user_said: "always use make migrate for migrations" } });
    assert.match(r.content[0].text, /\(accepted\)/);
    const rules = await client.callTool({ name: "rules", arguments: {} });
    assert.match(rules.content[0].text, /make migrate/);
  });

  it("reads a commit closely and records the decision only with real quotes", async () => {
    const e = await client.callTool({ name: "explain_commit", arguments: { commit: repo.shas.squash } });
    assert.match(e.content[0].text, /Tokens expired mid-session/);
    const rec = await client.callTool({ name: "record_decision", arguments: { commit: repo.shas.squash, title: "Refresh tokens instead of longer sessions", why: ["Tokens expired mid-session, so users were logged out while typing", "it saves money"] } });
    assert.match(rec.content[0].text, /Dropped 1 quote/);
  });

  it("returns errors as tool results, not crashes", async () => {
    const r = await client.callTool({ name: "why", arguments: { file: "nope/missing.ts", line: 1 } });
    assert.equal(r.isError, true);
    const resources = await client.listResources();
    assert.ok(resources.resources.some((x) => x.uri === "ctrlwhy://rules"));
    const read = await client.readResource({ uri: "ctrlwhy://rules" });
    assert.match(read.contents[0].text, /make migrate/);
  });
});

describe("connecting Claude Code (project scope, sandboxed home)", () => {
  it("writes hooks, the MCP server and the skill, and removes them again", () => {
    const r = run(["connect", "claude", "--project"], repo.dir);
    assert.ok(r.status === 0 || /claude/.test(r.stdout), r.stdout + r.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(repo.dir, ".claude", "settings.local.json"), "utf8"));
    for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd"]) {
      const h = settings.hooks[ev][0].hooks[0];
      assert.equal(h.type, "command");
      assert.equal(h.command, process.execPath);
      assert.deepEqual(h.args.slice(-2), ["hook", ev]);
    }
    assert.ok(fs.existsSync(path.join(repo.dir, ".claude", "skills", "ctrlwhy", "SKILL.md")));
    const mcp = JSON.parse(fs.readFileSync(path.join(repo.dir, ".mcp.json"), "utf8"));
    assert.ok(mcp.mcpServers.ctrlwhy);
    assert.notEqual(mcp.mcpServers.ctrlwhy.command, "npx", "runs this copy, not a package from the npm registry");
    // Connecting again replaces our entries instead of adding duplicates.
    run(["connect", "claude", "--project"], repo.dir);
    const again = JSON.parse(fs.readFileSync(path.join(repo.dir, ".claude", "settings.local.json"), "utf8"));
    assert.equal(again.hooks.PreToolUse.length, 1);
    const d = run(["disconnect", "claude", "--project"], repo.dir);
    assert.equal(d.status, 0);
    const gone = JSON.parse(fs.readFileSync(path.join(repo.dir, ".claude", "settings.local.json"), "utf8"));
    assert.deepEqual(gone.hooks, {});
    assert.ok(!fs.existsSync(path.join(repo.dir, ".claude", "skills", "ctrlwhy")));
  });

  it("knows its own hooks when its folder is not called ctrlwhy", () => {
    const at = fs.mkdtempSync(path.join(os.tmpdir(), "a-clone-"));
    const cli = path.join(at, "dist", "cli.js");
    fs.mkdirSync(path.dirname(cli));
    fs.copyFileSync(CLI, cli);
    fs.copyFileSync(path.join(path.dirname(CLI), "..", "package.json"), path.join(at, "package.json"));
    const go = (what) => spawnSync(process.execPath, [cli, what, "claude", "--project"], { cwd: repo.dir, env: ENV, encoding: "utf8", windowsHide: true });
    const hooks = () => JSON.parse(fs.readFileSync(path.join(repo.dir, ".claude", "settings.local.json"), "utf8")).hooks;
    go("connect");
    go("connect");
    assert.equal(hooks().PreToolUse.length, 1);
    go("disconnect");
    assert.deepEqual(hooks(), {});
  });

  it("keeps other people's hooks when it connects", () => {
    const file = path.join(repo.dir, ".claude", "settings.local.json");
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-linter" }] }] }, model: "x" }));
    run(["connect", "claude", "--project", "--no-skill"], repo.dir);
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(s.model, "x");
    assert.ok(s.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.command === "my-linter")));
    assert.ok(s.hooks.PreToolUse.some((g) => g.hooks.some((h) => (h.args || []).includes("hook"))));
    run(["disconnect", "claude", "--project"], repo.dir);
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(after.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.command === "my-linter")));
  });

  it("replaces what the version named aveth set up, instead of adding a second copy", () => {
    const file = path.join(repo.dir, ".claude", "settings.local.json");
    const oldHook = { type: "command", command: "node", args: ["/x/avethai.aveth-code-0.2.0/dist/cli.js", "hook", "PreToolUse"] };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Edit", hooks: [oldHook] }] }, permissions: { allow: ["mcp__aveth__why", "Bash(ls)"] } }));
    const oldSkill = path.join(repo.dir, ".claude", "skills", "aveth");
    fs.mkdirSync(oldSkill, { recursive: true });
    fs.writeFileSync(path.join(oldSkill, "SKILL.md"), "---\nname: aveth\ndescription: old\n---\n");
    fs.writeFileSync(path.join(repo.dir, "AGENTS.md"), "# Notes\n\n<!-- aveth:start -->\nold\n<!-- aveth:end -->\n");
    fs.mkdirSync(path.join(repo.dir, ".cursor", "rules"), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { aveth: { command: "node" }, other: { command: "x" } } }));
    fs.writeFileSync(path.join(repo.dir, ".cursor", "rules", "aveth.mdc"), "---\ndescription: Repository memory (decisions, reasons, team rules) from Aveth\n---\n");

    run(["connect", "claude", "--project"], repo.dir);
    run(["connect", "cursor", "--project"], repo.dir);
    run(["connect", "agents"], repo.dir);

    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    const ours = s.hooks.PreToolUse.flatMap((g) => g.hooks).filter((h) => (h.args || []).includes("hook"));
    assert.equal(ours.length, 1, "one hook, not the old one and a new one");
    assert.ok(!JSON.stringify(s).includes("avethai.aveth-code-0.2.0"));
    assert.ok(!s.permissions.allow.includes("mcp__aveth__why") && s.permissions.allow.includes("mcp__ctrlwhy__why") && s.permissions.allow.includes("Bash(ls)"));
    assert.ok(!fs.existsSync(oldSkill) && fs.existsSync(path.join(repo.dir, ".claude", "skills", "ctrlwhy", "SKILL.md")));
    const agents = fs.readFileSync(path.join(repo.dir, "AGENTS.md"), "utf8");
    assert.ok(agents.includes("<!-- ctrlwhy:start -->") && !agents.includes("aveth:start") && agents.startsWith("# Notes"));
    const cursor = JSON.parse(fs.readFileSync(path.join(repo.dir, ".cursor", "mcp.json"), "utf8"));
    assert.ok(cursor.mcpServers.ctrlwhy && !cursor.mcpServers.aveth && cursor.mcpServers.other);
    assert.ok(!fs.existsSync(path.join(repo.dir, ".cursor", "rules", "aveth.mdc")) && fs.existsSync(path.join(repo.dir, ".cursor", "rules", "ctrlwhy.mdc")));
    run(["disconnect", "claude", "--project"], repo.dir);
    for (const f of ["AGENTS.md", ".cursor"]) fs.rmSync(path.join(repo.dir, f), { recursive: true, force: true });
    fs.rmSync(path.join(repo.dir, ".agents"), { recursive: true, force: true });
  });

  it("points agents connected from an extension folder at the current command, and leaves the rest alone", () => {
    const home = tempDir("repoint");
    const stale = path.join(home, ".vscode", "extensions", "avethai.aveth-code-0.3.0", "dist", "cli.js");
    fs.mkdirSync(path.join(home, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { ctrlwhy: { command: "node", args: [stale, "mcp"] }, other: { command: "x" } } }));
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), `model = "x"\n\n[mcp_servers.ctrlwhy]\ncommand = "node"\nargs = ${JSON.stringify([stale, "mcp"])}\n`);
    fs.mkdirSync(path.join(home, ".codeium", "windsurf"), { recursive: true });
    const windsurf = path.join(home, ".codeium", "windsurf", "mcp_config.json");
    fs.writeFileSync(windsurf, JSON.stringify({ mcpServers: { ctrlwhy: { command: "node", args: ["/elsewhere/ctrlwhy.js", "mcp"] } } }));
    const lib = JSON.stringify(path.join(path.dirname(CLI), "lib.js"));
    const script = `const { connect: c } = require(${lib}); const f = c.inExtensionFolder;
      const n = (w) => c.repointMcpServers(undefined, f, w).length;
      console.log(JSON.stringify({ found: n(false), fixed: n(true), left: n(false) }));`;
    const r = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", windowsHide: true });
    assert.deepEqual(JSON.parse(r.stdout.trim()), { found: 2, fixed: 2, left: 0 }, r.stderr);
    const cursor = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"));
    assert.ok(!JSON.stringify(cursor).includes("aveth-code-0.3.0") && cursor.mcpServers.ctrlwhy.args.includes("mcp") && cursor.mcpServers.other);
    const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.ok(toml.startsWith('model = "x"') && toml.includes("[mcp_servers.ctrlwhy]") && !toml.includes("aveth-code-0.3.0"));
    assert.match(fs.readFileSync(windsurf, "utf8"), /elsewhere/, "an entry that does not run from an extension folder is left alone");
    // Connecting Codex again replaces its table whole (its args line holds a "[", which once cut the table short).
    const proj = tempDir("codexproj");
    const again = `const { connect: c } = require(${lib}); c.connectCodex(${JSON.stringify(proj)}); c.connectCodex(${JSON.stringify(proj)});`;
    spawnSync(process.execPath, ["-e", again], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8", windowsHide: true });
    const twice = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.equal(twice.match(/\[mcp_servers\.ctrlwhy\]/g).length, 1, twice);
    assert.ok(!/^\s*\["/m.test(twice) && twice.startsWith('model = "x"'), twice);
  });

  it("keeps reading the memory an older version stored in ~/.aveth", () => {
    const home = tempDir("oldhome");
    const env = { ...process.env, CTRLWHY_HOME: "", AVETH_HOME: "", CTRLWHY_GITHUB: "off", USERPROFILE: home, HOME: home, NO_COLOR: "1" };
    fs.mkdirSync(path.join(home, ".aveth"));
    const r = spawnSync(process.execPath, [CLI, "doctor"], { cwd: repo.dir, env, encoding: "utf8", windowsHide: true });
    assert.match(r.stdout, new RegExp(`store at ${path.join(home, ".aveth").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
    const fresh = tempDir("newhome");
    const r2 = spawnSync(process.execPath, [CLI, "doctor"], { cwd: repo.dir, env: { ...env, USERPROFILE: fresh, HOME: fresh }, encoding: "utf8", windowsHide: true });
    assert.match(r2.stdout, new RegExp(`store at ${path.join(fresh, ".ctrlwhy").replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
    const r3 = spawnSync(process.execPath, [CLI, "doctor"], { cwd: repo.dir, env: { ...env, AVETH_HOME: path.join(fresh, "set-the-old-way") }, encoding: "utf8", windowsHide: true });
    assert.match(r3.stdout, /set-the-old-way/);
  });
});

describe("for teams: pull requests, CI and pre-commit", () => {
  let team;
  const gitEnv = { ...ENV, GIT_AUTHOR_NAME: "Zed", GIT_AUTHOR_EMAIL: "zed@example.com", GIT_COMMITTER_NAME: "Zed", GIT_COMMITTER_EMAIL: "zed@example.com" };
  const git = (args, opts = {}) => spawnSync("git", args, { cwd: team.dir, env: gitEnv, encoding: "utf8", windowsHide: true, ...opts });
  before(() => {
    team = makeRepo();
    assert.equal(run(["init"], team.dir).status, 0);
  });

  it("checks a branch against its base and reports GitHub annotations on the changed line", () => {
    assert.equal(git(["checkout", "-q", "-b", "feature/pool"]).status, 0);
    const file = path.join(team.dir, "src", "db.ts");
    fs.appendFileSync(file, "export const pool = createPool({ size: 20, idleTimeoutMillis: 30000 });\n");
    assert.equal(git(["commit", "-qam", "Bring the pool back for throughput"]).status, 0);
    const summary = path.join(HOME, "summary.md");
    const r = spawnSync(process.execPath, [CLI, "check", "--base", "main", "--format", "github"], { cwd: team.dir, env: { ...ENV, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const lines = fs.readFileSync(file, "utf8").split("\n").length - 1;
    assert.match(r.stdout, new RegExp(`::warning file=src/db\\.ts,line=${lines},title=Ctrl\\+Why%3A conflicts with a decision::Brings back code that "Use a single connection instead of a pool" removed`));
    assert.match(fs.readFileSync(summary, "utf8"), /### Ctrl\+Why/);
    // --strict turns a conflict into a failing check.
    assert.equal(run(["check", "--base", "main", "--strict"], team.dir).status, 1);
    git(["checkout", "-q", "main"]);
  });

  it("writes the CI workflow once, and refuses to overwrite it", () => {
    const r = run(["ci"], team.dir);
    assert.equal(r.status, 0, r.stdout);
    const wf = fs.readFileSync(path.join(team.dir, ".github", "workflows", "ctrlwhy.yml"), "utf8");
    assert.match(wf, /ctrlwhy check --base "origin\/\$\{\{ github\.base_ref \}\}" --format github/);
    assert.match(wf, /fetch-depth: 0/);
    assert.match(wf, /run: npm install -g ctrlwhy$/m, "installs the published package");
    assert.equal(run(["ci"], team.dir).status, 1);
  });

  it("installs a pre-commit check that stops a commit bringing removed code back", () => {
    assert.equal(run(["guard", "install"], team.dir).status, 0);
    const file = path.join(team.dir, "src", "db.ts");
    const original = fs.readFileSync(file, "utf8");
    fs.appendFileSync(file, "export const pool = createPool({ size: 20, idleTimeoutMillis: 30000 });\n");
    git(["add", "src/db.ts"]);
    const blocked = git(["commit", "-m", "Bring the pool back"]);
    assert.notEqual(blocked.status, 0, "the commit should be stopped");
    assert.match(blocked.stdout + blocked.stderr, /Brings back code/);
    const skipped = git(["commit", "--no-verify", "-qm", "Bring the pool back anyway"]);
    assert.equal(skipped.status, 0);
    git(["reset", "-q", "--hard", "HEAD~1"]);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.equal(run(["guard", "remove"], team.dir).status, 0);
  });

  it("lets Claude Code use Ctrl+Why's read-only tools without asking, and takes that back on disconnect", () => {
    run(["connect", "claude", "--project", "--no-skill"], team.dir);
    const file = path.join(team.dir, ".claude", "settings.local.json");
    const s = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(s.permissions.allow.includes("mcp__ctrlwhy__why"));
    assert.ok(!s.permissions.allow.includes("mcp__ctrlwhy__remember"), "tools that write still ask");
    run(["disconnect", "claude", "--project"], team.dir);
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(after.permissions, undefined);
  });
});

describe("the local app (ctrlwhy ui)", () => {
  let child, url;
  before(async () => {
    child = spawn(process.execPath, [CLI, "ui", "--no-open", "--repo", repo.dir], { env: ENV, windowsHide: true });
    url = await new Promise((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (d) => { out += d; const m = out.match(/(http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+)/); if (m) resolve(m[1]); });
      setTimeout(() => reject(new Error("ui did not start: " + out)), 20000);
    });
  });
  after(() => child?.kill());

  const request = (u, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request(u, { method, headers }, (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve({ status: res.statusCode, body: d })); });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });

  it("serves the app only with the token, only for localhost", async () => {
    const page = await request(url);
    assert.equal(page.status, 200);
    assert.match(page.body, /Ctrl\+Why/);
    assert.match(page.body, /data:image\/png;base64,/);
    const u = new URL(url);
    assert.equal((await request(`${u.origin}/`)).status, 403);
    assert.equal((await request(url, { headers: { host: "evil.example" } })).status, 403);
  });

  it("answers API calls with the token and refuses them without", async () => {
    const u = new URL(url);
    const token = u.searchParams.get("t");
    const ok = await request(`${u.origin}/api`, { method: "POST", headers: { "content-type": "application/json", "x-ctrlwhy-token": token }, body: JSON.stringify({ method: "status", params: {} }) });
    assert.ok(JSON.parse(ok.body).result.state.decisions >= 4);
    const why = await request(`${u.origin}/api`, { method: "POST", headers: { "x-ctrlwhy-token": token }, body: JSON.stringify({ method: "why", params: { file: "src/db.ts", line: 5 } }) });
    assert.match(why.body, /max_connections/);
    const denied = await request(`${u.origin}/api`, { method: "POST", body: JSON.stringify({ method: "status" }) });
    assert.equal(denied.status, 403);
  });

  it("keeps a rule's text, scope and reason when the app accepts or retires it", async () => {
    const u = new URL(url);
    const api = async (method, params) => JSON.parse((await request(`${u.origin}/api`, { method: "POST", headers: { "x-ctrlwhy-token": u.searchParams.get("t") }, body: JSON.stringify({ method, params }) })).body);
    const added = (await api("rule.add", { text: "Regenerate the client with `npm run codegen` after changing `api.yaml`.", why: "The generated client is committed.", paths: ["api/**"] })).result;
    // What the Retire and Accept buttons send: the id and a status, nothing else.
    assert.ok(!(await api("rule.set", { id: added.id, status: "rejected" })).error);
    assert.ok(!(await api("rule.set", { id: added.id, status: "accepted" })).error);
    const r = (await api("rules", {})).result.find((x) => x.id === added.id);
    assert.equal(r.status, "accepted");
    assert.equal(r.text, "Regenerate the client with `npm run codegen` after changing `api.yaml`.");
    assert.equal(r.why, "The generated client is committed.");
    assert.deepEqual(r.paths, ["api/**"]);
    await api("rule.delete", { id: added.id });
  });
});
