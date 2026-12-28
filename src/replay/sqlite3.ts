// The sqlite3 package: the same file as better-sqlite3 reads, but asked with callbacks. Sequelize, TypeORM and Knex use it
// too. Its JavaScript half does little more than make a statement and call run, get, all or each on it, so listening to
// (or standing in for) the two classes of its native half is enough.
import { AsyncResource } from "node:async_hooks";
import type { Json, Obj } from "./format";
import type { Names } from "./names";
import { args, failed, pack, unpack } from "./sqlite";

type Cb = (this: unknown, e: Error | null, ...x: unknown[]) => void;
type Any = Record<string | symbol, unknown>;
type Method = (this: Any, ...a: unknown[]) => unknown;
type Class = { new (...a: unknown[]): Any; prototype: Any };

const BOUND = Symbol("bound"), ASKED = Symbol("asked");
/** Its answers come from another thread and have lost the request they belong to. This gives it back. */
const keep = (f: Cb): Cb => AsyncResource.bind(f as (...a: unknown[]) => void) as Cb;
const later = (f: () => void): void => { setImmediate(AsyncResource.bind(f)); };
const takeCb = (a: unknown[]): Cb | undefined => { while (a.length && a[a.length - 1] === undefined) a.pop(); return typeof a[a.length - 1] === "function" ? a.pop() as Cb : undefined; };
const shout = (me: Any, e: Error): void => { (me.emit as Method | undefined)?.call(me, "error", e); };

export function listenToSqlite3(addon: Any, o: Names): void {
  const Statement = addon.Statement as Class, Database = addon.Database as Class;
  const st = Statement.prototype, db = Database.prototype;
  const real = (x: Any, k: string): Method => x[k] as Method;
  const tell = (me: Any, given: unknown[], answer: Json, who: unknown): void => o.heard!({ to: "sqlite", ask: String(me.sql), ...args(given), answer }, who);

  const bind = real(st, "bind");
  st.bind = function (this: Any, ...a: unknown[]) { this[BOUND] = a.filter((x) => typeof x !== "function"); return bind.apply(this, a); };
  for (const verb of ["run", "get", "all"]) {
    const f = real(st, verb);
    st[verb] = function (this: Any, ...a: unknown[]) {
      const cb = takeCb(a), given = a.length ? a : (this[BOUND] as unknown[] | undefined) ?? [];
      const who = o.who?.();
      this[ASKED] = given;
      return f.call(this, ...a, keep(function (this: unknown, e, ...x) {
        const me = this as Any;
        tell(me, given, e ? failed(e) : { [verb]: pack(verb === "run" ? { lastID: me.lastID, changes: me.changes } : x[0]) }, who);
        if (cb) cb.call(this, e, ...x); else if (e) shout(me, e);
      }));
    };
  }
  const each = real(st, "each");
  st.each = function (this: Any, ...a: unknown[]) {
    let done = takeCb(a), row = takeCb(a);
    if (!row) { row = done; done = undefined; }
    const given = a.length ? a : (this[BOUND] as unknown[] | undefined) ?? [], rows: Json[] = [], who = o.who?.();
    this[ASKED] = given;
    return each.call(this, ...a, keep(function (this: unknown, e, r) { if (!e) rows.push(pack(r)); row?.call(this, e, r); }), keep(function (this: unknown, e, n) {
      tell(this as Any, given, e ? failed(e) : { all: rows }, who);
      done?.call(this, e, n);
    }));
  };
  // A statement that SQLite can't read says so here, and its run, get or all is never answered.
  const Mine = function (d: Any, sql: string, cb?: Cb): Any {
    const who = o.who?.();
    const me: Any = new Statement(d, sql, keep(function (this: unknown, e) {
      if (e) tell(me, (me[ASKED] as unknown[] | undefined) ?? [], failed(e), who);
      if (cb) cb.call(this, e); else if (e) shout(me, e);
    }));
    return me;
  } as unknown as Class;
  Mine.prototype = st;
  addon.Statement = Mine;
  const exec = real(db, "exec");
  db.exec = function (this: Any, sql: unknown, cb?: unknown) {
    const who = o.who?.();
    return exec.call(this, sql, keep(function (this: unknown, e) {
      o.heard!({ to: "sqlite", ask: String(sql), answer: e ? failed(e) : { run: null } }, who);
      if (typeof cb === "function") (cb as Cb).call(this, e); else if (e) shout(this as Any, e);
    }));
  };
}

