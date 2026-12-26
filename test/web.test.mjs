// The web page finds a line's commit without git. It has to agree with git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { before, describe, it } from "node:test";
import * as esbuild from "esbuild";
import { ROOT, tempDir } from "./fixture.mjs";

const require = createRequire(import.meta.url);
let W, A, C, R;
before(async () => {
  const dir = tempDir("web");
  for (const f of ["blame", "ask", "comebacks", "repo"]) await esbuild.build({ entryPoints: [path.join(ROOT, `src/web/${f}.ts`)], bundle: true, platform: "node", format: "cjs", outfile: path.join(dir, `${f}.cjs`), logLevel: "error" });
  W = require(path.join(dir, "blame.cjs")); A = require(path.join(dir, "ask.cjs"));
  C = require(path.join(dir, "comebacks.cjs")); R = require(path.join(dir, "repo.cjs"));
});

function repo() {
  const dir = tempDir("blame");
  let day = 1;
  const git = (...a) => { const at = `2026-01-${String(Math.min(day, 28)).padStart(2, "0")}T10:00:00Z`; return execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } }); };
  const commit = (file, lines, msg) => { fs.writeFileSync(path.join(dir, file), lines.join("\n") + "\n"); git("add", "-A"); git("commit", "-qm", msg); day++; return git("rev-parse", "HEAD").trim(); };
  git("init", "-q", "-b", "main");
  const show = (s) => { try { return execFileSync("git", ["-C", dir, "show", s], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; } };
  const h = {
    commits: async (p, ref, page) => git("log", "--format=%H %P", ref, "--", p).trim().split("\n").filter(Boolean).map((l) => { const [sha, ...parents] = l.split(" "); return { sha, parents }; }).slice((page - 1) * 100, page * 100),
    text: async (p, ref) => show(`${ref}:${p}`),
    renamedFrom: async (sha, p) => git("show", "-M", "--name-status", "--format=", sha).split("\n").map((l) => l.split("\t")).find((x) => /^R/.test(x[0]) && x[2] === p)?.[1] ?? null,
  };
  const real = (file) => { const by = []; for (const l of git("blame", "-w", "--porcelain", "HEAD", "--", file).split("\n")) { const m = l.match(/^([0-9a-f]{40}) \d+ (\d+)/); if (m) by[Number(m[2])] = m[1]; } return by; };
  return { dir, git, commit, h, real };
}

