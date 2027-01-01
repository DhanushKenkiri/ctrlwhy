// Recording and replaying: the parts one by one, then whole runs against a small app. None of it needs a database.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as tls from "node:tls";
import { after, before, describe, it } from "node:test";
import { buildSync } from "esbuild";
import { CLI, ROOT, tempDir } from "./fixture.mjs";

const work = tempDir("replay");
const inside = path.join(work, "inside.cjs");
buildSync({
  stdin: { contents: ["same", "find", "culprit", "trouble", "direct", "format", "words", "wire/http", "demo/demo", "demo/shop", "names", "sqlite", "sqlite3", "libsql", "settings", "report", "test", "packages", "remark", "next", "protobuf", "run", "record"].map((f) => `export * from "./src/replay/${f}";`).join("\n"), resolveDir: ROOT, loader: "ts" },
  bundle: true, platform: "node", format: "cjs", outfile: inside, logLevel: "error",
});
fs.copyFileSync(path.join(ROOT, "dist", "hook.js"), path.join(work, "hook.js"));
const R = createRequire(import.meta.url)(inside);
after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));

const run = (cwd, args, env = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 100_000, windowsHide: true, env: { ...process.env, CTRLWHY_GITHUB: "off", NO_COLOR: "1", GITHUB_STEP_SUMMARY: "", GITHUB_ACTIONS: "", ...env } });
  return { code: r.status, out: r.stdout + r.stderr, text: r.stdout };
};
const git = (cwd, ...args) => { const r = spawnSync("git", ["-c", "user.name=Kim", "-c", "user.email=kim@example.com", ...args], { cwd, encoding: "utf8", windowsHide: true }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

describe("when two answers are the same", () => {
  const differs = (was, now, o = {}) => { const s = new R.Same(new R.Pairs(), () => 1500, new Set(o.made)); if (o.given) s.know(o.given); return s.compare(was, now).map((d) => d.at); };

  it("lets ids, tokens and times differ that the app made up", () => {
    const at = Date.now();
    assert.deepEqual(differs(
      { id: randomUUID(), key: randomBytes(16).toString("hex"), at: new Date(at).toISOString(), ms: at, total: 3 },
      { id: randomUUID(), key: randomBytes(16).toString("hex"), at: new Date(at + 900).toISOString(), ms: at + 900, total: 3 }), []);
  });

  it("still sees another number, word, status or time", () => {
    assert.deepEqual(differs({ total: 54.56, name: "Mug", at: "2026-01-01T10:00:00Z" }, { total: 54.55, name: "Cup", at: "2026-01-01T10:05:00Z" }), ["total", "name", "at"]);
    assert.deepEqual(differs({ list: [1, 2], a: 1 }, { list: [1], b: 1 }), ["list[1]", "a", "b"]);
  });

  it("sees an id that belongs to somebody else", () => {
    const [mine, theirs] = [randomUUID(), randomUUID()];
    // It came from the database, so the app did not make it up.
    assert.deepEqual(differs({ owner: mine }, { owner: theirs }, { given: [{ id: mine }, { id: theirs }] }), ["owner"]);
    // Two places that held the same id now hold two different ones.
    assert.deepEqual(differs({ id: mine, parent: mine }, { id: randomUUID(), parent: randomUUID() }), ["parent"]);
  });

  it("sees another word next to something that looks made up", () => {
    assert.deepEqual(differs({ code: "summer-Offer24", next: "Bearer x1Y2z3-A4b5C6-myT" }, { code: "winter-Offer25", next: "Bearer q9W8e7-R6t5Y4-kLp" }), ["code"]);
    assert.deepEqual(differs({ image: "shop-API-v1.20.3-x64", file: "/files/app/2026-01-05/a.csv", ref: "ORD.2026-01.77-a" }, { image: "shop-API-v1.21.0-x64", file: "/files/app/2026-01-06/a.csv", ref: "ORD.2026-02.78-a" }), ["image", "file", "ref"]);
    // What looks made up is the same in both, so the rest isn't chance.
    assert.deepEqual(differs({ css: "card-module__x7Kd9Q__big", page: "/o/V1StGXR8Z5/items/2" }, { css: "card-module__x7Kd9Q__small", page: "/o/V1StGXR8Z5/items/3" }), ["css", "page"]);
    assert.deepEqual(differs({ id: "req_V1StGXR8Z5jdHi", sid: "s%3AV1StGXR8Z5jdHi.x7Kd9QmyTb21" }, { id: "req_x7Kd9QmyTb21aa", sid: "s%3Aq9W8e7R6t5Y4kL.a1B2c3D4e5F6" }), []);
    // Made by chance once in 50,000: a word of three or four letters at the same place in both.
    assert.deepEqual(differs({ a: "yafa_VAXnhrAJbtNX8nH0GAg", b: "Igux-J9t60c0BfqyCVPiHNbe" }, { a: "Iqru-qsfqxttM451jlCmQQZt", b: "Aswp-xezYqZe9mMTnfXE7TqZ" }), []);
  });

  it("accepts a short code only when it was learned", () => {
    assert.deepEqual(differs({ code: "qzKqqr" }, { code: "h3Lm0a" }), ["code"]);
    assert.deepEqual(differs({ code: "qzKqqr", link: "http://localhost/qzKqqr" }, { code: "h3Lm0a", link: "http://localhost/h3Lm0a" }, { made: ["qzKqqr"] }), []);
    assert.deepEqual(R.madeUp("/r/qzKqqr", "/r/h3Lm0a"), ["qzKqqr"]);
  });

  it("reads a signed cookie, whatever its signature looks like", () => {
    // Base64 has a "/" now and then. That once cut the two texts into a different number of pieces.
    const cookie = (user, at) => {
      const s = Buffer.from(JSON.stringify([randomBytes(24).toString("base64url"), user])).toString("base64");
      return `session_id=@app/session:v1.${s}.${createHmac("sha256", randomBytes(8)).update(s).digest("base64").replace(/=+$/, "")}; Path=/; Expires=${new Date(at).toUTCString()}; HttpOnly`;
    };
    for (let i = 0; i < 400; i++) {
      const at = Date.now();
      assert.deepEqual(differs({ c: cookie("ann", at) }, { c: cookie("ann", at + 1000) }), []);
      assert.equal(R.faceless(cookie("ann", at)).replace(/hex|ulid|jwt/g, "token"), R.faceless(cookie("ann", at + 1000)).replace(/hex|ulid|jwt/g, "token"));
    }
    assert.deepEqual(differs({ c: cookie("ann", 0) }, { c: cookie("bob", 0) }), ["c"]);
  });

  it("logs in with a session that is kept in a database", () => {
    // The id goes to the database, and the signed cookie has the same id in it. Both have to be sent as this run made them.
    const sign = (id) => `s%3A${id}.${encodeURIComponent(createHmac("sha256", "secret").update(id).digest("base64").replace(/=+$/, ""))}`;
    for (let i = 0; i < 50; i++) {
      const [then, now] = [randomBytes(24).toString("base64url"), randomBytes(24).toString("base64url")];
      const pairs = new R.Pairs(), s = new R.Same(pairs, () => 1500);
      assert.deepEqual(s.compare([then], [now]), []);
      assert.deepEqual(s.compare(`express.sid=${sign(then)}; Path=/; HttpOnly`, `express.sid=${sign(now)}; Path=/; HttpOnly`), []);
      assert.equal(pairs.toNow(`theme=dark; express.sid=${sign(then)}`), `theme=dark; express.sid=${sign(now)}`);
      assert.equal(pairs.toWas(sign(now)), sign(then));
    }
  });

  it("leaves out how long an answer took, but not how long a film is", () => {
    const of = (body, answers = [], took = 12) => R.durations({ calls: answers.map((answer) => ({ answer })), response: { headers: {}, body }, took });
    assert.deepEqual(of({ time: "0.01", took: 9, elapsedMs: 11.5, meta: { queryTime: 0, response_time: "10ms" } }), ["body.time", "body.took", "body.elapsedMs", "body.meta.queryTime", "body.meta.response_time"]);
    // A name that can mean something else, a number that doesn't fit, and one that a database said.
    assert.deepEqual(of({ duration: 10, time: "10:30", took: 4000, runtime: 11, timeout: 12 }), []);
    assert.deepEqual(of({ took: 9 }, [{ rows: [["9"]] }]), []);
    assert.deepEqual(R.durations({ calls: [], response: { headers: { "x-response-time": "3.1ms", "content-type": "text/html" } }, took: 5 }), ['headers["x-response-time"]'].map((x) => x.replace('["x-response-time"]', ".x-response-time")));
  });

  it("knows a script again that a build gave a new name", () => {
    const page = (...files) => ({ html: `<head>${files.map((f) => `<script src="${f}"></script>`).join("")}</head><b>3 mugs</b>` });
    for (const [was, now] of [["/_next/static/chunks/2fd93-3d8cbm2.css", "/_next/static/chunks/23miw6nz5xgo3.css"], ["/assets/index-DiwrgTda.js", "/assets/index-BcVx81mn.js"], ["/static/js/main.4f0a9b8c.chunk.js", "/static/js/main.90ab12cd.chunk.js"], ["/_next/static/chunks/app_page_module_0d13ds390qlwh.css", "/_next/static/chunks/app_page_module_1xium-2iee4oa.css"], ["/_next/static/chunks/turbopack-_0fchecvzksp84._.js", "/_next/static/chunks/turbopack-0fchecvzksp84._.js"]]) {
      assert.deepEqual(differs(page(was, "/assets/a.js"), page(now, "/assets/a.js")), [], was);
      const s = new R.Same(), [d] = s.compare(page(was), { html: page(now).html.replace("3 mugs", "4 mugs") });
      assert.equal(d.now, page(was).html.replace("3 mugs", "4 mugs"));      // only what is really another text is shown
    }
    for (const [was, now] of [["/assets/index-DiwrgTda.js", "/assets/about-BcVx81mn.js"], ["/assets/jquery-3.6.0.min.js", "/assets/jquery-3.7.1.min.js"], ["/assets/app-20260101.js", "/assets/app-20260102.js"], ["/assets/theme-light.css", "/assets/theme-brown.css"], ["/_next/static/chunks/app_home_0d13ds390qlwh.css", "/_next/static/chunks/app_user_1xium-2iee4oa.css"]]) assert.deepEqual(differs(page(was), page(now)), ["html"], was);
    assert.deepEqual(differs(page("/assets/index-DiwrgTda.js"), page("/assets/index-DiwrgTda.js", "/assets/more-BcVx81mn.js")), ["html"]);
    // Classes that are named after the folder: always the same one for the same one.
    const c = (a, b, size = "big") => `<p class="page-module__${a}__${size}">Hi</p><i class="page-module__${b}__big"></i>`;
    assert.equal(R.renamed(c("E0kJGG", "E0kJGG"), c("_g5b0a", "_g5b0a")), c("E0kJGG", "E0kJGG"));
    assert.equal(R.renamed(c("E0kJGG", "E0kJGG"), c("_g5b0a", "AOvX-q")), c("_g5b0a", "AOvX-q"));
    assert.deepEqual(differs({ html: c("E0kJGG", "E0kJGG") }, { html: c("_g5b0a", "_g5b0a", "small") }), ["html"]);
  });

  it("opens JSON that is kept in a string", () => {
    assert.deepEqual(differs({ v: JSON.stringify({ id: randomUUID(), n: 1 }) }, { v: JSON.stringify({ id: randomUUID(), n: 1 }) }), []);
    assert.deepEqual(differs({ v: JSON.stringify({ id: randomUUID(), n: 1 }) }, { v: JSON.stringify({ id: randomUUID(), n: 2 }) }), ["v"]);
  });
});

describe("what an app asks", () => {
  it("tells reading from writing", () => {
    const w = (to, ask) => R.writes({ to, ask });
    for (const q of ["SELECT 1", "  select * from t", "WITH a AS (SELECT 1) SELECT * FROM a", "SHOW TABLES"]) assert.equal(w("postgres", q), false, q);
    for (const q of ["INSERT INTO t VALUES (1)", "update t set a=1", "WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a"]) assert.equal(w("postgres", q), true, q);
    assert.equal(w("redis", "GET"), false);
    assert.equal(w("redis", "SET"), true);
    assert.equal(w("http", "GET https://api.example.com/x"), false);
    assert.equal(w("http", "POST https://api.example.com/x"), true);
  });

  it("knows what opening and closing a transaction is told, without a recording", () => {
    const calls = [{ to: "postgres", ask: "INSERT INTO orders (total) VALUES ($1) RETURNING id", with: ["5"], answer: { done: "INSERT 0 1" } }];
    const f = new R.Finder(calls, new R.Same(), new R.Finder([], new R.Same()));
    assert.deepEqual(f.find("postgres", "BEGIN").answer, { done: "BEGIN" });
    assert.ok(f.find("postgres", calls[0].ask, ["5"]));
    assert.deepEqual(f.find("postgres", "SAVEPOINT a").answer, { done: "SAVEPOINT" });
    assert.deepEqual(f.find("postgres", "ROLLBACK TO SAVEPOINT a").answer, { done: "ROLLBACK" });
    assert.deepEqual(f.find("mysql", "START TRANSACTION").answer, {});
    assert.deepEqual(f.find("postgres", "INSERT INTO log (what) VALUES ('order')").answer, { done: "INSERT 0 1" });
    assert.equal(f.find("postgres", "INSERT INTO log (what) VALUES ('order') RETURNING id"), undefined);
    assert.equal(f.find("postgres", "UPDATE stock SET n = n - 1"), undefined, "how many rows that changed is not known");
    assert.equal(f.finish().unknown.length, 2);
    for (const q of ["SELECT 1", "BEGIN; DELETE FROM t", "release_all()"]) assert.equal(R.stepOf({ to: "postgres", ask: q }), "", q);
  });

  it("keeps other services' secrets out of the file", () => {
    assert.match(R.hideInUrl("https://a.example/x?api_key=abc123&q=mug"), /^https:\/\/a\.example\/x\?api_key=hidden-\w+&q=mug$/);
    const v = R.hideInBody({ client_secret: "very secret", note: `use sk_${"live"}_abcdefghijklmnop`, access_token: "t", qty: 2 });
    assert.ok(!JSON.stringify(v).includes("very secret") && !/sk_live_/.test(JSON.stringify(v)));
    assert.equal(v.qty, 2);
  });
});

describe("which part of a change", () => {
  it("finds the smallest set that matters", async () => {
    const all = Array.from({ length: 40 }, (_, i) => i);
    let tries = 0;
    assert.deepEqual(await R.smallest(all, async (x) => { tries++; return x.includes(17); }), [17]);
    assert.ok(tries < 16, `${tries} tries`);
    assert.deepEqual(await R.smallest(all, async (x) => x.includes(3) && x.includes(31)), [3, 31]);
  });

  it("offers the swapped word first", () => {
    const h = { file: "a.js", at: 1, wasAt: 1, was: ["const r = (n) => {", "  const c = Math.round(n * 100);", "  return c / 100;", "};"], now: ["const r = (n) => Math.floor(n * 100) / 100;"] };
    const c = R.cut(h), edit = R.likely(c)[0], s = R.shown(h, c, [edit]);
    assert.deepEqual(s.words, ["round", "floor"]);
    assert.equal(R.undo(h, c, [edit]).was.join("\n"), "const r = (n) => Math.round(n * 100) / 100;");
  });
});

describe("the comment at a line", () => {
  const at = (text, line, file = "src/a.ts", to = line) => R.remarkAt(file, text, line, to);
  const said = (...a) => at(...a)?.text;

  it("is quoted when it stands above the line, beside it or on the function", () => {
    assert.deepEqual(at("const a = 1;\n// Rounded down,\n// because the invoices are.\nreturn Math.floor(n);", 4), { line: 2, text: "Rounded down, because the invoices are." });
    assert.equal(said("const wait = 30_000; // Stripe retries after 20 s, so give it time", 1), "Stripe retries after 20 s, so give it time");
    assert.equal(said("const wait = 30_000; /* the proxy waits just as long */", 1), "the proxy waits just as long");
    assert.equal(said(`/**\n * Lower case, because the phone app\n * sorts by it.\n * @param name  the name\n */\nexport const key = (name) => name.toLowerCase();`, 6), "Lower case, because the phone app sorts by it.");
    // Nest puts decorators in between, JSX and SQL and Python have their own signs.
    assert.equal(said(`  // Public, since the status page has no login.\n  @Public()\n  @Get("status")\n  status() { return "up"; }`, 4), "Public, since the status page has no login.");
    assert.equal(said("  {/* Bold, so that screen readers stress it */}\n  <b>{text}</b>", 2, "a.tsx"), "Bold, so that screen readers stress it");
    assert.equal(said("-- newest first, the app shows ten\nORDER BY at DESC", 2, "q.sql"), "newest first, the app shows ten");
    assert.equal(said("# two workers, since the box has two cores\nWORKERS=2", 2, ".env.example"), "two workers, since the box has two cores");
    const fn = `// Totals are rounded down, because the invoices are.\nexport function total(n) {\n  const t = n * 1.19;\n  if (t > 0) {\n    return Math.floor(t);\n  }\n}\n`;
    assert.deepEqual(at(fn, 5), { line: 1, text: "Totals are rounded down, because the invoices are." });
  });

  it("is left alone when it is about something else, for a tool, or only code", () => {
    // What a function does is no reason for a line somewhere in it.
    assert.equal(at("// Adds up the total of an order\nfunction total(n) {\n  return Math.floor(n);\n}", 3), null);
    // The one above another line, or with an empty line in between.
    assert.equal(at("// Rounded, because the invoices are.\nconst a = 1;\nconst b = 2;", 3), null);
    assert.equal(at("// Everything below is sorted, because the app wants it.\n\nconst b = 2;", 3), null);
    for (const c of ["// eslint-disable-next-line no-console -- because we log here", "// @ts-expect-error because the types are wrong", "// return Math.ceil(n);", "// const old = total(n);", "// ------------------", "// Copyright 2026 The Shop, all rights reserved", "// TODO"]) assert.equal(at(`${c}\nconst b = 2;`, 2), null, c);
    // Not a comment at all.
    assert.equal(at('const url = "https://example.com/a // because of this";', 1), null);
    assert.equal(at('fetch("https://example.com/prices/all/of/them")', 1), null);
    assert.equal(at("const a = 1; /* one */ const b = 2;", 1), null);
    assert.equal(at("", 1), null);
    assert.equal(at("a", 7), null);
  });
});

describe("the sqlite3 package", () => {
  // Its native half answers later, from another thread. This one does the same with a list of rows.
  const addon = () => {
    class Statement { constructor(_db, sql, cb) { Object.defineProperty(this, "sql", { value: sql }); this.bad = /nothing/.test(sql); if (this.bad) setImmediate(() => cb.call(this, Object.assign(new Error("SQLITE_ERROR: no such table: nothing"), { errno: 1, code: "SQLITE_ERROR" }))); } }
    const later = (f) => function (...a) { const cb = a.pop(); if (!this.bad) setImmediate(() => f.call(this, cb)); return this; };
    Object.assign(Statement.prototype, {
      run: later(function (cb) { this.lastID = 7; this.changes = 1; cb.call(this, null); }), get: later(function (cb) { cb.call(this, null, { id: 1 }); }), all: later(function (cb) { cb.call(this, null, [{ id: 1 }, { id: 2 }]); }),
      each(...a) { const done = a.pop(), row = a.pop(); setImmediate(() => { row.call(this, null, { id: 1 }); done.call(this, null, 1); }); return this; }, bind(...a) { this.bound = a; return this; },
    });
    class Database { exec(_sql, cb) { setImmediate(() => cb.call(this, null)); return this; } }
    return { Statement, Database, OPEN_CREATE: 4 };
  };
  const use = async (a) => {
    const db = new a.Database("x.db", () => {}), out = [], ask = (verb, sql, ...args) => new Promise((ok) => new a.Statement(db, sql, (e) => e && ok(e.code))[verb](...args, function (e, x) { ok(e ? e.code : verb === "run" ? [this.lastID, this.changes] : x); }));
    out.push(await ask("run", "INSERT INTO t VALUES (?)", [new Date(5)]), await ask("get", "SELECT 1 WHERE id = ?", 1), await ask("all", "SELECT 2"), await ask("get", "SELECT * FROM nothing", 3));
    out.push(await new Promise((ok) => { const rows = []; new a.Statement(db, "SELECT 3").each((_e, r) => rows.push(r), (_e, n) => ok([rows, n])); }));
    out.push(await new Promise((ok) => db.exec("CREATE TABLE t (id)", (e) => ok(e))));
    return out;
  };

  it("is written down for the request that asked, and gives the same answers without a file", async () => {
    const calls = [];
    let open = 1;
    const real = addon();
    R.listenToSqlite3(real, { who: () => open, heard: (c, who) => calls.push({ ...c, who }) });
    const went = use(real);
    open = 2;                                // the next request is open by the time the first answer arrives
    const was = await went;
    assert.deepEqual(was, [[7, 1], { id: 1 }, [{ id: 1 }, { id: 2 }], "SQLITE_ERROR", [[{ id: 1 }], 1], null]);
    assert.equal(calls[0].who, 1);
    assert.deepEqual(calls.map((c) => [c.ask, c.with]), [["INSERT INTO t VALUES (?)", [[5]]], ["SELECT 1 WHERE id = ?", [1]], ["SELECT 2", undefined], ["SELECT * FROM nothing", [3]], ["SELECT 3", undefined], ["CREATE TABLE t (id)", undefined]]);
    const without = R.pretendSqlite3({ OPEN_CREATE: 4 }, (ask, args) => calls.find((c) => c.ask === ask && JSON.stringify(c.with) === JSON.stringify(args)));
    assert.deepEqual(await use(without), was);
  });
});

describe("better-sqlite3 and Node's own SQLite", () => {
  const req = createRequire(import.meta.url);
  let own;
  try { own = req("node:sqlite"); } catch { /* before Node 22 there is none */ }
  const Real = own?.DatabaseSync, { dlopen } = process;
  const back = () => { process.dlopen = dlopen; if (own) own.DatabaseSync = Real; };
  after(back);
  const matching = (calls, unknown = []) => (ask, args) => { const c = calls.find((x) => x.ask === ask && JSON.stringify(x.with) === JSON.stringify(args)); if (!c) unknown.push(ask); return c; };

  // The native half, and the class for errors that its JavaScript half hands over, which insists on a code.
  class SqliteError extends Error { constructor(m, code) { if (typeof code !== "string") throw new TypeError("Expected second argument to be a string"); super(m); this.code = code; } }
  class Statement {
    constructor(sql) { this.sql = sql; }
    all(...a) { if (/\?/.test(this.sql) && !a.length) throw new RangeError("Too few parameter values were provided"); if (/twice/.test(this.sql)) throw new SqliteError("UNIQUE constraint failed: t.id", "SQLITE_CONSTRAINT_UNIQUE"); return [{ title: "Mug" }]; }
    columns() { if (/^insert/i.test(this.sql)) throw new TypeError("The columns() method is only for statements that return data"); return [{ name: "title", column: "name", table: "items", database: "main", type: "TEXT" }]; }
  }
  const addon = (o) => {
    process.dlopen = (m) => { m.exports = { Database: class { prepare(sql) { return new Statement(sql); } serialize() { return Buffer.from("SQLite format 3"); } } }; };
    R.watchSqlite(o);
    const m = { exports: {} };
    process.dlopen(m, "/x/better_sqlite3.node");
    m.exports.setErrorConstructor?.(SqliteError);
    return new m.exports.Database("x.db");
  };
  const says = (f) => { try { return f(); } catch (e) { return [e.constructor.name, e.message, e.code]; } };
  const use = (db) => [
    says(() => db.prepare(" SELECT name AS title FROM items").columns()), says(() => db.prepare(" SELECT name AS title FROM items").all()),
    says(() => db.prepare("INSERT INTO items VALUES (1)").columns()), says(() => db.prepare("SELECT ?").all()), says(() => db.prepare("INSERT twice").all()),
  ];

  it("gives columns() and every error back as they were", () => {
    const calls = [];
    const was = use(addon({ heard: (c) => calls.push(JSON.parse(JSON.stringify(c))) }));
    back();
    assert.equal(was[0][0].column, "name");
    assert.deepEqual(was.slice(2), [["TypeError", "The columns() method is only for statements that return data", undefined], ["RangeError", "Too few parameter values were provided", undefined], ["SqliteError", "UNIQUE constraint failed: t.id", "SQLITE_CONSTRAINT_UNIQUE"]]);
    assert.equal(calls[0].ask, "DESCRIBE SELECT name AS title FROM items");
    assert.equal(R.writes({ to: "sqlite", ask: calls[0].ask }), false);
    assert.deepEqual(use(addon({ find: matching(calls) })), was);
    back();
  });

  it("says that a copy of the whole database is not in the recording", () => {
    const calls = [], unknown = [];
    assert.equal(String(addon({ heard: (c) => calls.push(c) }).serialize()), "SQLite format 3");
    back();
    assert.deepEqual(calls, []);
    assert.equal(addon({ find: matching(calls, unknown) }).serialize().length, 0);
    back();
    assert.deepEqual(unknown, ["db.serialize(), a copy of the whole database"]);
  });

  it("does the same for columns() of node:sqlite", { skip: !Real?.prototype.prepare || !new Real(":memory:").prepare("SELECT 1").columns }, () => {
    const calls = [], ask = (db) => db.prepare("SELECT id, name AS title FROM items").columns().map((c) => ({ ...c }));
    R.watchSqlite({ heard: (c) => calls.push(JSON.parse(JSON.stringify(c))) });
    const db = new own.DatabaseSync(":memory:");
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
    const was = ask(db);
    db.close();
    back();
    assert.deepEqual(was.map((c) => [c.name, c.column, c.type]), [["id", "id", "INTEGER"], ["title", "name", "TEXT"]]);
    R.watchSqlite({ find: matching(calls) });
    assert.deepEqual(ask(new own.DatabaseSync(":memory:")), was);
    back();
  });
});

describe("libSQL", () => {
  let Real;
  try { Real = createRequire(import.meta.url)("node:sqlite").DatabaseSync; } catch { /* this Node has none */ }
  /** The native half of the libsql package, over Node's own SQLite. */
  const native = (calls) => {
    const err = (e) => Object.assign(e, { libsqlError: true, rawCode: e.errcode, code: "SQLITE_ERROR" }), t = (f) => { calls.n++; try { return f(); } catch (e) { throw err(e); } };
    const list = (p) => (Array.isArray(p) ? p : [p]);
    const all = {
      databaseOpen: (file) => new Real(file), databaseInTransaction: (db) => db.isTransaction,
      databasePrepareSync(sql) { return t(() => this.prepare(sql)); }, databaseExecSync(sql) { t(() => this.exec(sql)); },
      statementRaw() { if (!this.columns().length) throw new Error("no rows"); }, statementIsReader() { return this.columns().length > 0; },
      statementRun(p) { return t(() => this.run(...list(p))); }, statementGet(p) { return t(() => this.get(...list(p))); }, statementColumns() { return t(() => this.columns().map((c) => ({ name: c.name, type: c.type }))); },
      statementRowsSync(p) { return t(() => ({ it: this.iterate(...list(p)) })); },
      rowsNext(into) { for (let i = 0; i < into.length; i++) { const x = this.it.next(); if (x.done) return; into[i] = x.value; } },
    };
    for (const k of ["databasePrepare", "databaseExec", "statementRows"]) all[`${k}Async`] = async function (...a) { return all[`${k}Sync`].apply(this, a); };
    return all;
  };
  const use = async (x) => {
    const db = x.databaseOpen(":memory:"), out = [], at = async (f) => { try { out.push(await f()); } catch (e) { out.push([e.message, e.code, e.rawCode, e.libsqlError]); } };
    const rows = (h, n = 100) => { const all = []; for (;;) { const b = Array(n); x.rowsNext.call(h, b); all.push(...b.filter(Boolean)); if (!b[n - 1]) return all; } };
    x.databaseExecSync.call(db, "create table t(a integer primary key, b text)");
    const ins = x.databasePrepareSync.call(db, "insert into t(b) values(?)");
    for (let i = 0; i < 230; i++) x.statementRun.call(ins, ["row " + i]);
    const all = x.databasePrepareSync.call(db, "select * from t where a > ? order by a"), one = x.databasePrepareSync.call(db, "select b from t where a = $a");
    await at(() => rows(x.statementRowsSync.call(all, [0])).length); await at(() => rows(x.statementRowsSync.call(all, [228]))); await at(async () => rows(await x.statementRowsAsync.call(all, [229])));
    await at(() => x.statementGet.call(one, { a: 7 })); await at(() => x.statementGet.call(one, { a: 7000 })); await at(() => x.statementColumns.call(all)); await at(() => [x.statementIsReader.call(all), x.statementIsReader.call(ins)]);
    await at(() => x.statementRaw.call(ins, true) ?? "fine"); await at(() => x.databasePrepareSync.call(db, "select * from nope")); await at(() => x.databasePrepareAsync.call(db, "selec")); await at(() => x.databaseExecSync.call(db, "insert into t(a) values(1)"));
    x.statementRun.call(x.databasePrepareSync.call(db, "BEGIN IMMEDIATE"), []); await at(() => x.databaseInTransaction(db)); await x.databaseExecAsync.call(db, "ROLLBACK"); await at(() => x.databaseInTransaction(db));
    // Reading stops after the first hundred.
    await at(() => { const b = Array(100); x.rowsNext.call(x.statementRowsSync.call(all, [1]), b); return b.length; });
    await new Promise((ok) => setImmediate(() => setImmediate(ok)));
    return out;
  };

  it("gives the same answers without a file", { skip: !Real?.prototype.prepare || !new Real(":memory:").prepare("SELECT 1").columns || new Real(":memory:").isTransaction === undefined }, async () => {
    const calls = { n: 0 }, heard = [], x = native(calls);
    assert.ok(R.isLibsql(x));
    const was = await use(R.listenToLibsql(x, { heard: (c) => heard.push(c) })), before = calls.n;
    assert.deepEqual(was[1].map((r) => ({ ...r })), [{ a: 229, b: "row 228" }, { a: 230, b: "row 229" }]);
    assert.deepEqual(was.slice(8, 10).map((e) => e[0]), ["no such table: nope", 'near "selec": syntax error']);
    const f = new R.Finder(JSON.parse(JSON.stringify(heard)), new R.Same());
    const now = await use(R.pretendLibsql(undefined, (ask, w) => f.find("sqlite", ask, w), (ask) => f.peek("sqlite", ask)));
    assert.deepEqual(JSON.parse(JSON.stringify(now.with(7, 0))), JSON.parse(JSON.stringify(was.with(7, 0))));
    assert.match(now[7][0], /only for statements that return data/);
    const seen = f.finish();
    assert.deepEqual([seen.missing, seen.unknown, seen.extra, seen.changed], [[], [], [], []]);
    assert.equal(calls.n, before);
  });

  it("says once that a statement changed, not again for its columns", () => {
    const at = (ask, now) => ({ was: { to: "sqlite", ask }, now: { to: "sqlite", ask: now }, differs: [{ at: "ask", was: ask, now }] });
    const s = { calls: 3, missing: [], extra: [], unknown: [{ to: "sqlite", ask: "DESCRIBE select z from t" }, { to: "sqlite", ask: "select z from t" }], changed: [at("DESCRIBE select a from t", "DESCRIBE select b from t"), at("select a from t", "select b from t"), at("DESCRIBE select c from t", "DESCRIBE select d from t")] };
    const out = R.calls(s);
    assert.equal(out.length, 3, out.join("\n"));
    assert.match(out.join("\n"), /select z from t[\s\S]*"select a from t"[\s\S]*"DESCRIBE select c from t"/);
  });

  it("knows which statements give rows back", () => {
    for (const s of ["select 1", "-- a\nselect 1", "/* b */ values (1)", "insert into t values (1) returning a", "with x as (select 1) select * from x", "PRAGMA journal_mode = WAL", "pragma table_info(t)", "pragma user_version"]) assert.ok(R.givesRows(s), s);
    for (const s of ["insert into t values (1)", "with x as (select 1) insert into t select * from x", "pragma foreign_keys = on", "pragma main.user_version=3", "begin", "create table t(a)"]) assert.ok(!R.givesRows(s), s);
  });
});

describe("the app's own error", () => {
  it("points at the first place in the project's files", () => {
    const at = path.join(work, "server.js");
    const said = `booting\nTypeError: Cannot read properties of undefined (reading 'banned')\n    at Array.map (<anonymous>)\n    at run (${path.join(work, "node_modules", "x", "i.js")}:3:4)\n    at async check (${at}:12:9)\n    at node:internal/x:1:1\n`;
    assert.deepEqual(R.trouble(said, fs.realpathSync(work)), { message: "TypeError: Cannot read properties of undefined (reading 'banned')", file: "server.js", line: 12, in: "check" });
    assert.equal(R.trouble("all good\nlistening", work), undefined);
  });

  it("reads a stack that a logger put into one line of JSON", () => {
    const at = path.join(fs.realpathSync(work), "a.js");
    const t = R.trouble(JSON.stringify({ level: "error", err: { stack: `Error: no such order\n    at find (${at}:7:1)` } }), fs.realpathSync(work));
    assert.equal(t.line, 7);
    assert.match(t.message, /no such order/);
  });
});

describe("starting an app", () => {
  it("runs the script of npm start without npm, unless there is more to it", () => {
    const d = tempDir("direct");
    const pkg = (scripts) => fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "x", scripts }));
    pkg({ start: "node server.js", dev: "tsx watch a.ts" });
    assert.equal(R.direct(["npm", "start"], d).script, "node server.js");
    assert.equal(R.direct(["npm", "run", "dev", "--", "--port=1"], d).script, "tsx watch a.ts --port=1");
    assert.equal(R.direct(["node", "server.js"], d), null);
    pkg({ start: "node server.js", prestart: "node make.js" });
    assert.equal(R.direct(["npm", "start"], d), null);
  });

  it("does the same for the steps of a build, but not for a command of your own or in another shell", () => {
    const d = tempDir("steps");
    for (const f of ["", "shared"]) { fs.mkdirSync(path.join(d, f), { recursive: true }); fs.writeFileSync(path.join(d, f, "package.json"), JSON.stringify({ name: f || "top", scripts: { build: `tsc -p ${f || "."}` } })); }
    const both = "npm --prefix shared run build && npm run build";
    assert.deepEqual(R.steps(both, d).map((s) => [s.script, s.cwd]), [["tsc -p shared", path.join(d, "shared")], ["tsc -p .", d]]);
    for (const own of ["cd shared && npm run build", "npm run build && node after.js", "npm run build > log", "make"]) assert.equal(R.steps(own, d), null, own);
    fs.writeFileSync(path.join(d, ".npmrc"), "fund=false\nscript-shell=bash\n");
    assert.equal(R.steps(both, d), null);
  });

  it("knows when it runs from built files", async () => {
    const d = tempDir("built");
    const pkg = (scripts) => fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: "x", scripts }));
    const all = async (f) => f, none = async () => [];
    pkg({ build: "tsc", start: "node dist/main.js" });
    fs.mkdirSync(path.join(d, "dist")); fs.writeFileSync(path.join(d, "dist/main.js"), "");
    const built = async (ignored) => { const { build, stale } = await R.buildFor(["npm", "start"], d, d, ignored); assert.deepEqual(stale, []); return build; };
    assert.equal(await built(all), "npm run build");
    assert.equal(await built(none), undefined);
    pkg({ build: "next build", start: "next start" });
    assert.equal(await built(none), "npm run build");
    pkg({ build: "tsc", start: "npm run build && node dist/main.js" });
    assert.equal(await built(all), undefined);
  });
});

