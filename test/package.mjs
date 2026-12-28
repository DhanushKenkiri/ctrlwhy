// Packs the package, installs it in an empty project, and uses it the way someone else would: import, require,
// TypeScript, the command, and every example. Catches what the other tests can't: a file missing from the package.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT, makeRepo, tempDir } from "./fixture.mjs";

const win = process.platform === "win32";
const npm = (args, cwd) => execFileSync(win ? "npm.cmd" : "npm", args, { cwd, encoding: "utf8", shell: win });
const project = tempDir("package");
const packed = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", project], ROOT))[0];
const names = packed.files.map((f) => f.path);
const extra = names.filter((n) => !/^(dist\/(cli|lib|hook)\.js|dist\/types\/.+\.d\.ts|skill\/ctrlwhy\/SKILL\.md|README\.md|LICENSE|CHANGELOG\.md|package\.json)$/.test(n));
assert.deepEqual(extra, [], "unexpected files in the package");

fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "someone-elses-project", private: true }));
npm(["install", "--no-audit", "--no-fund", "--offline", `./${packed.filename}`], project);
assert.deepEqual(fs.readdirSync(path.join(project, "node_modules")).filter((n) => !n.startsWith(".")), ["ctrlwhy"], "no dependencies");

const repo = makeRepo();
const env = { ...process.env, CTRLWHY_HOME: tempDir("package-home"), CTRLWHY_GITHUB: "off", NO_COLOR: "1" };
const run = (file, args = []) => {
  const r = spawnSync(process.execPath, [file, ...args], { cwd: repo.dir, env, encoding: "utf8" });
  return { ...r, all: r.stdout + r.stderr };
};
const script = (name, text) => { const f = path.join(project, name); fs.writeFileSync(f, text); return f; };

const esm = run(script("esm.mjs", `
  import { open, check, tools, renderWhy, VERSION } from "ctrlwhy";
  const repo = await open(process.cwd(), { github: "off" });
  const a = await repo.why({ file: "src/db.ts", line: 3 });
  console.log(JSON.stringify({ v: VERSION, why: a.lines[0].decision.why[0].text, text: renderWhy(a).length > 50, tools: tools(repo).map((t) => t.name), all: tools(repo, { write: true }).length, findings: (await check(repo)).findings.length }));
  console.log(await tools(repo).find((t) => t.name === "explain_commit").run({ commit: "no-such-commit" }));
`));
assert.equal(esm.status, 0, esm.all);
const [first, second] = esm.stdout.trim().split("\n");
const got = JSON.parse(first);
assert.equal(got.v, packed.version);
assert.ok(got.why.length > 10 && got.text);
assert.ok(got.tools.includes("why") && !got.tools.includes("remember") && got.all === got.tools.length + 2);
assert.match(second, /^Ctrl\+Why could not answer/);

const cjs = run(script("cjs.cjs", `const { open } = require("ctrlwhy"); open(process.cwd(), { github: "off" }).then((r) => console.log(r.search("connection pool").length));`));
assert.ok(cjs.status === 0 && Number(cjs.stdout) > 0, cjs.all);

const bin = run(path.join(project, "node_modules/ctrlwhy/dist/cli.js"), ["why", "src/db.ts:3"]);
assert.ok(bin.status === 0 && /Why:/.test(bin.stdout), bin.all);

// Needs the file that goes into the app, and nothing else that this repository has.
const demo = run(path.join(project, "node_modules/ctrlwhy/dist/cli.js"), ["demo"]);
assert.ok(demo.status === 0 && /changed in [0-9a-f]{7} Simplify the money helpers/.test(demo.stdout), demo.all);

for (const [name, args, status] of [["why.mjs", ["src/db.ts", "3"], 0], ["agent-tools.mjs", ["connection pool"], 0], ["review-comment.mjs", ["HEAD"], 0]]) {
  const r = run(script(name, fs.readFileSync(path.join(ROOT, "examples", name), "utf8")), args);
  assert.equal(r.status, status, `${name}: ${r.all}`);
}

// Types, as a strict TypeScript project sees them, checking the declarations themselves too.
script("use.mts", `
  import { open, check, tools, type Decision, type AgentTool, type CheckReport } from "ctrlwhy";
  const repo = await open(".", { github: "off", onProgress: (m) => m.length });
  const d: Decision | undefined = (await repo.why({ file: "a", line: 1 })).lines[0]?.decision;
  const r: CheckReport = await check(repo, { base: "main" });
  const t: AgentTool[] = tools(repo);
  // @ts-expect-error a wrong option is caught
  await open(".", { github: "sometimes" });
  export { d, r, t };
`);
const tsc = spawnSync(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "--target", "es2022", "--skipLibCheck", "false", "--types", "node", "--typeRoots", path.join(ROOT, "node_modules/@types"), "use.mts"], { cwd: project, encoding: "utf8" });
assert.equal(tsc.status, 0, tsc.stdout);
console.log(`ctrlwhy ${packed.version}: ${names.length} files, ${Math.round(packed.size / 1024)} kB packed. import, require, types, command and examples work.`);