describe("finding a line's commit without git", () => {
  it("agrees with git blame through edits, moves, spacing, a rename and a side branch", async () => {
    const r = repo();
    r.commit("a.js", ["const a = 1;", "", "function f() {", "  return a;", "}"], "start");
    r.commit("a.js", ["const a = 1;", "const b = 2;", "", "function f() {", "  return a;", "}"], "b");
    r.commit("a.js", ["const a = 1;", "const b = 2;", "", "function f() {", "\treturn a;", "}", "", "function g() {", "  return b;", "}"], "g, and tabs");
    r.git("checkout", "-qb", "side", "HEAD~1");
    r.commit("a.js", ["// notes", "const a = 1;", "const b = 2;", "", "function f() {", "  return a;", "}"], "side: notes");
    r.git("checkout", "-q", "main");
    r.git("merge", "-q", "--no-edit", "-X", "ignore-all-space", "side");
    r.git("mv", "a.js", "b.js"); r.git("commit", "-qm", "rename");
    const now = fs.readFileSync(path.join(r.dir, "b.js"), "utf8").trimEnd().split("\n");
    r.commit("b.js", [...now, "", "module.exports = { f, g };"], "exports");
    const real = r.real("b.js"), lines = fs.readFileSync(path.join(r.dir, "b.js"), "utf8").trimEnd().split("\n");
    for (let n = 1; n <= lines.length; n++) {
      if (!/\w/.test(lines[n - 1])) continue; // a diff may match either of two blank lines or lone brackets
      const got = await W.blame(r.h, "b.js", "HEAD", n);
      assert.equal(got.commit.sha, real[n], `line ${n}: ${JSON.stringify(lines[n - 1])}`);
    }
    assert.equal((await W.blame(r.h, "b.js", "HEAD", 2)).path, "a.js");
  });

  it("goes back past the first hundred versions", async () => {
    const pages = 230, sha = (i) => String(i).padStart(40, "0");
    const all = Array.from({ length: pages }, (_, i) => ({ sha: sha(pages - i), parents: i === pages - 1 ? [] : [sha(pages - i - 1)] }));
    const h = { commits: async (_p, _r, page) => all.slice((page - 1) * 100, page * 100), text: async (_p, ref) => { const n = ref === "HEAD" ? pages : Number(ref); return `v${n}\n${n >= 17 ? "kept\n" : ""}end\n`; }, renamedFrom: async () => null };
    assert.equal((await W.blame(h, "f", "HEAD", 2)).commit.sha, sha(17));
    assert.equal((await W.blame(h, "f", "HEAD", 1)).commit.sha, sha(230));
    assert.equal((await W.blame(h, "f", "HEAD", 3)).commit.sha, sha(1));
    assert.equal(await W.blame(h, "f", "HEAD", 99), null);
  });

  it("finds what a reformatted line was before", () => {
    assert.equal(W.rewrittenFrom(["a", 'const name = "x";', "b"], ["a", "var name = 'x'", "b"], 1), 1);
    assert.equal(W.rewrittenFrom(["a", "return total;", "b"], ["a", "open(file)", "b"], 1), -1);
  });

  it("reads the commit next to it in the same pull request when the line's own commit gives no reason", async () => {
    // As in psf/requests#4513: one commit adds get_policy(), the next uses it and says why.
    const sha = (n) => String(n).repeat(40), at = (n) => `2026-01-0${n}T10:00:00Z`;
    const commit = (n, message, parents = n > 1 ? [sha(n - 1)] : []) => ({ sha: sha(n), parents: parents.map((s) => ({ sha: s })), html_url: "", commit: { message, author: { name: "Lou", email: "l@example.com", date: at(n) }, committer: { name: "Lou", date: at(n) } } });
    const files = { 1: "start\n", 2: "start\nget\n", 3: "start\nget\ncopy\n", 5: "start\nget\ncopy\nend\n" };
    const setup = (second = "Add a public method to get the policy") => {
      const inFile = [commit(5, "Say where it ends", [sha(4)]), commit(3, "Copy the policy too\n\nWithout it, the policy would get lost while making a request."), commit(2, second), commit(1, "Start")];
      const other = commit(4, "Speed up the docs\n\nThe build was too slow because it ran twice.");
      const pull = { number: 7, title: "Copy the policy", body: "", user: { login: "lou" }, state: "closed", created_at: at(4), merged_at: at(4), html_url: "https://github.com/o/r/pull/7" };
      // What was rebased has other shas in the pull request than in the history.
      const inPull = [inFile[2], inFile[1], other].map((c, i) => ({ ...c, sha: String(i).repeat(40).replace(/^./, "f") }));
      const asked = [];
      const answers = {
        [`/commits/${sha(2)}/pulls`]: [pull], [`/commits/${sha(5)}/pulls`]: [], "/pulls/7/reviews": [], "/pulls/7/comments": [], "/pulls/7/commits": inPull,
        "/issues/7/comments": [{ user: { login: "ann" }, body: "We looked to support this before, but it had some nuances.", created_at: at(4), html_url: "" }],
      };
      const fake = async (url) => {
        const u = new URL(url), reply = (x) => ({ ok: x !== undefined, status: x === undefined ? 404 : 200, headers: new Headers(), json: async () => x, text: async () => x });
        if (u.host === "raw.githubusercontent.com") { const ref = u.pathname.split("/")[3]; return reply(files[ref === "main" ? 5 : ref[0]]); }
        const p = u.pathname.replace("/repos/o/r", ""); asked.push(p);
        return reply(p === "/commits" ? (u.searchParams.get("page") === "1" ? inFile : []) : answers[p]);
      };
      return { fake, asked };
    };
    const ask = async (line, s) => { const real = globalThis.fetch; globalThis.fetch = s.fake; try { return await A.ask(A.parseLink(`https://github.com/o/r/blob/main/a.txt#L${line}`)); } finally { globalThis.fetch = real; } };
    const s = setup(), a = await ask(2, s);
    assert.equal(a.commit.sha, sha(2));
    assert.deepEqual(a.decision.why.map((q) => [q.text, q.source, q.ref]), [
      ["Without it, the policy would get lost while making a request.", "commit", sha(3)],
      ["We looked to support this before, but it had some nuances.", "comment", "pr#7"],
    ]);
    // Its own reason is enough: nothing more is asked of GitHub, which allows 60 questions an hour.
    const own = setup("Add a public method\n\nSubclasses had to read a private field, because there was no other way."), b = await ask(2, own);
    assert.match(b.decision.why[0].text, /private field/);
    assert.ok(!own.asked.includes("/pulls/7/commits"));
    assert.ok(s.asked.includes("/pulls/7/commits"));
  });

  it("reads GitHub links, and says what is wrong with the others", () => {
    const at = (s) => { const l = A.parseLink(s); return [l.owner, l.repo, l.rest.join("/"), l.line, l.end]; };
    assert.deepEqual(at("https://github.com/psf/requests/blob/main/src/a.py#L300"), ["psf", "requests", "main/src/a.py", 300, undefined]);
    assert.deepEqual(at(" github.com/o/r.js/blame/v1/a%20b.js?plain=1#L5C3-L9C2 "), ["o", "r.js", "v1/a b.js", 5, 9]);
    assert.deepEqual(at("/o/r/blob/main/x.js#L2-L4"), ["o", "r", "main/x.js", 2, 4]);
    assert.throws(() => A.parseLink("https://github.com/o/r/blob/main/x.js"), { kind: "line" });
    assert.throws(() => A.parseLink("https://github.com/o/r"), { kind: "link" });
  });
});