const NUMBERS: Obj = { OPEN_READONLY: 1, OPEN_READWRITE: 2, OPEN_CREATE: 4, OPEN_FULLMUTEX: 65536, OPEN_URI: 64, OPEN_SHAREDCACHE: 131072, OPEN_PRIVATECACHE: 262144, VERSION: "3.44.2", SOURCE_ID: "", VERSION_NUMBER: 3044002, OK: 0, ERROR: 1, BUSY: 5, CONSTRAINT: 19 };

/** Its native half, without a file. `real` has the numbers that apps read from it, when it could be loaded. */
export function pretendSqlite3(real: Any, find: NonNullable<Names["find"]>): Any {
  const soon = (me: unknown, cb: Cb | undefined, e: Error | null, ...x: unknown[]): void => {
    if (cb || e) later(() => { if (cb) cb.call(me, e, ...x); else shout(me as Any, e!); });
  };
  const answer = (sql: string, given: unknown[]): { e: Error } | { got: Obj } => {
    const got = find(sql, args(given).with)?.answer as Obj | undefined;
    if (!got) return { e: Object.assign(new Error(`SQLITE_ERROR: Not in the Ctrl+Why recording: ${sql.replace(/\s+/g, " ").slice(0, 120)}`), { errno: 1, code: "SQLITE_ERROR" }) };
    const { message, ...more } = (got.error ?? {}) as Obj;
    return got.error ? { e: Object.assign(new Error(String(message)), more) } : { got };
  };
  const rowsOf = (got: Obj): unknown[] => ("all" in got ? unpack(got.all) as unknown[] : "get" in got ? [unpack(got.get)].filter((x) => x !== undefined) : []);

  const Statement = function (this: Any, _db: Any, sql: string) { this.sql = sql; } as unknown as Class;
  const st = Statement.prototype;
  const verb = (what: (me: Any, got: Obj) => unknown[]): Method => function (this: Any, ...a) {
    const cb = takeCb(a), r = answer(String(this.sql), a.length ? a : (this[BOUND] as unknown[] | undefined) ?? []);
    if ("e" in r) soon(this, cb, r.e); else soon(this, cb, null, ...what(this, r.got));
    return this;
  };
  st.run = verb((me, got) => { const v = (got.run ?? { lastID: 0, changes: 0 }) as Obj; me.lastID = v.lastID; me.changes = v.changes; return []; });
  st.get = verb((_me, got) => [rowsOf(got)[0]]);
  st.all = verb((_me, got) => [rowsOf(got)]);
  st.each = function (this: Any, ...a: unknown[]) {
    let done = takeCb(a), row = takeCb(a);
    if (!row) { row = done; done = undefined; }
    const r = answer(String(this.sql), a.length ? a : (this[BOUND] as unknown[] | undefined) ?? []);
    if ("e" in r) { soon(this, done ?? row, r.e); return this; }
    const rows = rowsOf(r.got);
    for (const x of rows) soon(this, row, null, x);
    soon(this, done, null, rows.length);
    return this;
  };
  st.bind = function (this: Any, ...a: unknown[]) { const cb = takeCb(a); this[BOUND] = a; soon(this, cb, null); return this; };
  st.reset = function (this: Any, cb?: unknown) { soon(this, cb as Cb | undefined, null); return this; };
  st.finalize = function (this: Any, cb?: unknown) { soon(this, cb as Cb | undefined, null); return this._db; };

  const Database = function (this: Any, filename: string, ...a: unknown[]) {
    const cb = takeCb(a);
    Object.assign(this, { filename, mode: a[0] ?? 6, open: false });
    later(() => { this.open = true; cb?.call(this, null); (this.emit as Method | undefined)?.call(this, "open"); });
  } as unknown as Class;
  const db = Database.prototype;
  db.exec = function (this: Any, sql: unknown, cb?: unknown) { const r = answer(String(sql), []); soon(this, cb as Cb | undefined, "e" in r ? r.e : null); return this; };
  db.close = function (this: Any, cb?: unknown) { later(() => { this.open = false; (cb as Cb | undefined)?.call(this, null); (this.emit as Method | undefined)?.call(this, "close"); }); return this; };
  for (const k of ["wait", "loadExtension"]) db[k] = function (this: Any, ...a: unknown[]) { soon(this, takeCb(a), null); return this; };
  for (const k of ["serialize", "parallelize"]) db[k] = function (this: Any, f?: unknown) { if (typeof f === "function") (f as Method).call(this); return this; };
  for (const k of ["configure", "interrupt"]) db[k] = function (this: Any) { return this; };
  return { ...NUMBERS, ...real, Database, Statement, Backup: real.Backup ?? function () { /* nothing to copy */ } };
}
