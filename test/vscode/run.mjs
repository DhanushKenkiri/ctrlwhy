// Starts a separate VS Code (its own profile, other extensions off) with the Ctrl+Why extension, on a fixture repository.
import { runTests } from "@vscode/test-electron";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT, makeRepo, tempDir } from "../fixture.mjs";

const exe = process.env.VSCODE_EXE || path.join(process.env.LOCALAPPDATA || "", "Programs", "Microsoft VS Code", "Code.exe");
const repo = makeRepo();
// An app with recorded requests, in a repository of its own inside the workspace.
const demo = spawnSync(process.execPath, [path.join(ROOT, "dist", "cli.js"), "demo"], { encoding: "utf8", env: { ...process.env, CTRLWHY_HOME: tempDir("vscode-demo"), NO_COLOR: "1" } });
const made = /^A small shop in (.+)$/m.exec(demo.stdout)?.[1];
if (!made) throw new Error(demo.stdout + demo.stderr);
fs.cpSync(made, path.join(repo.dir, "shop"), { recursive: true });
fs.rmSync(made, { recursive: true, force: true });
fs.appendFileSync(path.join(repo.dir, ".git", "info", "exclude"), "\nshop/\n");
const home = tempDir("vscode-home");
const out = path.join(tempDir("vscode-out"), "results.txt");
// A home of its own, so the extension never touches the real agent configs. Cursor starts out connected the way
// 0.3.0 connected it: running the CLI from inside an extension folder that an update removes.
const userHome = tempDir("vscode-home");
const oldCli = path.join(userHome, ".vscode", "extensions", "avethai.aveth-code-0.3.0", "dist", "cli.js");
fs.mkdirSync(path.join(userHome, ".cursor"), { recursive: true });
fs.writeFileSync(path.join(userHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { ctrlwhy: { command: "node", args: [oldCli, "mcp"] } } }));
try {
  await runTests({
    vscodeExecutablePath: fs.existsSync(exe) ? exe : undefined,
    extensionDevelopmentPath: path.join(ROOT, "vscode"),
    extensionTestsPath: path.join(ROOT, "test", "vscode", "suite.cjs"),
    launchArgs: [repo.dir, "--disable-extensions", "--user-data-dir", tempDir("vscode-profile"), "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust", "--new-window"],
    extensionTestsEnv: { CTRLWHY_HOME: home, CTRLWHY_GITHUB: "off", CTRLWHY_TEST_OUT: out, USERPROFILE: userHome, HOME: userHome, CTRLWHY_TEST_USER_HOME: userHome },
  });
} catch (e) {
  console.error("VS Code tests failed:", e.message);
  process.exitCode = 1;
}
if (fs.existsSync(out)) process.stdout.write(fs.readFileSync(out, "utf8"));