describe("packages that came back, without git", () => {
  const made = (dir = tempDir("packages")) => {
    let day = 1;
    const at = () => new Date(Date.UTC(2026, 0, day, 10)).toISOString();
    const git = (...a) => execFileSync("git", ["-C", dir, "-c", "core.autocrlf=false", "-c", "user.name=T", "-c", "user.email=t@example.com", ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: at(), GIT_COMMITTER_DATE: at() } });
    const save = (deps, msg, other) => {
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: String(day), dependencies: Object.fromEntries(deps.map((d) => [d, "1"])) }, null, 2) + "\n");
      if (other) { fs.mkdirSync(path.join(dir, "lib"), { recursive: true }); fs.writeFileSync(path.join(dir, "lib/package.json"), JSON.stringify({ dependencies: Object.fromEntries(other.map((d) => [d, "1"])) }, null, 2) + "\n"); }
      git("add", "-A"); git("commit", "-qm", msg); day += 2;
    };
    git("init", "-q", "-b", "main");
    const show = (s) => { try { return execFileSync("git", ["-C", dir, "show", s], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; } };
    const src = {
      commits: async (page) => git("log", "--format=%H%x1f%P%x1f%cI%x1f%an%x1f%s", "HEAD", "--", "package.json").trim().split("\n").slice((page - 1) * 100, page * 100).map((l) => { const [sha, p, at, author, subject] = l.split("\x1f"); return { sha, parents: p.split(" ").filter(Boolean), at, author, subject }; }),
      text: async (sha) => show(`${sha}:package.json`),
      joinedIn: async (sha) => new Set([...(git("show", "--format=", "-U0", sha, "--", "lib/package.json").matchAll(/^\+\s*"([^"]+)": "/gm))].map((m) => m[1])),
      mainAt: async (t) => show(`${git("rev-list", "-1", "--first-parent", `--before=${t}`, "HEAD").trim()}:package.json`),
    };
    return { git, save, src, pass: (n) => { day += n; } };
  };

  it("finds what the main branch lost and got back, even in a commit that says it only changes versions", async () => {
    const r = made();
    r.save(["a", "b", "c"], "start");
    r.save(["a", "c"], "chore(deps): bump c");
    r.save(["a", "c", "d"], "add d");
    r.save(["a", "b", "c", "d"], "b was needed on Windows");
    const f = await C.repoComebacks(r.src);
    assert.deepEqual(f.list.map((c) => [c.name, c.here, c.steps.map((s) => `${s.what}: ${s.subject}`)]), [["b", true, ["removed: chore(deps): bump c", "back: b was needed on Windows"]]]);
    assert.equal(f.changes, 4);
    assert.equal(f.packages, 4);
    assert.equal(f.since, undefined);
  });

  it("leaves out what only happened on a branch, and what moved to another package.json", async () => {
    const r = made();
    r.save(["a", "b", "c"], "start");
    r.git("checkout", "-qb", "side");
    r.save(["a", "c"], "try without b");
    r.save(["a", "b", "c"], "no, b is needed");
    r.git("checkout", "-q", "main");
    r.save(["a", "b", "c", "d"], "add d");
    r.git("merge", "-q", "--no-edit", "-X", "ours", "side"); r.pass(2);
    r.save(["a", "b", "d"], "c lives in lib now", ["c"]);
    r.save(["a", "b", "c", "d"], "and here too");
    assert.deepEqual((await C.repoComebacks(r.src)).list, []);
  });

  it("doesn't believe an answer about the main branch that was written later", async () => {
    const r = made();
    r.save(["a", "b"], "start");
    r.save(["a"], "drop b");
    r.save(["a", "b"], "b was needed");
    r.save(["a", "b", "c"], "add c");
    const today = await r.src.text("HEAD"), names = async (mainAt) => (await C.repoComebacks({ ...r.src, mainAt })).list.map((c) => c.name);
    assert.deepEqual(await names(r.src.mainAt), ["b"]);
    assert.deepEqual(await names(async () => today), ["b"]);
    const asked = [];
    await names(async (t) => { asked.push(new Date(t * 1000).toISOString()); return r.src.mainAt(t); });
    assert.deepEqual(asked.sort(), ["2026-01-03T09:59:59.000Z", "2026-01-05T09:59:59.000Z"]);
  });

  it("says since when it looked, if the history is too long to read whole", async () => {
    const r = made();
    r.save(["a", "b"], "start");
    r.save(["a"], "drop b");
    r.save(["a", "c"], "add c");
    r.save(["a", "b", "c"], "b again");
    r.save(["a", "b", "c", "d"], "add d");
    const f = await C.repoComebacks(r.src, { most: 3 });
    assert.deepEqual(f.list, []);
    assert.equal(f.changes, 3);
    assert.match(f.since, /^2026-01-05/);
  });

  it("asks for the pages of a long history together, but only those it needs", async () => {
    // 950 changes, newest first. `b` left with change 700 and came back with change 703. Every third one only changes versions.
    const n = 950, all = Array.from({ length: n }, (_, k) => n - 1 - k).map((i) => ({ sha: String(i), parents: i ? [String(i - 1)] : [], at: new Date(Date.UTC(2020, 0, 1 + i * 2, 10)).toISOString(), author: "T", subject: i % 3 ? `change ${i}` : "chore(deps): bump x" }));
    const from = (known) => {
      const pages = []; let now = 0, most = 0;
      return { pages, most: () => most, src: { pages: () => (known && pages.length ? 10 : undefined), text: async (sha) => JSON.stringify({ dependencies: { a: "1", ...(Number(sha) >= 700 && Number(sha) < 703 ? {} : { b: "1" }) } }),
        commits: async (page) => { pages.push(page); most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 5)); now--; return all.slice((page - 1) * 100, page * 100); } } };
    };
    const one = from(false), many = from(true);
    const a = await C.repoComebacks(one.src, { most: 300 }), b = await C.repoComebacks(many.src, { most: 300 });
    assert.deepEqual(b, a);
    assert.deepEqual(b.list.map((c) => [c.name, c.steps.map((s) => s.sha)]), [["b", ["700", "703"]]]);
    assert.deepEqual([one.most(), many.most() > 1], [1, true]);
    assert.deepEqual(many.pages, one.pages);
    const whole = from(true);
    assert.equal((await C.repoComebacks(whole.src, { most: 5000 })).since, undefined);
    assert.deepEqual(whole.pages, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("reads a repository from what people paste", () => {
    for (const s of ["preactjs/preact", " https://github.com/preactjs/preact ", "github.com/preactjs/preact/tree/main/src", "git@github.com:preactjs/preact.git", "https://www.github.com/preactjs/preact?tab=readme"]) assert.deepEqual(R.parseRepo(s), { owner: "preactjs", repo: "preact" }, s);
    for (const s of ["", "preact", "https://example.com/a/b/c", "a b/c"]) assert.equal(R.parseRepo(s), null, s);
  });
});
