// Runs inside a real VS Code extension host with the Ctrl+Why extension loaded.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 30000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await wait(250); }
  throw new Error(`Timed out waiting for ${label}`);
}

exports.run = async function run() {
  const results = [];
  const test = async (name, fn) => {
    try { await fn(); results.push(`PASS ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e && e.message}`); }
  };
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const ext = vscode.extensions.getExtension("AvethAI.aveth-code");

  await test("activates in a git repository", async () => {
    assert.ok(ext, "extension present");
    await ext.activate();
    assert.ok(ext.isActive);
  });

  await test("registers its commands", async () => {
    const all = await vscode.commands.getCommands(true);
    for (const c of ["ctrlwhy.why", "ctrlwhy.check", "ctrlwhy.sync", "ctrlwhy.rules", "ctrlwhy.connectAgent", "ctrlwhy.signInGitHub", "ctrlwhy.search", "ctrlwhy.test"]) assert.ok(all.includes(c), c);
  });

  await test("reads the history on first open", async () => {
    const home = process.env.CTRLWHY_HOME;
    await until(() => {
      const repos = fs.readdirSync(path.join(home, "repos"));
      return repos.some((r) => { try { return JSON.parse(fs.readFileSync(path.join(home, "repos", r, "state.json"), "utf8")).decisions >= 4; } catch { return false; } });
    }, 60000, "the first sync");
  });

  await test("shows why for the current line without errors", async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(root, "src", "db.ts"));
    const ed = await vscode.window.showTextDocument(doc);
    ed.selection = new vscode.Selection(4, 2, 4, 2);
    await vscode.commands.executeCommand("ctrlwhy.why");
    await wait(1500);
  });

  await test("puts a brought-back removal in the Problems panel", async () => {
    const file = path.join(root, "src", "db.ts");
    const original = fs.readFileSync(file, "utf8");
    // Formatted differently from the removed line, on purpose: it must still be caught, on the right line.
    fs.writeFileSync(file, original + "export const pool = createPool( { size: 20, idleTimeoutMillis: 30000 } )\n");
    const line = original.split("\n").length - 1;
    try {
      await vscode.commands.executeCommand("ctrlwhy.check");
      const diags = await until(() => { const d = vscode.languages.getDiagnostics(vscode.Uri.file(file)).filter((x) => x.source === "Ctrl+Why"); return d.length ? d : null; }, 15000, "diagnostics");
      const warn = diags.find((d) => d.severity === vscode.DiagnosticSeverity.Warning);
      assert.ok(warn, diags.map((d) => d.message).join(" | "));
      assert.match(warn.message, /Brings back code that "Use a single connection instead of a pool" removed/);
      assert.equal(warn.range.start.line, line, "the warning sits on the added line");
      // Undo the change on disk (as git restore would): the warning goes away without running the check again.
      fs.writeFileSync(file, original);
      await until(() => (vscode.languages.getDiagnostics(vscode.Uri.file(file)).some((x) => x.source === "Ctrl+Why") ? null : true), 15000, "the warning to clear once the change is undone");
    } finally {
      fs.writeFileSync(file, original);
    }
  });

  await test("shows at once a rule that an agent proposes from its own process", async () => {
    const home = process.env.CTRLWHY_HOME;
    const dir = fs.readdirSync(path.join(home, "repos")).map((r) => path.join(home, "repos", r)).find((d) => fs.existsSync(path.join(d, "state.json")));
    const file = path.join(dir, "rules.json");
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const rules = before ? JSON.parse(before) : [];
    const want = rules.filter((r) => r.status === "proposed").length + 1;
    rules.push({ id: "host-test-proposed", text: "To test in this repository, use `npm run test:unit`, not `npm test`.", paths: [], topics: ["test"], status: "proposed",
      origin: "learned", evidence: [], createdAt: new Date().toISOString(), stats: { before: 1, after: 0, sessionsSince: 0 } });
    // As Claude Code's Stop hook does it: another process puts a whole new file in place.
    fs.writeFileSync(file + ".tmp", JSON.stringify(rules, null, 2));
    fs.renameSync(file + ".tmp", file);
    try {
      await until(() => ext.exports.statusText().includes(`$(lightbulb) ${want}`), 10000, `the status bar to count ${want} proposed rule(s); it says "${ext.exports.statusText()}"`);
    } finally {
      if (before === null) fs.rmSync(file, { force: true }); else fs.writeFileSync(file, before);
    }
  });

  await test("moves an agent connected by an older version to a copy that survives updates", async () => {
    const cursor = path.join(process.env.CTRLWHY_TEST_USER_HOME, ".cursor", "mcp.json");
    const stable = path.join(process.env.CTRLWHY_HOME, "bin", "ctrlwhy.js");
    await until(() => JSON.parse(fs.readFileSync(cursor, "utf8")).mcpServers.ctrlwhy.args[0] === stable, 20000, `Cursor's MCP entry to point at ${stable}`);
    const mine = path.join(ext.extensionPath, "dist", "cli.js");
    assert.ok(fs.readFileSync(stable).equals(fs.readFileSync(mine)), "the copy is this version's CLI");
    assert.ok(fs.existsSync(path.join(path.dirname(stable), "hook.js")), "with the file it puts into recorded apps");
  });

  await test("replays recorded requests and marks the line that changed an answer", async () => {
    const money = vscode.Uri.file(path.join(root, "shop", "money.js"));
    const report = await vscode.commands.executeCommand("ctrlwhy.test");
    assert.equal(report.changed, 1, JSON.stringify(report).slice(0, 600));
    const [d, ...more] = vscode.languages.getDiagnostics(money).filter((x) => x.source === "Ctrl+Why");
    assert.ok(d && !more.length, "one mark in money.js");
    assert.match(d.message, /^POST \/orders: total 54\.56 → 54\.55, since [0-9a-f]{7} "Simplify the money helpers" \(Sam, /);
    assert.match(d.message, /Why it was that way: "Truncating was one cent short/);
    const doc = await vscode.workspace.openTextDocument(money);
    assert.match(doc.lineAt(d.range.start.line).text, /Math\.floor/);
    // Fixed: the mark goes when the file is saved, and the next run is clean.
    const edit = new vscode.WorkspaceEdit();
    edit.replace(money, doc.lineAt(d.range.start.line).range, doc.lineAt(d.range.start.line).text.replace("Math.floor", "Math.round"));
    await vscode.workspace.applyEdit(edit);
    await doc.save();
    await until(() => !vscode.languages.getDiagnostics(money).some((x) => x.source === "Ctrl+Why"), 5000, "the mark to go");
    const after = await vscode.commands.executeCommand("ctrlwhy.test");
    assert.ok(after.ok, JSON.stringify(after).slice(0, 600));
  });

  await test("offers an MCP server definition to the editor", async () => {
    assert.equal(typeof vscode.lm?.registerMcpServerDefinitionProvider, "function", "this VS Code has the MCP provider API");
  });

  fs.writeFileSync(process.env.CTRLWHY_TEST_OUT, results.join("\n") + "\n");
  if (results.some((r) => r.startsWith("FAIL"))) throw new Error(results.join("\n"));
};