describe("several packages in one repository", () => {
  const put = (dir, files) => { for (const [f, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), typeof v === "string" ? v : JSON.stringify(v)); } };
  const link = (dir, name, to) => { const at = path.join(dir, "node_modules", name); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(path.join(dir, to), at, "junction"); };

  it("knows which app a command starts, and in which folder", async () => {
    const d = fs.realpathSync(tempDir("which"));
    put(d, {
      "package.json": { private: true, scripts: { start: "npm start -w api", web: "cd apps/web && npm run dev", all: "turbo run start", old: "node old.js" } }, "package-lock.json": {},
      "apps/api/package.json": { name: "@lab/api", scripts: { start: "node server.js", dev: "node --watch server.js" } },
      "apps/web/package.json": { name: "@lab/web", scripts: { start: "node web.js", dev: "node web.js" } },
      "packages/shared/package.json": { name: "@lab/shared" },
    });
    git(d, "init", "-q");
    const where = async (text, from = ".") => { const r = await R.runsIn(text.split(" "), path.join(d, from), d); return `${path.relative(d, r.cwd).replace(/\\/g, "/") || "."}: ${r.command.join(" ")}`; };
    const api = "apps/api: npm start";
    for (const text of ["npm start -w @lab/api", "npm start --workspace=apps/api", "npm --prefix apps/api start"]) assert.equal(await where(text), api, text);
    assert.equal(await where("npm run dev -w apps/api -- --port 1"), "apps/api: npm run dev -- --port 1");
    for (const text of ["pnpm --filter api start", "pnpm -F @lab/api start", "pnpm -C apps/api start"]) assert.equal(await where(text), "apps/api: pnpm start", text);
    for (const text of ["yarn workspace @lab/api start", "yarn --cwd apps/api start"]) assert.equal(await where(text), "apps/api: yarn start", text);
    for (const text of ["npx turbo run start --filter=@lab/api", "pnpm turbo start -F api"]) assert.equal(await where(text), "apps/api: npm run start", text);
    // A script at the top that only passes it on.
    assert.equal(await where("npm run web"), "apps/web: npm run dev");
    // Nothing to follow, or nothing that is there: left as it is.
    for (const text of ["npm run old", "node server.js", "npm start -w nobody", "npm start --if-present -w api", "npm run dev -w @lab/shared"]) assert.equal(await where(text), `.: ${text}`, text);
    assert.equal(await where("npm start", "apps/web"), "apps/web: npm start");
    await assert.rejects(where("npm run all"), /starts 2 apps at once: apps\/api, apps\/web\. Record one at a time, for example:\n {2}ctrlwhy record npx turbo run start --filter=@lab\/api/);
  });

  it("builds what the app loads from the others first, and says so when it can't", async () => {
    const d = fs.realpathSync(tempDir("chain"));
    put(d, {
      "package.json": { private: true }, "pnpm-lock.yaml": "",
      "apps/api/package.json": { name: "api", scripts: { start: "node dist/main.js", build: "tsc" }, dependencies: { "@lab/a": "workspace:*", "@lab/source": "workspace:*", express: "5" } }, "apps/api/dist/main.js": "",
      "packages/a/package.json": { name: "@lab/a", exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } }, scripts: { build: "tsc" }, dependencies: { "@lab/b": "workspace:*" }, devDependencies: { "@lab/tools": "workspace:*" } },
      "packages/b/package.json": { name: "@lab/b", main: "dist/index.js", scripts: { build: "tsc" } },
      "packages/source/package.json": { name: "@lab/source", main: "src/index.js", scripts: { build: "tsc" } },
      "packages/tools/package.json": { name: "@lab/tools", main: "dist/index.js", scripts: { build: "tsc" } },
    });
    git(d, "init", "-q");
    const api = path.join(d, "apps/api"), ignored = async (files) => files.filter((f) => /[\\/]dist[\\/]/.test(f));
    assert.deepEqual(await R.buildFor(["pnpm", "start"], api, d, ignored), { build: "pnpm --dir ../../packages/b run build && pnpm --dir ../../packages/a run build && pnpm run build", stale: [] });
    // Started from the top, it is still the app's own package that is built.
    assert.deepEqual(await R.buildFor(["node", "apps/api/dist/main.js"], d, d, ignored), { build: "pnpm --dir packages/b run build && pnpm --dir packages/a run build && pnpm --dir apps/api run build", stale: [] });
    // turbo builds the others by itself.
    put(d, { "apps/api/package.json": { name: "api", scripts: { start: "node dist/main.js", build: "turbo run build --filter=api" }, dependencies: { "@lab/a": "workspace:*" } } });
    assert.equal((await R.buildFor(["pnpm", "start"], api, d, ignored)).build, "pnpm run build");
    put(d, { "apps/api/package.json": { name: "api", scripts: { start: "node server.js" }, dependencies: { "@lab/b": "workspace:*" } }, "apps/api/server.js": "", "packages/b/package.json": { name: "@lab/b", main: "dist/index.js" } });
    assert.deepEqual(await R.buildFor(["pnpm", "start"], api, d, ignored), { build: undefined, stale: ["@lab/b"] });
  });

  it("finds a change in a package that the app loads as a built file, also when a build puts its folder into the answer", async () => {
    const d = tempDir("mono"), later = (text) => { git(d, "add", "-A"); git(d, "commit", "-qm", text); };
    put(d, {
      "package.json": { private: true, workspaces: ["apps/*", "packages/*"] }, "package-lock.json": { lockfileVersion: 3, packages: {} }, ".gitignore": "node_modules\ndist\n",
      "apps/api/package.json": { name: "api", scripts: { start: "node server.js" }, dependencies: { "@lab/shared": "*" } },
      "apps/api/server.js": `const { total, page } = require("@lab/shared");
require("node:http").createServer((q, r) => { const html = q.url === "/page"; r.setHeader("content-type", html ? "text/html" : "application/json"); r.end(html ? page(9.99) : JSON.stringify({ total: total(9.99) })); }).listen(process.env.PORT);
`,
      "packages/shared/package.json": { name: "@lab/shared", main: "dist/index.js", scripts: { build: "node build.js" } },
      "packages/shared/build.js": `const fs = require("node:fs"), id = 10000 + parseInt(require("node:crypto").createHash("md5").update(__dirname).digest("hex").slice(0, 4), 16);
fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/index.js", fs.readFileSync("src/index.js", "utf8").replace("FOLDER", id));
`,
      "packages/shared/src/index.js": `// Rounded down, because the invoices are.
exports.total = (n) => Math.floor(n * 119) / 100;
exports.page = (n) => "<p data-module=FOLDER>Total " + exports.total(n) + "</p>";
`,
      "traffic.mjs": `for (const u of ["/total", "/page"]) await (await fetch("http://127.0.0.1:" + process.env.PORT + u)).text();\n`,
    });
    link(d, "@lab/shared", "packages/shared");
    git(d, "init", "-q", "-b", "main"); git(d, "config", "core.autocrlf", "false");
    assert.equal(spawnSync(process.execPath, ["build.js"], { cwd: path.join(d, "packages/shared") }).status, 0);
    later("The shop");
    const PORT = String(await new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); }));
    const r = run(d, ["record", "--with", "node traffic.mjs", "npm", "start", "-w", "api"], { PORT });
    assert.match(r.out, /✓ 2 requests in apps\/api\/\.ctrlwhy/, r.out);
    assert.match(r.out, /so `npm --prefix \.\.\/\.\.\/packages\/shared run build` comes before every test/, r.out);
    later("Record the requests");
    const shared = path.join(d, "packages/shared/src/index.js");
    fs.writeFileSync(shared, fs.readFileSync(shared, "utf8").replace("Math.floor", "Math.round"));
    later("Shared: simpler");
    fs.appendFileSync(path.join(d, "apps/api/server.js"), "// The end.\n");
    later("Later");
    // From the top: the recording lies in the folder of the app.
    const t = run(d, ["test"], { PORT });
    assert.equal(t.code, 1, t.out);
    assert.match(t.out, /2 requests: 2 changed/, t.out);
    assert.match(t.out, /changed in [0-9a-f]{7} Shared: simpler/, t.out);
    assert.match(t.out, /packages\/shared\/src\/index\.js:2\n/, t.out);
    assert.match(t.out, /✓ With only this line put back, it is 11\.88 again/, t.out);
    assert.equal(t.out.match(/ changed in /g).length, 1, t.out);
    // No commit says why, but the comment above the line did.
    assert.match(t.out, /Why it was that way: [0-9a-f]{7} The shop [^\n]*\n\s+“Rounded down, because the invoices are\.”  comment in packages\/shared\/src\/index\.js:1\n/, t.out);
    assert.doesNotMatch(t.out, /Nobody wrote down/, t.out);
    assert.equal(git(d, "status", "--porcelain"), "");
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
  });

  it("says so when the port is taken", async () => {
    const d = tempDir("taken"), other = net.createServer();
    await new Promise((ok) => other.listen(0, "127.0.0.1", ok));
    const { port } = other.address();
    // As Express 5 does it: the same function hears that it listens and that it can't.
    fs.writeFileSync(path.join(d, "app.js"), `const s = require("node:http").createServer(), done = () => console.log("listening"); s.once("error", done); s.listen(${port}, "127.0.0.1", done);\n`);
    const r = run(d, ["record", "node", "app.js"]);
    other.close();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, new RegExp(`Port ${port} is already taken`), r.out);
  });
});

describe("the demo: from a changed answer to the reason", () => {
  let dir;
  before(async () => { dir = await R.makeDemo(fs.mkdtempSync(path.join(work, "demo-"))); });

  it("names the commit, the line, the word and why it was that way", () => {
    const r = run(dir, ["test"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.text, /✗ POST \/orders\n\s+total\s+54\.56\s+→\s+54\.55/);
    assert.match(r.text, /5 requests: 4 the same, 1 changed/);
    assert.match(r.text, /POST \/orders changed in [0-9a-f]{7} Simplify the money helpers\n\s+Sam/);
    assert.match(r.text, /money\.js:2/);
    assert.match(r.text, /With only round back in place of floor, it is 54\.56 again/);
    assert.match(r.text, /Why it was that way: [0-9a-f]{7} Round order totals to the nearest cent/);
    assert.match(r.text, /the payment provider rejects an order when its total and ours differ/);
    assert.equal(git(dir, "status", "--porcelain"), "", "the folder is left alone");
    assert.equal(git(dir, "worktree", "list").split("\n").length, 1, "no private copy stays behind");
  });

  it("says the same as JSON", () => {
    const v = JSON.parse(run(dir, ["test", "--json"]).text);
    assert.equal(v.ok, false);
    assert.equal(v.causes.length, 1);
    const x = v.causes[0];
    assert.deepEqual([x.title, x.author, x.proven, x.lines[0].file, x.lines[0].line, x.lines[0].words], ["Simplify the money helpers", "Sam", true, "money.js", 2, ["round", "floor"]]);
    assert.equal(x.commit, git(dir, "log", "-1", "--format=%H", "--grep=Simplify the money"));
    assert.match(x.whyBefore.quote, /payment provider/);
  });

  it("marks the line on a pull request", () => {
    const summary = path.join(work, "summary.md");
    fs.writeFileSync(summary, "");
    const r = run(dir, ["test", "--format", "github"], { GITHUB_STEP_SUMMARY: summary });
    assert.match(r.text, /^::error file=money\.js,line=2,title=This line changes an answer::POST \/orders: total/m);
    assert.match(fs.readFileSync(summary, "utf8"), /Simplify the money helpers/);
  });

  it("writes one JUnit case per request with the difference in the failure", () => {
    const r = run(dir, ["test", "--format", "junit", "--no-find"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.text, /^<\?xml [^>]+>\s*<testsuite [^>]*tests="5" failures="1"/);
    assert.equal(r.text.match(/<testcase /g).length, 5);
    assert.equal(r.text.match(/<failure /g).length, 1);
    const failure = r.text.match(/<testcase [^>]*name="POST \/orders[^"]*"[^>]*>\s*<failure [^>]*>([\s\S]*?)<\/failure>/);
    assert.ok(failure, r.text);
    assert.match(failure[1], /total\s+54\.56\s+→\s+54\.55/);
    assert.match(r.text, /<\/testsuite>\s*$/);
  });

  it("keeps JUnit explanations with the right recording even when requests have the same name", () => {
    const tests = [1, 2].map((n) => ({ n, r: { request: 'GET /a?x=1&y="two"' } }));
    const played = { results: new Map(), why: "No <answer>.\u0000" };
    const causes = [{ tests: [1], hunks: [{ file: "shop.js", at: 3, was: ["before"], now: ["after"] }] }];
    const found = { causes, outside: [{ tests: [2], why: "No history.", hints: [] }], commits: 1, ran: 1, ms: 10 };
    const report = R.junit(tests, { played, failing: [1, 2], found, stories: new Map() });
    assert.match(report, /GET \/a\?x=1&amp;y=&quot;two&quot;/);
    assert.match(report, /No &lt;answer&gt;\./);
    assert.doesNotMatch(report, /\u0000/);
    const [first, second] = report.split("</testcase>");
    assert.match(first, /shop\.js:3/);
    assert.doesNotMatch(first, /No history/);
    assert.match(second, /No history/);
    assert.doesNotMatch(second, /shop\.js/);
  });

  it("answers since when, for one field", () => {
    const r = run(dir, ["why", "POST /orders", "total"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.text, /POST \/orders total is 54\.55[\s\S]*It was 54\.56 before[\s\S]*changed in [0-9a-f]{7} Simplify the money helpers/);
  });

  it("names the old value of the field that was asked about, not of another one", () => {
    assert.match(run(dir, ["why", "POST /orders", "currency"]).text, /server\.js:19[\s\S]*With only this line put back, the answer has no currency again\./);
    assert.match(run(dir, ["why", "POST /orders", "items"]).text, /the answer has no items again\./);
  });

  it("puts the commit next to every field of an answer", () => {
    const r = run(dir, ["blame", "POST /orders", "--json"]);
    const { status, fields } = JSON.parse(r.text);
    assert.deepEqual(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, `${f.author}: ${f.title}`])), {
      id: "Ann: A small shop: products and orders", total: "Sam: Simplify the money helpers", currency: "Mia: Say which currency a total is in",
      items: "Sam: Count the items of an order", createdAt: "Ann: A small shop: products and orders",
    });
    assert.equal(status.value, 201);
    assert.equal(fields.total.before, 54.56);
    assert.deepEqual(Object.keys(fields).filter((k) => fields[k].madeUp), ["id", "createdAt"]);
    assert.ok(Object.values(fields).every((f) => !f.earlier), "the first commit still runs");
  });

  it("says which fields come from changes that are not committed", () => {
    const f = path.join(dir, "server.js"), was = fs.readFileSync(f, "utf8");
    fs.writeFileSync(f, was.replace('currency: "EUR"', 'currency: "euro", paid: false'));
    try {
      const r = run(dir, ["blame", "POST /orders"]);
      assert.match(r.text, /-------  you  not committed +"currency": "euro",   was "EUR"/);
      assert.match(r.text, /-------  you  not committed +"paid": false,/);
      assert.match(r.text, /[0-9a-f]{7}  Sam  3 months ago +"items": 1,/, "the rest keeps its commits");
    } finally { fs.writeFileSync(f, was); }
  });

  it("looks at one request, and can leave the search out", () => {
    const one = run(dir, ["test", "GET /products"]);
    assert.equal(one.code, 0, one.out);
    assert.match(one.text, /1 request: 1 the same/);
    const fast = run(dir, ["test", "--no-find"]);
    assert.equal(fast.code, 1);
    assert.doesNotMatch(fast.text, /changed in/);
    assert.match(run(dir, ["test", "PUT /nothing"]).out, /No recorded request matches/);
  });

  it("keeps the new answer with the reason for it, and shows that reason the next time", () => {
    const a = run(dir, ["accept", "--why", "The bank rounds down since May"]);
    assert.equal(a.code, 0, a.out);
    assert.equal(run(dir, ["test"]).code, 0);
    git(dir, "commit", "-qam", "Accept the new total");
    fs.writeFileSync(path.join(dir, "money.js"), fs.readFileSync(path.join(dir, "money.js"), "utf8").replace("floor", "ceil"));
    const r = run(dir, ["test"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.text, /changed by your uncommitted changes/);
    assert.match(r.text, /The recorded answer was accepted[\s\S]*The bank rounds down since May/);
    git(dir, "checkout", "-q", "money.js");
  });

  it("points at the line that throws, and goes on with the other requests", () => {
    const file = path.join(dir, "server.js"), text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, text.replace("const price = new Map(rows", "setTimeout(() => { throw new Error('boom'); });\n    await new Promise((ok) => setTimeout(ok, 200));\n    const price = new Map(rows"));
    const r = run(dir, ["test"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.text, /Error: boom/);
    assert.match(r.text, /server\.js:\d+/);
    assert.match(r.text, /[23] the same/);
    git(dir, "checkout", "-q", "server.js");
  });

  it("says so when the app doesn't start", () => {
    const file = path.join(dir, "server.js"), text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, `require("./not-there");\n${text}`);
    const r = run(dir, ["test"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /not-there/);
    const report = run(dir, ["test", "1", "--format", "junit"]);
    assert.equal(report.code, 2, report.out);
    assert.match(report.text, /<testsuite [^>]*tests="1"[^>]*errors="1"/);
    assert.match(report.text, /<error [^>]*>[\s\S]*not-there/);
    git(dir, "checkout", "-q", "server.js");
  });

  it("doesn't call it a success when there was nothing to test", () => {
    const dir = tempDir("skipped");
    fs.mkdirSync(path.join(dir, ".ctrlwhy", "requests"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".ctrlwhy", "app.json"), JSON.stringify({ version: 1, command: ["node", "app.js"], cwd: ".", node: "v22.0.0", tz: "UTC", at: "2026-12-28T10:00:00.000Z", ports: [3000], services: {} }));
    for (const n of [1, 2]) fs.writeFileSync(path.join(dir, ".ctrlwhy", "requests", `00${n}-GET-a.json`), JSON.stringify({ request: "GET /a", headers: {}, calls: [], response: { status: 200, headers: {} }, skip: "It was not answered.", at: "2026-12-28T10:00:00.000Z", took: 1 }));
    const all = run(dir, ["test"]), one = run(dir, ["test", "1"]);
    assert.equal(all.code, 2, all.out);
    assert.match(all.out, /✗ None of the 2 requests can be replayed, so nothing was tested\.\n\s+GET \/a\s+It was not answered/);
    assert.match(one.out, /✗ GET \/a can't be replayed/);
    assert.equal(JSON.parse(run(dir, ["test", "--json"]).text).ok, false);
    const report = run(dir, ["test", "--format", "junit"]);
    assert.equal(report.code, 2, report.out);
    assert.match(report.text, /<testsuite [^>]*tests="2"[^>]*skipped="2"/);
    assert.match(report.text, /<skipped message="It was not answered\."/);
    assert.doesNotMatch(report.text, /<failure/);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("says in the report that the build failed", () => {
    const dir = tempDir("unbuilt");
    fs.mkdirSync(path.join(dir, ".ctrlwhy", "requests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { build: "node -e \"console.error('src/a.ts(3,1): error <TS1005>'); process.exit(1)\"" } }));
    fs.writeFileSync(path.join(dir, ".ctrlwhy", "app.json"), JSON.stringify({ version: 1, command: ["node", "app.js"], cwd: ".", node: "v22.0.0", tz: "UTC", at: "2026-12-28T10:00:00.000Z", ports: [3000], build: "npm run build", services: {} }));
    fs.writeFileSync(path.join(dir, ".ctrlwhy", "requests", "001-GET-a.json"), JSON.stringify({ request: "GET /a", headers: {}, calls: [], response: { status: 200, headers: {} }, at: "2026-12-28T10:00:00.000Z" }));
    const report = run(dir, ["test", "--format", "junit"]), json = run(dir, ["test", "--json"]);
    assert.equal(report.code, 2, report.out);
    assert.match(report.text, /<testsuite [^>]*errors="1"[\s\S]*The build failed: npm run build[\s\S]*a\.ts\(3,1\): error &lt;TS1005&gt;/);
    assert.equal(json.code, 2, json.out);
    assert.equal(JSON.parse(json.text).ok, false);
    assert.match(JSON.parse(json.text).error, /The build failed: npm run build/);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("has nothing to say without a recording", () => {
    const r = run(work, ["test"]);
    assert.equal(r.code, 1);
    assert.match(r.out, /no recording here yet/);
  });
});

// ---------------------------------------------------------------- recording, next to a database that is only a stand-in

/** TLS with a key that both sides know, so that the tests need no certificate. */
const KEY = "00112233445566778899aabbccddeeff";
const PSK = { ciphers: "PSK-AES128-GCM-SHA256", minVersion: "TLSv1.2", maxVersion: "TLSv1.2" };

/** Speaks just enough Postgres to be recorded: every question gets the rows `reply` gives for it. `secure`: only over TLS. */
function database(reply, secure) {
  const int = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; }, short = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
  const msg = (t, ...p) => { const b = Buffer.concat(p); return Buffer.concat([Buffer.from(t), int(b.length + 4), b]); };
  const server = net.createServer((plain) => {
    if (!secure) { talk(plain); return; }
    plain.on("error", () => {});
    plain.once("data", (d) => { if (d.readInt32BE(4) !== 80877103) { plain.destroy(); return; } plain.write("S"); talk(new tls.TLSSocket(plain, { isServer: true, ...PSK, pskCallback: () => Buffer.from(KEY, "hex") })); });
  });
  const talk = (s) => {
    let buf = Buffer.alloc(0), open = false, sql = "", args = [];
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!open) { if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return; buf = buf.subarray(buf.readInt32BE(0)); open = true; s.write(Buffer.concat([msg("R", int(0)), msg("S", Buffer.from("server_version\x0016.0\x00")), msg("Z", Buffer.from("I"))])); }
      while (buf.length > 4 && buf.length > buf.readInt32BE(1)) {
        const t = String.fromCharCode(buf[0]), b = buf.subarray(5, 1 + buf.readInt32BE(1));
        buf = buf.subarray(1 + buf.readInt32BE(1));
        if (t === "P") { const z = b.indexOf(0); sql = b.toString("utf8", z + 1, b.indexOf(0, z + 1)); }
        if (t === "B") { let at = 4; args = []; const n = b.readInt16BE(at); at += 2; for (let i = 0; i < n; i++) { const l = b.readInt32BE(at); args.push(b.toString("utf8", at + 4, at + 4 + l)); at += 4 + l; } }
        if (t !== "S") continue;
        const rows = reply(sql, args), names = Object.keys(rows[0] || {});
        s.write(Buffer.concat([msg("1"), msg("2"),
          names.length ? msg("T", short(names.length), ...names.flatMap((n) => [Buffer.from(n + "\0"), int(0), short(0), int(25), short(-1), int(-1), short(0)])) : msg("n"),
          ...rows.map((r) => msg("D", short(names.length), ...names.flatMap((n) => { const v = Buffer.from(String(r[n])); return [int(v.length), v]; }))),
          msg("C", Buffer.from(`${/^\s*(\w+)/.exec(sql)[1].toUpperCase()} ${rows.length}\0`)), msg("Z", Buffer.from("I"))]));
      }
    });
  };
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ port: server.address().port, close: () => new Promise((done) => { server.close(done); server.closeAllConnections?.(); }) })));
}

describe("an app that isn't quite as it was", () => {
  const free = () => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
  it("may turn a request away once while it starts, and may open its servers on other ports", async () => {
    const dir = tempDir("ports");
    fs.writeFileSync(path.join(dir, "app.js"), `const http = require("node:http"), fs = require("node:fs"), json = { "content-type": "application/json" };
http.createServer((q, r) => { const busy = process.env.CTRLWHY_HOOK === "replay" && !fs.existsSync("tried"); if (busy) fs.writeFileSync("tried", ""); r.writeHead(busy ? 503 : 200, json); r.end('{"shop":1}'); }).listen(process.env.SHOP);
http.createServer((q, r) => { r.writeHead(q.url === "/health" ? 200 : 404, json); r.end('{"up":true}'); }).listen(process.env.ADMIN);
`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `for (const u of [process.env.SHOP + "/", process.env.ADMIN + "/health"]) await (await fetch("http://127.0.0.1:" + u)).text();\n`);
    const go = async (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", windowsHide: true, env: { ...process.env, SHOP: String(await free()), ADMIN: String(await free()), NO_COLOR: "1", CTRLWHY_GITHUB: "off" } }); return { code: r.status, out: r.stdout + r.stderr }; };
    const r = await go("record", "--with", "node traffic.mjs", "node", "app.js");
    assert.match(r.out, /✓ 2 requests in \.ctrlwhy\n/, r.out);
    assert.doesNotMatch(r.out, /can't be replayed/, r.out);
    const t = await go("test");
    assert.match(t.out, /✓ 2 requests: 2 the same/, t.out);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("the computer a replay runs on", () => {
  it("looks calm to an app that turns requests away when it is busy", () => {
    const dir = tempDir("calm"), meter = path.join(dir, "node_modules", "toobusy-js");
    fs.mkdirSync(meter, { recursive: true });
    fs.writeFileSync(path.join(meter, "index.js"), `let last = Date.now(), lag = 0;
setInterval(() => { const now = Date.now(); lag = Math.max(0, now - last - 20); last = now; }, 20).unref();
module.exports = () => lag > 100;
`);
    fs.writeFileSync(path.join(dir, "app.js"), `const http = require("node:http"), { monitorEventLoopDelay, performance } = require("node:perf_hooks"), toobusy = require("toobusy-js");
const delay = monitorEventLoopDelay({ resolution: 10 }), start = performance.eventLoopUtilization(); delay.enable();
http.createServer((q, r) => { setTimeout(() => {
  const busy = [toobusy(), delay.mean / 1e6 > 110, delay.max / 1e6 > 260, performance.eventLoopUtilization(start).utilization > 0.95];
  r.writeHead(busy.includes(true) ? 503 : 200, { "content-type": "application/json" }); r.end(JSON.stringify({ busy }));
  if (process.env.HOG) { const t = process.hrtime.bigint(); while (process.hrtime.bigint() - t < 400000000n); }
}, 60); }).listen(0);
`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `await new Promise((ok) => setTimeout(ok, 300));\nfor (const u of ["/a", "/b", "/c"]) await (await fetch("http://127.0.0.1:" + process.env.PORT + u)).text();\n`);
    const r = run(dir, ["record", "--with", "node traffic.mjs", "node", "app.js"]);
    assert.match(r.out, /✓ 3 requests in \.ctrlwhy\n/, r.out);
    const at = path.join(dir, ".ctrlwhy", "requests");
    fs.readdirSync(at).forEach((f, i) => { const x = JSON.parse(fs.readFileSync(path.join(at, f), "utf8")); assert.deepEqual(x.response.body, { busy: [false, false, false, false] }); fs.writeFileSync(path.join(at, f), JSON.stringify({ ...x, at: new Date(Date.parse(x.at) + i * 600_000).toISOString() })); });
    const t = run(dir, ["test", "--no-find"], { HOG: "1" });
    assert.match(t.out, /✓ 3 requests: 3 the same/, t.out);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("may stop reading halfway, and the recording is still made", async () => {
    const dir = tempDir("pipe"), { spawn } = await import("node:child_process");
    fs.writeFileSync(path.join(dir, "app.js"), "require('node:http').createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end('{\"ok\":true}'); }).listen(0);\n");
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `for (let i = 0; i < 12; i++) await (await fetch("http://127.0.0.1:" + process.env.PORT + "/" + i)).text();\n`);
    const head = (...args) => new Promise((ok) => {
      const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, windowsHide: true, env: { ...process.env, NO_COLOR: "1", CTRLWHY_GITHUB: "off" } });
      let err = "";
      p.stdout.once("data", () => p.stdout.destroy()); p.stderr.on("data", (d) => { err += d; });
      p.on("close", (code) => ok({ code, err }));
    });
    const r = await head("record", "--with", "node traffic.mjs", "node", "app.js");
    assert.deepEqual([r.code, /EPIPE|EOF/.test(r.err)], [0, false], r.err);
    assert.equal(fs.readdirSync(path.join(dir, ".ctrlwhy", "requests")).length, 12);
    fs.writeFileSync(path.join(dir, "app.js"), fs.readFileSync(path.join(dir, "app.js"), "utf8").replace("true", "false"));
    const t = await head("test", "--no-find");
    assert.deepEqual([t.code, /EPIPE|EOF/.test(t.err)], [1, false], t.err);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("may have slept, and an app that doesn't open a port is not one that stopped by itself", async () => {
    const dir = tempDir("quiet"), app = (f) => ({ command: [process.execPath, f], cwd: ".", node: "", tz: "", at: "2027-01-01T00:00:00.000Z", ports: [], services: {}, version: 1 });
    fs.writeFileSync(path.join(dir, "quiet.js"), "console.log('waiting for nothing'); setInterval(() => {}, 1000);\n");
    fs.writeFileSync(path.join(dir, "late.js"), "setTimeout(() => require('node:http').createServer((q, r) => r.end()).listen(0), 1500);\n");
    fs.writeFileSync(path.join(dir, "gone.js"), "process.exit(3);\n");
    fs.writeFileSync(path.join(dir, "shot.js"), "process.kill(process.pid, 'SIGKILL');\n");
    const play = (f, patience) => R.play(dir, path.join(dir, ".ctrlwhy"), app(f), { patience });
    const real = Date.now, jump = setTimeout(() => { Date.now = () => real() + 3_600_000; }, 700);
    const late = await play("late.js", 10_000);
    clearTimeout(jump); Date.now = real;
    assert.equal(late.ok, true, late.why);
    const [quiet, gone, shot, record] = await Promise.all([play("quiet.js", 1000), play("gone.js", 10_000), play("shot.js", 10_000), R.record({ cwd: dir, command: [process.execPath, "quiet.js"], with: "node gone.js", patience: 1000 })]);
    assert.equal(quiet.why, "The app did not open a port within 1 s.");
    assert.match(quiet.output, /waiting for nothing/);
    assert.equal(gone.why, "The app stopped by itself with exit code 3 before it was ready.");
    if (process.platform !== "win32") assert.match(shot.why, /^The app was stopped from outside \(SIGKILL, .*memory.*\) before it was ready\.$/);
    assert.equal(record.failed.why, "The app did not open a port within 1 s.");
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("an app in a private copy of its folder", () => {
  const repo = (files) => {
    const d = fs.realpathSync(tempDir("copy"));
    for (const [f, v] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), v, { mode: 0o755 }); }
    git(d, "init", "-q", "-b", "main"); git(d, "config", "core.autocrlf", "false"); git(d, "add", "-A"); git(d, "commit", "-qm", "The app");
    return d;
  };
  const free = () => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(String(port))); }); });
  const change = (d, a, b) => { const f = path.join(d, "app.js"), t = fs.readFileSync(f, "utf8"); assert.ok(t.includes(a)); fs.writeFileSync(f, t.replace(a, b)); };
  const traffic = `await (await fetch("http://127.0.0.1:" + process.env.PORT + "/")).text();\n`;

  it("may say in which folder it is", async () => {
    const d = repo({ "traffic.mjs": traffic, "app.js": `const file = require("node:path").join(__dirname, "a b", "1.png");
require("node:http").createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ file, url: "/open?file=" + encodeURIComponent(file), text: JSON.stringify([file, 3]), total: 3 })); }).listen(process.env.PORT);
` });
    const PORT = await free(), r = run(d, ["record", "--with", "node traffic.mjs", "node", "app.js"], { PORT });
    assert.equal(r.code, 0, r.out);
    git(d, "add", "-A"); git(d, "commit", "-qm", "Record");
    change(d, "total: 3", "total: 4"); git(d, "commit", "-qam", "Four is enough");
    const t = run(d, ["test"], { PORT });
    assert.match(t.out, /changed in [0-9a-f]{7} Four is enough/, t.out);
    assert.match(t.out, /✓ With only [^\n]*, it is 3 again/, t.out);
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
  });

  it("is tested there while `next dev` is running in the folder itself", async () => {
    // Stands in for Next.js, which opens its port first and then looks whether it is the only one.
    const next = `require("node:http").createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify(require(process.cwd() + "/app.js"))); }).listen(process.env.PORT, () => {
  if (require("node:fs").existsSync(".next/dev/lock")) { console.error("\\u2a2f Another next dev server is already running.\\n\\n- PID: 1"); process.exit(1); }
});`;
    const d = repo({ ".gitignore": "node_modules\n.next\n", "traffic.mjs": traffic, "app.js": "module.exports = { total: 3 };\n", "package.json": `{"scripts":{"dev":"next dev"}}`, "package-lock.json": "{}",
      "node_modules/next/cli.js": next, "node_modules/.bin/next": `#!/bin/sh\nexec node "$(dirname "$0")/../next/cli.js" "$@"\n`, "node_modules/.bin/next.cmd": `@node "%~dp0..\\next\\cli.js" %*\r\n` });
    const PORT = await free(), r = run(d, ["record", "--with", "node traffic.mjs", "npm", "run", "dev"], { PORT });
    assert.match(r.out, /✓ 1 request in \.ctrlwhy/, r.out);
    git(d, "add", "-A"); git(d, "commit", "-qm", "Record");
    fs.mkdirSync(path.join(d, ".next/dev"), { recursive: true }); fs.writeFileSync(path.join(d, ".next/dev/lock"), "");
    const same = run(d, ["test"], { PORT });
    assert.match(same.out, /✓ 1 request: 1 the same/, same.out);
    change(d, "3", "4");
    const t = run(d, ["test"], { PORT });
    assert.match(t.out, /total\s+3 {2}→ {2}4/, t.out);
    assert.match(t.out, /changed by your uncommitted changes/, t.out);
    assert.deepEqual(fs.readdirSync(path.join(d, ".next/dev")), ["lock"]);
    assert.deepEqual(fs.existsSync(path.join(d, ".git/ctrlwhy")) ? fs.readdirSync(path.join(d, ".git/ctrlwhy")) : [], []);
    // Without git there is no copy, so it says what to do.
    fs.rmSync(path.join(d, ".git"), { recursive: true, force: true, maxRetries: 3 });
    const none = run(d, ["test"], { PORT });
    assert.equal(none.code, 2, none.out);
    assert.match(none.out, /`next dev` is already running in this folder, and Next\.js allows only one\. Stop it and try again\./, none.out);
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
  });

  it("isn't mistaken for what `next dev` does by itself", () => {
    const bulk = "POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk";
    for (const [ask, body] of [[bulk, { next: ["16.5.3"] }], [bulk, `{"next":["16.5.3"]}`], ["GET https://registry.npmjs.org/-/package/next/dist-tags"], ["GET https://registry.npmjs.org/next"], ["POST https://telemetry.nextjs.org/api/v1/record", {}]]) assert.equal(R.ofNext(ask, body), true, ask);
    for (const [ask, body] of [[bulk, { next: ["16.5.3"], react: ["19.0.0"] }], [bulk, { react: ["19.0.0"] }], [bulk], [bulk, "next"], ["GET https://registry.npmjs.org/next-auth"], ["GET https://registry.npmjs.org/react"], ["GET https://example.com/next"], ["SELECT 1"]]) assert.equal(R.ofNext(ask, body), false, ask);
    for (const u of ["/_next/webpack-hmr?id=1", "/_next/hmr", "/__nextjs_font/geist.woff2", "/__nextjs_original-stack-frames"]) assert.ok(R.DEV.test(u), u);
    for (const u of ["/", "/_next/image?url=%2Fa.png", "/_next/data/x/index.json", "/hmr"]) assert.ok(!R.DEV.test(u), u);
  });
});

describe("an answer that every replay gets wrong", () => {
  it("is not taken for one that is different every time", async () => {
    const dir = tempDir("steady");
    // Two of the three /hello are the same and left out, so the counter ends lower. In a replay that is no accident.
    fs.writeFileSync(path.join(dir, "app.js"), `let hits = 0;
const routes = { "/hello": () => { hits++; return { hello: "you" }; }, "/count": () => ({ name: "counter", hits }), "/only": () => ({ hits }), "/random": () => ({ n: Math.random(), at: "x" }), "/items": () => (globalThis.asked = !globalThis.asked, { items: [1, 2].slice(0, hits - 1), left: "x" }) };
require("node:http").createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify(routes[q.url]())); }).listen(process.env.PORT);
`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `for (const u of ["/hello", "/hello", "/hello", "/count", "/only", "/random", "/items"]) await (await fetch("http://127.0.0.1:" + process.env.PORT + u)).text();\n`);
    const PORT = String(await new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); }));
    const go = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", windowsHide: true, env: { ...process.env, PORT, NO_COLOR: "1", CTRLWHY_GITHUB: "off" } }); return { code: r.status, out: r.stdout + r.stderr }; };
    const r = go("record", "--with", "node traffic.mjs", "node", "app.js");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Different on every run, so not compared: body\.n\n/, r.out);
    assert.match(r.out, /! GET \/count is not compared at body\.hits: every replay gives the same, but not what was recorded\.\n\s+3 {2}→ {2}1/, r.out);
    assert.match(r.out, /! GET \/items is not compared at body\.items\[0\]/, r.out);
    assert.match(r.out, /! GET \/only can't be replayed: Every replay gives the same answer, but not the recorded one: body\.hits/, r.out);
    // A value that is there in the recording and never in a replay used to fail right after recording.
    const t = go("test");
    assert.equal(t.code, 0, t.out);
    assert.match(t.out, /✓ 5 requests: 4 the same, 1 skipped/, t.out);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("leaves out how long things took, and headers that count", () => {
    for (const [at, was, now] of [["body.tookMs", 12, 0], ["body.uptime", 9, 1], ["body.text", "done in 12 ms", "done in 0 ms"], ["headers.x-ratelimit-remaining", "97", "99"], ["headers.x-cache", "HIT", "MISS"]]) assert.equal(R.tellsNothing(at, was, now), true, at);
    for (const [at, was, now] of [["body.items", 3, 0], ["body.pages", 3, 0], ["body.$text", "3 messages", "0 messages"], ["body.csv", "name,price", ""], ["headers.location", "/a", "/b"], ["body.time", "today", "never at all"]]) assert.equal(R.tellsNothing(at, was, now), false, at);
  });
});

describe("databases that only speak TLS", () => {
  it("are recorded and answered like any other", async () => {
    const dir = tempDir("tls");
    const db = await database((sql, args) => [{ name: args[0] === "7" ? "Ann" : "Bob" }], true);
    let secure = 0;
    const cache = tls.createServer({ ...PSK, pskCallback: () => Buffer.from(KEY, "hex") }, (s) => { secure++; s.on("error", () => {}); s.on("data", () => s.write("$5\r\ntoday\r\n")); });
    await new Promise((ok) => cache.listen(0, "127.0.0.1", ok));
    const { port } = cache.address();
    const client = `const tls = require("node:tls"), PSK = { ...${JSON.stringify(PSK)}, pskCallback: () => ({ psk: Buffer.from("${KEY}", "hex"), identity: "shop" }), checkServerIdentity: () => undefined };\n`;
    const text = R.db.replace("new Promise((resolve, reject) => {", "new Promise(async (resolve, reject) => {").replace(/const socket = net\.connect\(.*\);/, "const socket = await secure();").replace(`socket.on("connect"`, `socket.on("secureConnect"`);
    assert.match(text, /await secure[\s\S]*"secureConnect"/);
    fs.writeFileSync(path.join(dir, "db.js"), `${client}${text}
const secure = () => new Promise((ok, no) => {
  const plain = net.connect(Number(process.env.PGPORT), "127.0.0.1", () => plain.write(Buffer.concat([int(8), int(80877103)])));
  plain.on("error", no).once("data", (d) => (String(d) === "S" ? ok(tls.connect({ socket: plain, ...PSK })) : no(new Error("no TLS"))));
});
exports.get = (key) => new Promise((ok, no) => {
  const s = tls.connect({ port: Number(process.env.REDIS_PORT), host: "127.0.0.1", ...PSK }, () => s.write("*2\\r\\n$3\\r\\nGET\\r\\n$" + key.length + "\\r\\n" + key + "\\r\\n"));
  s.on("error", no).once("data", (d) => { s.end(); ok({ value: String(d).split("\\r\\n")[1], safe: s.encrypted === true }); });
});
`);
    fs.writeFileSync(path.join(dir, "app.js"), `const { get, query } = require("./db");
require("node:http").createServer(async (q, r) => { const v = await (q.url === "/day" ? get("day") : query("SELECT name FROM people WHERE id = $1", [q.url.slice(1)])).catch((e) => ({ error: e.message })); r.setHeader("content-type", "application/json"); r.end(JSON.stringify(v)); }).listen(process.env.APP_PORT);`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `for (const u of ["/7", "/8", "/day"]) await (await fetch("http://127.0.0.1:" + process.env.PORT + u)).text();\n`);
    // spawnSync would block the servers, which live in this process.
    const { spawn } = await import("node:child_process");
    const go = (...args) => new Promise((ok) => { let out = ""; const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, windowsHide: true, env: { ...process.env, PGPORT: String(db.port), REDIS_PORT: String(port), APP_PORT: "0", NO_COLOR: "1", CTRLWHY_GITHUB: "off" } }); for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { out += d; }); p.on("close", (code) => ok({ code, out })); });
    const r = await go("record", "--with", "node traffic.mjs", "node", "app.js");
    await db.close();
    await new Promise((ok) => cache.close(ok));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /✓ 3 requests in \.ctrlwhy/, r.out);
    assert.equal(secure, 1);
    const said = fs.readdirSync(path.join(dir, ".ctrlwhy", "requests")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", f), "utf8")));
    assert.deepEqual(said.map((x) => x.calls.map((c) => c.to)), [["postgres"], ["postgres"], ["redis"]]);
    assert.deepEqual(said.map((x) => x.response.json ?? x.response.body), [[{ name: "Ann" }], [{ name: "Bob" }], { value: "today", safe: true }]);
    const t = await go("test");
    assert.equal(t.code, 0, t.out);
    assert.match(t.out, /✓ 3 requests: 3 the same/, t.out);
    assert.equal(secure, 1);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("services that speak HTTP/2, and gRPC", () => {
  it("keep every message as it was, in a form people can read", () => {
    const price = Buffer.alloc(9); price[0] = 9; price.writeDoubleLE(49.9, 1);
    const item = Buffer.concat([Buffer.from("\x0a\x02a1\x12\x06gr\u00fcn!\x18\x05\x22\x09", "utf8"), price, Buffer.from("\x2a\x01x\x2a\x01y", "latin1")]);
    assert.deepEqual(R.packMessage(item), { 1: "a1", 2: "gr\u00fcn!", 3: 5, 4: { 1: { $double: 49.9 } }, 5: ["x", "y"] });
    // A name of nine letters in a message of its own starts with a line break and a tab. It is no text.
    assert.deepEqual(R.packMessage(Buffer.from("\x0a\x0b\x0a\x09Alexander")), { 1: { 1: "Alexander" } });
    assert.deepEqual(R.packMessage(Buffer.from([0x0a, 2, 0xff, 0xfe])), { 1: { $base64: "//4=" } });
    // -1 takes ten bytes, and a number may be larger than JavaScript can count.
    assert.deepEqual(R.packMessage(Buffer.from([8, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1])), { 1: { $int: "-1" } });
    assert.deepEqual(R.packMessage(Buffer.from([0x0d, 0xcd, 0xcc, 0xcc, 0x3d])), { 1: { $float: 0.1 } });
    // Fields out of order, or no protobuf at all: nothing may get lost.
    assert.deepEqual(R.packMessage(Buffer.from([16, 1, 8, 1])), { $base64: "EAEIAQ==" });
    for (let i = 0; i < 3000; i++) { const b = randomBytes(i % 40); assert.ok(R.unpackMessage(R.packMessage(b)).equals(b), b.toString("hex")); }
  });

  it("give the words after a status back as they were", () => {
    const line = (answer) => { let out = ""; R.http.act({ host: "x:80", secure: false, find: () => answer && { answer }, send: (b) => { out += b; } }).client(Buffer.from("GET /a HTTP/1.1\r\nhost: x\r\n\r\n")); return out.split("\r\n")[0]; };
    assert.equal(line({ status: 404, headers: {} }), "HTTP/1.1 404 Not Found");
    assert.equal(line({ status: 200, reason: "Fine", headers: {} }), "HTTP/1.1 200 Fine");
    const heard = [], l = R.http.listen({ call: (_, c) => heard.push(c.answer) }, "x:80", false);
    for (const words of ["404 Not Found", "404 Gone fishing"]) { l.client(Buffer.from("GET /a HTTP/1.1\r\nhost: x\r\n\r\n")); l.server(Buffer.from(`HTTP/1.1 ${words}\r\nvary: a\r\nvary: b\r\ncontent-length: 0\r\n\r\n`)); }
    assert.deepEqual(heard, [{ status: 404, headers: { vary: "a, b" }, body: undefined }, { status: 404, reason: "Gone fishing", headers: { vary: "a, b" }, body: undefined }]);
  });

  it("are recorded, answered without them, and a wrong question is noticed", async () => {
    const http2 = await import("node:http2"), dir = tempDir("http2");
    const frame = (b) => { const h = Buffer.alloc(5); h.writeUInt32BE(b.length, 1); return Buffer.concat([h, b]); };
    const text = (n, s) => Buffer.concat([Buffer.from([n * 8 + 2, Buffer.byteLength(s)]), Buffer.from(s)]);
    let asked = 0, spoke;
    const api = http2.createSecureServer({ ...PSK, pskCallback: () => Buffer.from(KEY, "hex") }, (q, s) => {
      let b = "";
      asked++; spoke = q.httpVersion;
      q.on("data", (c) => { b += c; }).on("end", () => { s.writeHead(q.url === "/none" ? 404 : 200, { "content-type": "application/json", "x-trace": ["a", "b"] }); s.end(q.method === "HEAD" ? undefined : JSON.stringify({ did: q.method, got: b && JSON.parse(b), access_token: "abc123" })); });
    });
    const stock = http2.createServer();
    stock.on("stream", (s, h) => {
      const got = [];
      asked++;
      s.on("error", () => {});
      s.on("data", (d) => got.push(d)).on("end", () => {
        const sku = Buffer.concat(got).subarray(7).toString();
        if (sku === "none") { s.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "5", "grpc-message": "no%20such%20chair" }, { endStream: true }); return; }
        s.respond({ ":status": 200, "content-type": "application/grpc", "x-region": "eu" }, { waitForTrailers: true });
        s.on("wantTrailers", () => s.sendTrailers({ "grpc-status": "0", "x-cost": "3" }));
        for (let i = 1; i < (h[":path"].endsWith("List") ? 4 : 2); i++) s.write(frame(text(1, `${sku} ${i}`)));
        if (h[":path"].endsWith("Watch")) return;      // never comes to an end
        s.end();
      });
    });
    for (const s of [api, stock]) await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
    const { port } = api.address(), door = stock.address().port;
    const app = `const http2 = require("node:http2");
const PSK = { ...${JSON.stringify(PSK)}, pskCallback: () => ({ psk: Buffer.from("${KEY}", "hex"), identity: "shop" }), checkServerIdentity: () => undefined };
const api = http2.connect("https://127.0.0.1:" + process.env.API_PORT, PSK), stock = http2.connect("http://127.0.0.1:" + process.env.STOCK_PORT);
const ask = (s, headers, body) => new Promise((ok, no) => {
  const q = s.request(headers), got = [], all = {};
  q.on("response", (h) => Object.assign(all, h)).on("trailers", (h) => Object.assign(all, h)).on("error", no).on("data", (d) => got.push(d)).on("end", () => setImmediate(() => ok({ all, body: Buffer.concat(got) })));
  q.end(body);
});
const grpc = async (method, sku) => {
  const head = Buffer.from([0, 0, 0, 0, sku.length + 2, 10, sku.length]), r = await ask(stock, { ":method": "POST", ":path": "/shop.Stock/" + method, "content-type": "application/grpc", te: "trailers" }, Buffer.concat([head, Buffer.from(sku)]));
  const list = []; for (let b = r.body; b.length; b = b.subarray(5 + b.readUInt32BE(1))) list.push(b.toString("utf8", 7, 5 + b.readUInt32BE(1)));
  return { list, status: r.all["grpc-status"], message: r.all["grpc-message"], region: r.all["x-region"], cost: r.all["x-cost"] };
};
let news = "";
const watch = stock.request({ ":method": "POST", ":path": "/shop.Stock/Watch", "content-type": "application/grpc" });
watch.on("data", (d) => { news += d.toString("utf8", 7); }).end(Buffer.from([0, 0, 0, 0, 5, 10, 3, 97, 108, 108]));
const rest = async (method, path, body) => { const r = await ask(api, { ":method": method, ":path": path, "content-type": "application/json" }, body && JSON.stringify(body)); return [r.all[":status"], r.all["x-trace"], String(r.body).replace(/"access_token":"[^"]*"/, '"token"')]; };
const routes = {
  "/get": () => rest("GET", "/rates?x=1"), "/none": () => rest("GET", "/none"), "/head": () => rest("HEAD", "/rates"),
  "/pay": () => rest("POST", "/pay", { amount: 5 }),
  "/one": () => grpc("Get", "chair"), "/list": () => grpc("List", "table"), "/gone": () => grpc("Get", "none"), "/news": () => news,
  "/both": () => Promise.all([grpc("Get", "a"), rest("GET", "/b"), grpc("Get", "c"), rest("GET", "/d")]),
};
require("node:http").createServer(async (q, r) => { const v = await Promise.resolve(routes[q.url]()).catch((e) => ({ error: e.message })); r.setHeader("content-type", "application/json"); r.end(JSON.stringify(v)); }).listen(process.env.APP_PORT);
`;
    fs.writeFileSync(path.join(dir, "app.js"), app);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `for (const u of ["/get", "/none", "/head", "/pay", "/one", "/list", "/gone", "/both", "/news"]) await (await fetch("http://127.0.0.1:" + process.env.PORT + u)).text();\nawait new Promise((ok) => setTimeout(ok, 1100));\n`);
    const { spawn } = await import("node:child_process");
    const go = (...args) => new Promise((ok) => { let out = ""; const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, windowsHide: true, env: { ...process.env, API_PORT: String(port), STOCK_PORT: String(door), APP_PORT: "0", NO_COLOR: "1", CTRLWHY_GITHUB: "off" } }); for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { out += d; }); p.on("close", (code) => ok({ code, out })); });
    const r = await go("record", "--with", "node traffic.mjs", "node", "app.js");
    const before = asked;
    assert.equal(spoke, "2.0");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /✓ 9 requests in \.ctrlwhy/, r.out);
    assert.doesNotMatch(r.out, /can't be replayed|Not understood/);
    const said = fs.readdirSync(path.join(dir, ".ctrlwhy", "requests")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", f), "utf8")));
    assert.deepEqual(said.map((x) => x.calls.map((c) => c.ask.replace(String(port), "PORT"))), [
      ["GET https://127.0.0.1:PORT/rates?x=1"], ["GET https://127.0.0.1:PORT/none"], ["HEAD https://127.0.0.1:PORT/rates"], ["POST https://127.0.0.1:PORT/pay"],
      ["shop.Stock/Get"], ["shop.Stock/List"], ["shop.Stock/Get"], said[7].calls.map((c) => c.ask.replace(String(port), "PORT")), []]);
    assert.equal(said[7].calls.length, 4);
    assert.deepEqual(said[4].calls[0], { to: "grpc", ask: "shop.Stock/Get", with: { 1: "chair" }, answer: { status: 0, body: { 1: "chair 1" }, headers: { "x-region": "eu" }, trailers: { "x-cost": "3" } } });
    assert.deepEqual(said[6].calls[0].answer, { status: 5, message: "no such chair" });
    assert.deepEqual(said[5].calls[0].answer.body, [{ 1: "table 1" }, { 1: "table 2" }, { 1: "table 3" }]);
    assert.match(said[3].calls[0].answer.body.access_token, /^hidden-/);
    assert.deepEqual(said[3].calls[0].with, { amount: 5 });

    for (const s of [api, stock]) s.close();
    const t = await go("test");
    assert.match(t.out, /✓ 9 requests: 9 the same/, t.out);
    fs.writeFileSync(path.join(dir, "app.js"), app.replace("amount: 5", "amount: 6").replace(`grpc("Get", "chair")`, `grpc("Get", "couch")`));
    const u = await go("test");
    assert.equal(u.code, 1, u.out);
    assert.match(u.out, /9 requests: 7 the same, 2 changed/, u.out);
    assert.match(u.out, /\/pay +5 {2}→ {2}6/);
    assert.match(u.out, /Stock\/Get +"chair" {2}→ {2}"couch"/);
    assert.equal(asked, before, "nobody asked the services again");
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("an app that serves HTTP/2, or only listens on ::1", () => {
  it("is recorded and tested like one with HTTP/1.1", async (t) => {
    const dir = tempDir("serves2");
    const six = await new Promise((ok) => { const s = net.createServer().on("error", () => ok(false)).listen(0, "::1", () => s.close(() => ok(true))); });
    if (!six) t.diagnostic("no IPv6 here, so that part was not tried");
    fs.writeFileSync(path.join(dir, "app.js"), `const http = require("node:http"), http2 = require("node:http2"), { randomUUID } = require("node:crypto"), { AsyncLocalStorage } = require("node:async_hooks");
const price = 5;
const pages = (q, r) => { let b = ""; q.on("data", (d) => { b += d; }).on("end", () => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ url: q.url, over: q.httpVersion, got: b && JSON.parse(b), id: randomUUID(), price, mark: q.headers["x-ctrlwhy-request"] })); }); };
const first = http2.createServer(pages), safe = http2.createServer().on("request", pages);
const grpc = http2.createServer();
grpc.on("stream", (s, h) => {
  const got = [];
  s.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
  s.on("wantTrailers", () => s.sendTrailers({ "grpc-status": h[":path"].endsWith("None") ? "5" : "0" }));
  s.on("data", (d) => got.push(d)).on("end", () => { if (!h[":path"].endsWith("None")) for (let i = 1; i <= 2; i++) s.write(Buffer.concat([Buffer.from([0, 0, 0, 0, 7, 8, price * i, 18, 3]), Buffer.concat(got).subarray(7)])); s.end(); });
});
const old = http.createServer(pages);
first.listen(0, "127.0.0.1", () => safe.listen(0, "127.0.0.1", () => grpc.listen(0, "127.0.0.1", () => old.listen(0, ${six ? `"::1"` : `"127.0.0.1"`}, () => require("node:fs").writeFileSync("ports.json", JSON.stringify([first, safe, grpc, old].map((s) => s.address().port)))))));
`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `import * as http2 from "node:http2"; import * as fs from "node:fs";
let ports; while (!ports) try { ports = JSON.parse(fs.readFileSync("ports.json", "utf8")); } catch { await new Promise((ok) => setTimeout(ok, 20)); }
const ask = (to, headers, body) => new Promise((ok, no) => { const s = http2.connect(to), q = s.request(headers); let b = ""; q.on("data", (d) => { b += d; }).on("error", no).on("end", () => { s.close(); ok(b); }); q.end(body); });
await ask("http://127.0.0.1:" + ports[0], { ":path": "/plain" });
await ask("http://127.0.0.1:" + ports[1], { ":path": "/pay", ":method": "POST", "content-type": "application/json" }, '{"amount":3}');
await ask("http://127.0.0.1:" + ports[2], { ":path": "/shop.Stock/List", ":method": "POST", "content-type": "application/grpc" }, Buffer.from([0, 0, 0, 0, 5, 10, 3, 97, 98, 99]));
await ask("http://127.0.0.1:" + ports[2], { ":path": "/shop.Stock/None", ":method": "POST", "content-type": "application/grpc" }, Buffer.from([0, 0, 0, 0, 0]));
await (await fetch("http://" + ${six ? `"[::1]:"` : `"127.0.0.1:"`} + ports[3] + "/old")).text();
`);
    const r = run(dir, ["record", "--with", "node traffic.mjs", "node", "app.js"]);
    assert.match(r.out, /✓ 5 requests in \.ctrlwhy/, r.out);
    const said = fs.readdirSync(path.join(dir, ".ctrlwhy", "requests")).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", f), "utf8")));
    assert.deepEqual(said.map((x) => [x.request, x.http, x.response.body?.over]), [["GET /plain", 2, "2.0"], ["POST /pay", 2, "2.0"], ["POST /shop.Stock/List", 2, undefined], ["POST /shop.Stock/None", 2, undefined], ["GET /old", undefined, "1.1"]]);
    assert.deepEqual([said[2].body, said[2].response.body, said[2].response.headers["grpc-status"]], [{ 1: "abc" }, [{ 1: 5, 2: "abc" }, { 1: 10, 2: "abc" }], "0"]);
    assert.deepEqual([said[3].response.body, said[3].response.headers["grpc-status"]], [undefined, "5"]);
    const again = run(dir, ["test"]);
    assert.match(again.out, /✓ 5 requests: 5 the same/, again.out);
    fs.writeFileSync(path.join(dir, "app.js"), fs.readFileSync(path.join(dir, "app.js"), "utf8").replace("price = 5", "price = 6"));
    const u = run(dir, ["test"]);
    assert.match(u.out, /5 requests: 1 the same, 4 changed/, u.out);
    assert.match(u.out, /price {3}5 {2}→ {2}6/);
    assert.match(u.out, /\[1\]\.1 {3}10 {2}→ {2}12/);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("work that goes on after the answer", () => {
  it("belongs to the request that started it, and one that brings the app down doesn't take the others with it", async () => {
    const dir = tempDir("later"), { spawn } = await import("node:child_process");
    const db = await database((sql, args) => (/FROM people/.test(sql) ? [{ name: `P${args[0]}` }] : /FROM t/.test(sql) ? [{ n: sql.length }] : []));
    fs.writeFileSync(path.join(dir, "db.js"), R.db);
    const app = `const http = require("node:http"), { query } = require("./db");
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), send = (v) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(v)); };
  try {
    if (url.pathname === "/post") { send({ ok: true }); for (const t of ["a", "b", "c"]) { await new Promise((ok) => setTimeout(ok, 25)); await query("SELECT n FROM t" + t); } return; }
    if (url.pathname === "/slow") { await new Promise((ok) => setTimeout(ok, 200)); return send(await query("SELECT name FROM people WHERE id = $1", ["1"])); }
    /* here */
    send(await query("SELECT name FROM people WHERE id = $1", [url.pathname]));
  } catch { server.close(); req.socket.destroy(); setTimeout(() => process.exit(1), 30); }
}).listen(process.env.APP_PORT);
`;
    fs.writeFileSync(path.join(dir, "app.js"), app);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `const at = "http://127.0.0.1:" + process.env.PORT;\nfor (const u of ["/post", "/slow", "/x", "/y", "/z"]) await (await fetch(at + u)).text();\n`);
    const start = (...args) => new Promise((ok) => {
      const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, windowsHide: true, env: { ...process.env, NO_COLOR: "1", CTRLWHY_GITHUB: "off", PGPORT: String(db.port), APP_PORT: "0" } });
      let out = "";
      p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
      p.on("close", (code) => ok({ code, out }));
    });
    const r = await start("record", "--with", "node traffic.mjs", "node", "app.js");
    await db.close();
    assert.match(r.out, /✓ 5 requests in \.ctrlwhy/, r.out);
    const asks = (f) => JSON.parse(fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", f), "utf8")).calls.map((c) => c.ask);
    assert.deepEqual(asks("001-GET-post.json"), ["SELECT n FROM ta", "SELECT n FROM tb", "SELECT n FROM tc"]);
    assert.equal(asks("002-GET-slow.json").length, 1);
    const same = await start("test");
    assert.match(same.out, /✓ 5 requests: 5 the same/, same.out);
    fs.writeFileSync(path.join(dir, "app.js"), app.replace("/* here */", `if (url.pathname === "/x") await query("SELECT max(n) FROM t");`));
    const down = await start("test", "--no-find");
    assert.match(down.out, /✗ GET \/x\n\s+not recorded\s+postgres: SELECT max\(n\) FROM t/, down.out);
    assert.match(down.out, /5 requests: 4 the same, 1 not recorded/, down.out);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("settings from .env", () => {
  it("are read the way dotenv reads them", () => {
    assert.deepEqual(R.parseEnv(`A=1\nexport B="two # not a comment" # c\nC=three # c\nD='x\${A}'\nE="\${A}/$B"\nF="l1\nl2"\n#G=1\nH=a#b\r\nI=\n  J = spaced \nK="a\\"b"`),
      { A: "1", B: "two # not a comment", C: "three", D: "x${A}", E: "1/$B", F: "l1\nl2", H: "a#b", I: "", J: "spaced", K: 'a"b' });
  });

  it("keep what is harmless, and no secret, whatever it looks like", () => {
    const said = JSON.stringify([{ "db.internal:5432": { is: "postgres" } }, "postgres", "https://notes.local/abc", "hello shop"]);
    for (const [k, v] of Object.entries({ PORT: "3000", LOG_LEVEL: "info", TOKEN_EXPIRES: "15m", PASSWORD_MIN_LENGTH: "8", BCRYPT_HASH_ROUNDS: "10", DB_HOST: "db.internal", DB_USER: "shop", DB_FILE: "data/app.db", BASE_URL: "https://notes.local", COOKIE_DOMAIN: "notes.local", NEXT_PUBLIC_KEY: "pk_abc", EMPTY: "" })) assert.equal(R.standIn(k, v, said), v, k);
    const secrets = { ADMIN_PASSWORD: "12345", DB_PASSWORD: "postgres", PGPASSWORD: "shop", ACCOUNT_KEY: "998877", USER_PIN: "4321", STRIPE: "sk_live_51HfKJSDF83hf", REDIS_URL: "redis://:hunter2@localhost:6379/0", MONGO: "mongodb://ann:hunter2@a.corp:1,b.corp:2/db", DATABASE_URL: "postgres://ann:p%40ss@db.internal:5432/shop?sslmode=require&password=hunter2", SLACK_WEBHOOK: "https://hooks.slack.com/services/T0ABC/B0DEF/abcDEFghiJKLmnoPQRstuVWx", MSSQL: "Server=db;User=sa;Password=hunter2;", COMPANY: "Not announced yet", OWNER: "me@corp.example", AES: "0123456789abcdef0123456789abcdef" };
    for (const [k, v] of Object.entries(secrets)) {
      const s = R.standIn(k, v, said);
      assert.notEqual(s, v, k);
      assert.doesNotMatch(s, /hunter2|p%40ss|51HfK|abcDEF|T0ABC\/B0DEF\/abc|corp/, k);
    }
    assert.equal(R.standIn("DATABASE_URL", secrets.DATABASE_URL, said), "postgres://stand:in@db.internal:5432/shop?sslmode=require");
    // Some keys must have a certain length or form, or the app doesn't start.
    assert.match(R.standIn("AES", secrets.AES, said), /^[0-9a-f]{32}$/);
    assert.equal(R.standIn("KEY", "this is exactly 32 characters ok", said).length, 32);
    assert.equal(R.standIn("KEY", "-----BEGIN RSA PRIVATE KEY-----\nabc", said), undefined);
  });

  it("keep the name of a file that is in git, and say so when it isn't", async () => {
    const dir = tempDir("files"), away = tempDir("elsewhere");
    git(dir, "init", "-q", "-b", "main");
    for (const f of ["certs/ca.pem", "certs/own.key", "api/app.js"]) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), "x"); }
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.key\n");
    fs.writeFileSync(path.join(away, "root.crt"), "x");
    const cwd = path.join(dir, "api"), real = { DB_CA: "../certs/ca.pem", CA_CERT: path.join(dir, "certs", "ca.pem"), TLS_KEY: "../certs/own.key", ROOT_CERT: path.join(away, "root.crt"), UPLOADS: "/home/ann/shop/uploads", OUT: "./out/pages", BASE: "/", DB_PASSWORD: "./hunter2" };
    const { kept, files } = await R.standIns(cwd, dir, real, "");
    assert.deepEqual(Object.fromEntries(kept), { DB_CA: "../certs/ca.pem", CA_CERT: "./../certs/ca.pem", TLS_KEY: "stand-in/file.key", ROOT_CERT: "stand-in/file.crt", UPLOADS: "/tmp/stand-in-for-UPLOADS", OUT: "./out/pages", BASE: "/", DB_PASSWORD: kept.get("DB_PASSWORD") });
    assert.doesNotMatch(kept.get("DB_PASSWORD"), /hunter2/);
    assert.deepEqual([...files], [["TLS_KEY", real.TLS_KEY], ["ROOT_CERT", real.ROOT_CERT]]);
    assert.deepEqual(R.filesAmong(["DB_CA", "TLS_KEY", "GONE"], { env: Object.fromEntries(kept) }), ["TLS_KEY"]);
    // In a whole run: the certificate of the project is no question, the one from elsewhere is.
    fs.writeFileSync(path.join(cwd, "app.js"), `const fs = require("node:fs"), ca = fs.readFileSync(process.env.DB_CA, "utf8"), root = process.env.ROOT_CERT && fs.readFileSync(process.env.ROOT_CERT, "utf8"); require("node:http").createServer((q, r) => r.end(ca + (root || ""))).listen(process.env.APP_PORT);`);
    fs.writeFileSync(path.join(cwd, "traffic.mjs"), `await (await fetch("http://127.0.0.1:" + process.env.PORT)).text();\n`);
    const go = (args, env) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", windowsHide: true, env: { ...process.env, APP_PORT: "0", NO_COLOR: "1", CTRLWHY_GITHUB: "off", ...env } }); return { code: r.status, out: r.stdout + r.stderr }; };
    const record = ["record", "--with", "node traffic.mjs", "node", "app.js"];
    const mine = go(record, { DB_CA: real.DB_CA });
    assert.match(mine.out, /They also replay without what your shell has set/, mine.out);
    assert.match(go(["test"], {}).out, /✓ 1 request: the same|✓ 1 request: 1 the same/);
    const theirs = go(record, { DB_CA: real.DB_CA, ROOT_CERT: real.ROOT_CERT });
    assert.match(theirs.out, /They need the file that ROOT_CERT names, and git doesn't have it: .*root\.crt In CI, write that file before the test/, theirs.out);
    assert.doesNotMatch(theirs.out, /need the real value of/);
    const t = go(["test"], {});
    assert.equal(t.code, 2, t.out);
    assert.match(t.out, /ROOT_CERT is not set here[\s\S]*set ROOT_CERT to where it is/);
    assert.equal(go(["test"], { ROOT_CERT: real.ROOT_CERT }).code, 0);
    for (const d of [dir, away]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
  });

  it("can also come from the shell", async () => {
    const dir = tempDir("shell");
    fs.mkdirSync(path.join(dir, "lib"));
    fs.writeFileSync(path.join(dir, "lib", "config.js"), `module.exports = Object.fromEntries(["API_KEY", "SHOP_NAME", "GREETING", "GITHUB_CLIENT_ID", "USERS_LIMIT"].map((k) => { if (!process.env[k]) { console.error("Missing " + k); process.exit(1); } return [k, process.env[k]]; }));`);
    fs.writeFileSync(path.join(dir, "app.js"), `const c = require("./lib/config"); require("node:http").createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify(q.url === "/key" ? { key: process.env.LENGTH ? c.API_KEY.length : c.API_KEY.startsWith("sk_") } : { shop: c.SHOP_NAME })); }).listen(process.env.APP_PORT);`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `for (const u of ["/", "/key"]) await (await fetch("http://127.0.0.1:" + process.env.PORT + u)).text();\n`);
    const go = (args, env = {}) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", windowsHide: true, env: { ...process.env, APP_PORT: "0", NO_COLOR: "1", CTRLWHY_GITHUB: "off", ...env } }); return { code: r.status, out: r.stdout + r.stderr }; };
    const r = go(["record", "--with", "node traffic.mjs", "node", "app.js"], { API_KEY: "sk_live_51HfKJSDF83hfAbCdEf0", SHOP_NAME: "Corner Notes", GREETING: "private words", NOT_THEIRS: "nobody's business", GITHUB_CLIENT_ID: "Iv1.8a61f9b3a7aba766", USERS_LIMIT: "25" });
    assert.match(r.out, /They also replay without what your shell has set, as in CI/, r.out);
    const text = fs.readFileSync(path.join(dir, ".ctrlwhy", "app.json"), "utf8"), { env } = JSON.parse(text);
    assert.equal(env.SHOP_NAME, "Corner Notes");
    assert.match(env.API_KEY, /^sk_test_/);
    assert.equal(env.USERS_LIMIT, "25");
    assert.ok(env.GITHUB_CLIENT_ID);
    assert.doesNotMatch(text, /51HfK|8a61f9b3|private words|NOT_THEIRS|nobody's|"PATH"|"HOME"/i);
    const t = go(["test"]);
    assert.equal(t.code, 0, t.out);
    assert.match(t.out, /✓ 2 requests: 2 the same/, t.out);
    // An answer that is made from the secret itself needs the real one, and that is said.
    const l = go(["record", "--with", "node traffic.mjs", "node", "app.js"], { API_KEY: "sk_live_51HfKJSDF83hfAbCdEf0", SHOP_NAME: "Corner Notes", GREETING: "private words", LENGTH: "1", GITHUB_CLIENT_ID: "Iv1.8a61f9b3a7aba766", USERS_LIMIT: "25" });
    assert.match(l.out, /Without what your shell has set they need the real value of API_KEY\./, l.out);
    assert.match(l.out, /API_KEY: GET \/key/, l.out);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it("make a recording work without the file, and say which secret is needed as it is", { skip: parseInt(process.versions.node, 10) < 20 && "node --env-file came with Node 20" }, async () => {
    const dir = tempDir("settings"), { spawn } = await import("node:child_process");
    fs.writeFileSync(path.join(dir, "app.js"), `const http = require("node:http"), { createHmac } = require("node:crypto"), fs = require("node:fs");
if (process.argv[2]) for (const l of (process.argv[2] === "must" || fs.existsSync(".env") ? fs.readFileSync(".env", "utf8") : "").split("\\n")) { const [k, v] = l.split("="); if (k && !(k in process.env)) process.env[k] = v; }
for (const k of ["SECRET", "SITE"]) if (!process.env[k]) { console.error("Missing " + k); process.exit(1); }
http.createServer((req, res) => {
  const t = createHmac("sha256", process.env.SECRET).update("ann").digest("hex");
  res.setHeader("content-type", "application/json");
  if (req.url === "/me" && req.headers.authorization !== t) { res.statusCode = 401; return res.end("{}"); }
  res.end(JSON.stringify(req.url === "/login" ? { token: t } : { site: process.env.SITE, name: "Ann" }));
}).listen(process.env.APP_PORT);
`);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), `const at = "http://127.0.0.1:" + process.env.PORT, h = {};
await (await fetch(at)).text(); h.authorization = process.env.OLD || (await (await fetch(at + "/login")).json()).token;
await (await fetch(at + "/me", { headers: h })).text();
`);
    const file = path.join(dir, ".env"), secret = "correct-horse-battery";
    const start = (args, env = {}) => new Promise((ok) => {
      const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, windowsHide: true, env: { ...process.env, NO_COLOR: "1", CTRLWHY_GITHUB: "off", APP_PORT: "0", ...env } });
      let out = "";
      p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
      p.on("close", (code) => ok({ code, out }));
    });
    // It reads the file itself, or Node does.
    for (const how of [["node", "--env-file=.env", "app.js"], ["node", "--env-file", ".env", "app.js"]]) {
      fs.writeFileSync(file, `SECRET=${secret}\nSITE=Corner Notes\nUNUSED=x y\n`);
      const r = await start(["record", "--with", "node traffic.mjs", ...how]);
      assert.match(r.out, /They also replay without your \.env/, r.out);
      const app = fs.readFileSync(path.join(dir, ".ctrlwhy", "app.json"), "utf8");
      assert.equal(JSON.parse(app).env.SITE, "Corner Notes");
      assert.doesNotMatch(app, new RegExp(secret));
      fs.rmSync(file);
      const t = await start(["test"]);
      assert.equal(t.code, 0, t.out);
      assert.match(t.out, /3 requests: 3 the same/);
    }
    // A token from before the recording was signed with the real one.
    const { createHmac } = await import("node:crypto");
    fs.writeFileSync(file, `SECRET=${secret}\nSITE=Corner Notes\n`);
    const r = await start(["record", "--with", "node traffic.mjs", "node", "app.js", "own"], { OLD: createHmac("sha256", secret).update("ann").digest("hex") });
    assert.match(r.out, /need the real value of SECRET\. In CI, add it as a secret: env: \{ SECRET: "\$\{\{ secrets\.SECRET \}\}" \}\n\s+SECRET: GET \/me\n/, r.out);
    assert.equal((await start(["test"])).code, 0);
    fs.writeFileSync(file, "");
    const t = await start(["test"]);
    assert.equal(t.code, 2, t.out);
    assert.match(t.out, /SECRET is not set here/);
    assert.equal((await start(["test"], { SECRET: secret })).code, 0);
    fs.writeFileSync(file, `SECRET=${secret}\nSITE=Corner Notes\n`);
    const must = await start(["record", "--with", "node traffic.mjs", "node", "app.js", "must"]);
    assert.match(must.out, /The app doesn't work without the file \.env itself/, must.out);
    fs.rmSync(file);
    const none = await start(["test"]);
    assert.equal(none.code, 2, none.out);
    assert.match(none.out, /There is no \.env here/);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
});

describe("recording an app, then testing it without its database", () => {
  let dir, db, asked;
  const free = () => new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
  // spawnSync would block the stand-in database, which lives in this process.
  const start = async (args, env) => {
    const { spawn } = await import("node:child_process");
    return new Promise((ok) => {
      const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, windowsHide: true, env: { ...process.env, NO_COLOR: "1", CTRLWHY_GITHUB: "off", ...env } });
      let out = "";
      p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
      p.on("close", (code) => ok({ code, out }));
    });
  };
  const traffic = (...lines) => fs.writeFileSync(path.join(dir, "traffic.mjs"), `const at = "http://127.0.0.1:" + process.env.PORT;\n${lines.join("\n")}\n`);

  before(async () => {
    dir = tempDir("app");
    asked = 0;
    db = await database((sql, args) => { asked++; return /FROM notes/.test(sql) ? [{ id: 1, text: "milk", at: "2026-01-02" }, { id: 2, text: "bread", at: "2026-01-03" }] : /FROM people/.test(sql) ? [{ name: args[0] === "7" ? "Ann" : "Bob" }] : []; });
    fs.writeFileSync(path.join(dir, "db.js"), R.db);
    fs.writeFileSync(path.join(dir, "traffic.mjs"), "");
    fs.writeFileSync(path.join(dir, ".gitignore"), "traffic.mjs\n");
    fs.writeFileSync(path.join(dir, "app.js"), `const http = require("node:http"), { query } = require("./db"), { randomBytes } = require("node:crypto");
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), send = (v, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
  if (url.pathname === "/notes") return send({ notes: await query("SELECT id, text, at FROM notes ORDER BY id"), code: randomBytes(4).toString("base64url").slice(0, 5), now: new Date().toISOString() });
  if (url.pathname === "/people") return send((await query("SELECT name FROM people WHERE id = $1", [url.searchParams.get("id")]))[0]);
  if (url.pathname === "/cache") return require("node:net").connect(1, "127.0.0.1").on("error", (e) => send({ cache: "off", why: e.code }));
  if (url.pathname === "/login") { if (process.env.SLOW) await new Promise((ok) => setTimeout(ok, 1500)); global.token = Date.now(); return send({ ok: true }); }
  if (url.pathname === "/me") return send({ old: Date.now() >= global.token, first: !process.env.ONCE || !require("node:fs").existsSync(process.env.ONCE) || require("node:fs").unlinkSync(process.env.ONCE) });
  if (url.pathname === "/add") { await query("INSERT INTO notes (text) VALUES ($1)", [url.searchParams.get("text")]); return send({ ok: true }, 201); }
  send({ error: "not found" }, 404);
}).listen(process.env.APP_PORT);
`);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "core.autocrlf", "false");
  });
  after(() => db.close());

  it("writes one readable file per request, and learns the code that is new every time", async () => {
    traffic(`for (const u of ["/notes", "/people?id=7", "/people?id=8", "/cache", "/add?text=eggs", "/nowhere"]) await (await fetch(at + u)).text();`);
    const r = await start(["record", "--with", "node traffic.mjs", "node", "app.js"], { PGPORT: String(db.port), APP_PORT: String(await free()) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /✓ 6 requests in \.ctrlwhy/);
    assert.match(r.out, /Nobody answered at 127\.0\.0\.1:1/);
    const files = fs.readdirSync(path.join(dir, ".ctrlwhy", "requests"));
    assert.equal(files.length, 6);
    const notes = JSON.parse(fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", files[0]), "utf8"));
    assert.equal(notes.request, "GET /notes");
    assert.deepEqual(notes.calls.map((c) => [c.to, c.ask]), [["postgres", "SELECT id, text, at FROM notes ORDER BY id"]]);
    assert.equal(notes.made.length, 1);
    git(dir, "add", "-A"); git(dir, "commit", "-qm", "Notes, with recordings");
  });

  it("passes with no database at all", async () => {
    await db.close();
    const before = asked;
    for (let i = 0; i < 3; i++) {
      const r = await start(["test"], { PGPORT: String(db.port), APP_PORT: String(await free()) });
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /✓ 6 requests: 6 the same/);
    }
    assert.equal(asked, before);
  });

  it("sees a changed question, a write that is gone and a question nobody recorded", async () => {
    const file = path.join(dir, "app.js"), text = fs.readFileSync(file, "utf8");
    const as = async (a, b, ...args) => {
      assert.ok(text.includes(a));
      fs.writeFileSync(file, text.replace(a, b));
      try { return await start(["test", "--no-find", ...args], { PGPORT: String(db.port), APP_PORT: String(await free()) }); } finally { fs.writeFileSync(file, text); }
    };
    const order = await as("ORDER BY id", "ORDER BY id DESC");
    assert.equal(order.code, 0, order.out);
    assert.match(order.out, /GET \/notes asks differently[\s\S]*1 asking differently/);
    assert.equal((await as("ORDER BY id", "ORDER BY id DESC", "--strict")).code, 1);
    const gone = await as(`await query("INSERT INTO notes (text) VALUES ($1)", [url.searchParams.get("text")]);`, "");
    assert.equal(gone.code, 1, gone.out);
    assert.match(gone.out, /no longer does\s+postgres: INSERT INTO notes/);
    const fresh = await as(`"/people") return send(`, `"/people") return await query("SELECT now()"), send(`);
    assert.equal(fresh.code, 1, fresh.out);
    assert.match(fresh.out, /✗ GET \/people\?id=7\n\s+not recorded\s+postgres: SELECT now\(\)\n\s+The app stopped while it was answering/);
    assert.match(fresh.out, /4 the same, 2 not recorded/);
    const other = await as(`[url.searchParams.get("id")]`, `[8]`);
    assert.equal(other.code, 1, other.out);
    // The recorded row is Ann's either way, so the answer is the same. It still asked for somebody else.
    assert.match(other.out, /✗ GET \/people\?id=7\n\s+asks\s+postgres: SELECT name FROM people WHERE id = \$1\s+"7"  →  "8"/);
  });

  it("adds to a recording without touching what is there", async () => {
    const kept = fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", "001-GET-notes.json"), "utf8");
    traffic(`await (await fetch(at + "/nothing-here")).text();`);
    const r = await start(["record", "--add", "--with", "node traffic.mjs", "node", "app.js"], { PGPORT: String(db.port), APP_PORT: String(await free()) });
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readFileSync(path.join(dir, ".ctrlwhy", "requests", "001-GET-notes.json"), "utf8"), kept);
    assert.ok(fs.existsSync(path.join(dir, ".ctrlwhy", "requests", "007-GET-nothing-here.json")));
    const t = await start(["test"], { PGPORT: String(db.port), APP_PORT: String(await free()) });
    assert.equal(t.code, 0, t.out);
    assert.match(t.out, /7 requests: 7 the same/);
  });

  it("never lets the clock go back, and doesn't count what is as recorded when asked again", async () => {
    const env = async (more) => ({ PGPORT: String(db.port), APP_PORT: String(await free()), ...more });
    traffic(`for (const u of ["/login", "/me"]) await (await fetch(at + u)).text();`);
    const r = await start(["record", "--add", "--with", "node traffic.mjs", "node", "app.js"], await env());
    assert.equal(r.code, 0, r.out);
    const slow = await start(["test"], await env({ SLOW: "1" }));
    assert.equal(slow.code, 0, slow.out);
    assert.match(slow.out, /9 requests: 9 the same/);
    const once = path.join(dir, "..", "once-" + path.basename(dir));
    fs.writeFileSync(once, "");
    const t = await start(["test"], await env({ ONCE: once }));
    assert.equal(t.code, 0, t.out);
    assert.match(t.out, /! GET \/me answered as recorded when it was asked again, so this is not counted: first/);
    fs.writeFileSync(once, "");
    const x = await start(["test", "--format", "junit"], await env({ ONCE: once }));
    assert.equal(x.code, 0, x.out);
    assert.match(x.out, /name="GET \/me \(#\d+\)"><system-out>It answered as recorded when it was asked again, so this is not counted: first/);
    assert.match(t.out, /9 requests: 9 the same/);
  });

  it("says when it isn't the code", async () => {
    // The same code gives another answer because of something git doesn't know about.
    fs.writeFileSync(path.join(dir, "app.js"), fs.readFileSync(path.join(dir, "app.js"), "utf8").replace(`{ error: "not found" }`, `{ error: process.env.NOT_FOUND || "not found" }`));
    git(dir, "commit", "-qam", "A text that can be set");
    const r = await start(["test"], { PGPORT: String(db.port), APP_PORT: String(await free()), NOT_FOUND: "nothing here" });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /changed in [0-9a-f]{7} A text that can be set|isn't the code/);
  });
});
