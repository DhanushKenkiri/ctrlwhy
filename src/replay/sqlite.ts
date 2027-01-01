// SQLite is a file, not a server, so there is no connection to read along on. The app calls it directly, through
// better-sqlite3 or through Node's own node:sqlite. Both hand out statements with run, get, all and iterate.
// The sqlite3 package, which answers with callbacks, is in sqlite3.ts.
import fs from "node:fs";
import type { Call, Json, Obj } from "./format";
import type { Names } from "./names";
import { isLibsql, listenToLibsql, pretendLibsql } from "./libsql";
import { listenToSqlite3, pretendSqlite3 } from "./sqlite3";

type Fn = (...a: unknown[]) => unknown;
type Any = Record<string | symbol, unknown>;
type ErrorClass = new (message: string, code?: string) => Error;

export const pack = (v: unknown): Json => {
  if (v === undefined) return { $nothing: true };
  if (typeof v === "bigint") return { $bigint: String(v) };
  if (v instanceof Date) return v.getTime();
  if (v instanceof Uint8Array) return { $base64: Buffer.from(v).toString("base64") };
  if (v instanceof ArrayBuffer) return { $base64: Buffer.from(v).toString("base64"), is: "ArrayBuffer" };
  if (Array.isArray(v)) return v.map(pack);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pack(x)]));
  return v as Json;
};
export const unpack = (v: Json): unknown => {
  if (Array.isArray(v)) return v.map(unpack);
  if (!v || typeof v !== "object") return v;
  if ("$nothing" in v) return undefined;
  if (typeof v.$bigint === "string") return BigInt(v.$bigint);
  if (typeof v.$base64 === "string") { const b = Buffer.from(v.$base64, "base64"); return v.is === "ArrayBuffer" ? new Uint8Array(b).buffer : b; }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]));
};

const VERBS = ["run", "get", "all"];
/** What a statement's columns() is asked as. No SQLite statement starts with this word, and it reads as what it is. */
export const describing = (sql: string): string => `DESCRIBE ${sql.trim()}`;
export const args = (a: unknown[]): { with?: Json } => (a.length ? { with: a.map(pack) } : {});

/** The statement as it is, with an ear on what it gives back. */
function listenTo(st: Any, sql: string, heard: (c: Call) => void): object {
  const bound: unknown[] = [];
  const me: object = new Proxy(st, {
    get(t, k) {
      const f = t[k];
      if (typeof f !== "function") return f;
      if (VERBS.includes(k as string)) return (...a: unknown[]) => {
        try { const v = (f as Fn).apply(t, a); heard({ to: "sqlite", ask: sql, ...args([...bound, ...a]), answer: { [k as string]: pack(v) } }); return v; }
        catch (e) { heard({ to: "sqlite", ask: sql, ...args([...bound, ...a]), answer: failed(e as Error) }); throw e; }
      };
      if (k === "columns") return () => {
        try { const v = (f as Fn).call(t); heard({ to: "sqlite", ask: describing(sql), answer: { columns: pack(v) } }); return v; }
        catch (e) { heard({ to: "sqlite", ask: describing(sql), answer: failed(e as Error) }); throw e; }
      };
      if (k === "iterate") return function* (...a: unknown[]) {
        const rows: Json[] = [];
        try { for (const r of (f as Fn).apply(t, a) as Iterable<unknown>) { rows.push(pack(r)); yield r; } } finally { heard({ to: "sqlite", ask: sql, ...args([...bound, ...a]), answer: { all: rows } }); }
      };
      return (...a: unknown[]) => { if (k === "bind") bound.push(...a); const v = (f as Fn).apply(t, a); return v === t ? me : v; };
    },
  });
  return me;
}

export const failed = (e: Error & { code?: string; errcode?: number; errno?: number; rawCode?: number; libsqlError?: boolean }): Json => ({ error: { message: e.message, ...(e instanceof TypeError || e instanceof RangeError ? { kind: e.name } : {}), ...(e.code ? { code: e.code } : {}), ...(e.errcode ? { errcode: e.errcode } : {}), ...(e.errno ? { errno: e.errno } : {}), ...(e.libsqlError ? { rawCode: e.rawCode ?? null, libsqlError: true } : {}) } });

/** The same error again. "Too few parameter values" comes from the driver, not from SQLite: it has no code, and better-sqlite3's
 *  own class refuses to be made without one. */
export function again({ kind, ...e }: Obj, Own: ErrorClass): Error {
  const m = String(e.message);
  return Object.assign(kind === "TypeError" ? new TypeError(m) : kind === "RangeError" ? new RangeError(m) : typeof e.code === "string" ? new Own(m, e.code) : new Error(m), e);
}

const SETS = /^pragma\s+(?:\w+\.)?(?:application_id|auto_vacuum|automatic_index|cache_size|case_sensitive_like|cell_size_check|checkpoint_fullfsync|count_changes|defer_foreign_keys|encoding|foreign_keys|fullfsync|full_column_names|ignore_check_constraints|incremental_vacuum|legacy_alter_table|page_size|query_only|read_uncommitted|recursive_triggers|reverse_unordered_selects|short_column_names|synchronous|temp_store|trusted_schema|user_version|writable_schema)\s*[=(]/i;
/** Does it give rows back? Only some settings answer when they are set: "PRAGMA journal_mode = WAL" does, "foreign_keys = ON" doesn't. */
export function givesRows(text: string): boolean {
  const sql = text.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "");
  return /\breturning\b/i.test(sql) || /^(?:select|values|explain)\b/i.test(sql) || (/^pragma\b/i.test(sql) && !SETS.test(sql))
    || (/^with\b/i.test(sql) && !/\b(?:(?:insert|replace)\s+(?:or\s+\w+\s+)?into|update\s+\S+\s+set|delete\s+from)\b/i.test(sql));
}

/** A statement that knows only what was recorded. */
export function answerFor(sql: string, find: NonNullable<Names["find"]>, o: { error: () => ErrorClass; after?: () => void; database?: unknown }): object {
  const bound: unknown[] = [];
  const ask = (verb: string, a: unknown[]): unknown => {
    const what = verb === "columns" ? describing(sql) : sql;
    const got = find(what, verb === "columns" ? undefined : args([...bound, ...a]).with)?.answer as Obj | undefined;
    if (!got) throw new (o.error())(`Not in the Ctrl+Why recording: ${what.replace(/\s+/g, " ").slice(0, 120)}`, "SQLITE_ERROR");
    o.after?.();
    if (got.error) throw again(got.error as Obj, o.error());
    if (verb in got) return unpack(got[verb]);
    // The same question, asked with another verb this time.
    if (verb === "all") return "get" in got ? [unpack(got.get)].filter((x) => x !== undefined) : [];
    if (verb === "get") return "all" in got ? (unpack(got.all) as unknown[])[0] : undefined;
    return { changes: 0, lastInsertRowid: 0 };
  };
  const reads = givesRows(sql);
  const me: Any = { source: sql, sourceSQL: sql, expandedSQL: sql, reader: reads, readonly: reads && !/\breturning\b/i.test(sql), busy: false, database: o.database, columns: () => ask("columns", []) };
  for (const v of VERBS) me[v] = (...a: unknown[]) => ask(v, a);
  me.iterate = (...a: unknown[]) => (ask("all", a) as unknown[])[Symbol.iterator]();
  for (const k of ["pluck", "expand", "raw", "safeIntegers", "bind", "setReadBigInts", "setAllowBareNamedParameters", "setAllowUnknownNamedParameters", "setReturnArrays"]) me[k] = (...a: unknown[]) => { if (k === "bind") bound.push(...a); return me; };
  return me;
}

/** What `exec` of several statements leaves behind for db.inTransaction. */
export const opens = (sql: string, was: boolean): boolean => (/^\s*begin\b/i.test(sql) ? true : /^\s*(?:commit|end|rollback)\b(?!\s+to)/i.test(sql) ? false : was);

/** Other databases that an app reaches through native code. What is asked there goes unheard, and that has to be said. */
const ELSEWHERE: Array<[RegExp, string]> = [
  [/\/@?duckdb[\w/.-]*\.node$/i, "DuckDB"], [/\/(?:classic-level|leveldown|rocksdb)\/[\w/.@+-]*\.node$/i, "LevelDB and RocksDB"], [/\/@?lmdb[\w/.@+-]*\.node$/i, "LMDB"],
  [/\/(?:node-rdkafka|kafka-javascript)\/[\w/.-]*\.node$/i, "Kafka"], [/\/@?couchbase[\w/.-]*\.node$/i, "Couchbase"], [/\/msnodesqlv8\/[\w/.-]*\.node$/i, "SQL Server"],
  [/\/oracledb\/[\w/.-]*\.node$/i, "Oracle"], [/\/realm\/[\w/.-]*\.node$/i, "Realm"], [/\/(?:odbc|ibm_db)\/[\w/.-]*\.node$/i, "ODBC"],
];

export function watchSqlite(o: Names): void {
  const dlopen = process.dlopen as Fn;
  process.dlopen = function (this: unknown, ...a: unknown[]): void {
    const [module, file] = a as [{ exports: Any }, string];
    if (/(?:node_sqlite3|vscode-sqlite3)\.node$/.test(String(file))) {
      try { dlopen.apply(this, a); } catch (e) { if (!o.find) throw e; }
      if (o.find) module.exports = pretendSqlite3(module.exports ?? {}, o.find); else listenToSqlite3(module.exports, o);
      return;
    }
    if (!/better[_-]sqlite3(?:\.node|[\\/].*\.node)$/.test(String(file))) {
      try { dlopen.apply(this, a); } catch (e) { if (!o.find || !/@libsql[\\/]/.test(String(file))) throw e; }
      if (isLibsql(module.exports) || /@libsql[\\/]/.test(String(file))) module.exports = o.find ? pretendLibsql(module.exports as never, o.find, o.peek) : listenToLibsql(module.exports as never, o);
      else { const what = ELSEWHERE.find(([name]) => name.test(String(file).replace(/\\/g, "/")))?.[1]; if (what) o.cannot?.(what); }
      return;
    }
    if (o.find) { module.exports = better(o.find); return; }
    dlopen.apply(this, a);
    const Real = module.exports?.Database as (new (...x: unknown[]) => Any) | undefined;
    if (!Real) return;
    const heard = o.heard!;
    // The addon hands its own classes to native code, so it stays one object; only the door to a database is ours.
    module.exports.Database = function (...x: unknown[]): object {
      const real = new Real(...x);
      return new Proxy(real, { get(t, k) {
        const f = t[k];
        if (typeof f !== "function") return f;
        if (k === "prepare") return (sql: string, ...y: unknown[]) => listenTo((f as Fn).call(t, sql, ...y) as Any, y[1] === true && !/^\s*pragma/i.test(sql) ? `PRAGMA ${sql}` : sql, heard);
        if (k === "exec") return (sql: string) => { try { const v = (f as Fn).call(t, sql); heard({ to: "sqlite", ask: sql, answer: { run: null } }); return v; } catch (e) { heard({ to: "sqlite", ask: sql, answer: failed(e as Error) }); throw e; } };
        return (f as Fn).bind(t);
      } });
    };
  } as typeof process.dlopen;
  ownSqlite(o);
}

/** The native half of better-sqlite3, without a file. */
function better(find: NonNullable<Names["find"]>): Any {
  let SqliteError: ErrorClass = Error as never, ready = false;
  // Its JavaScript half looks whether the folder of the file is there, right after it asked for isInitialized. Nothing is
  // going to be written, and a fresh checkout doesn't have a folder that git ignores, so that one question gets a yes.
  const { existsSync } = fs;
  const seen = (): void => { fs.existsSync = existsSync; };
  return {
    get isInitialized() { fs.existsSync = () => { seen(); return true; }; return ready; },
    set isInitialized(v: boolean) { ready = v; },
    setErrorConstructor(e: ErrorClass) { SqliteError = e; },
    initialize(e: ErrorClass) { SqliteError = e; },
    Database: function (this: Any, filename: string, _g: unknown, anonymous: boolean, readonly: boolean): Any {
      seen();
      const me: Any = { name: filename, open: true, inTransaction: false, readonly: Boolean(readonly), memory: Boolean(anonymous) };
      const error = (): ErrorClass => SqliteError;
      me.prepare = (sql: string, db: unknown, pragma: boolean) => answerFor(pragma && !/^\s*pragma/i.test(sql) ? `PRAGMA ${sql}` : sql, find, { error, database: db, after: () => { me.inTransaction = opens(sql, me.inTransaction as boolean); } });
      me.exec = (sql: string) => { (answerFor(sql, find, { error }) as { run(): void }).run(); me.inTransaction = opens(sql, me.inTransaction as boolean); };
      me.close = () => { me.open = false; };
      for (const k of ["function", "aggregate", "table", "loadExtension", "defaultSafeIntegers", "unsafeMode"]) me[k] = () => undefined;
      // The whole database doesn't belong in a recording. Asking for it is noted, so the request says that it can't be
      // replayed, and the app goes on with nothing instead of stopping halfway.
      me.serialize = () => { find("db.serialize(), a copy of the whole database", undefined); return Buffer.alloc(0); };
      return me;
    } as unknown as object,
  };
}

function ownSqlite(o: Names): void {
  let own: { DatabaseSync?: new (...a: unknown[]) => Any };
  // Asking Node for it prints "SQLite is an experimental feature", even in an app that never uses it.
  const { emitWarning } = process;
  process.emitWarning = (() => undefined) as typeof process.emitWarning;
  try { own = require("node:sqlite") as typeof own; } catch { return; } finally { process.emitWarning = emitWarning; }
  const Real = own.DatabaseSync;
  if (!Real) return;
  const Mine = function (this: unknown, ...a: unknown[]): object {
    if (o.find) {
      const find = o.find;
      const error = (): ErrorClass => class extends Error { constructor(m: string, public code = "ERR_SQLITE_ERROR") { super(m); } };
      const me: Any = { isOpen: true, isTransaction: false };
      me.prepare = (sql: string) => answerFor(sql, find, { error, after: () => { me.isTransaction = opens(sql, me.isTransaction as boolean); } });
      me.exec = (sql: string) => { (answerFor(sql, find, { error }) as { run(): void }).run(); me.isTransaction = opens(sql, me.isTransaction as boolean); };
      me.close = () => { me.isOpen = false; };
      me.open = () => { me.isOpen = true; };
      me.location = () => null;
      for (const k of ["function", "aggregate", "loadExtension", "enableLoadExtension", "setAuthorizer", "enableDefensive"]) me[k] = () => undefined;
      me[Symbol.dispose] = me.close;
      return me;
    }
    const heard = o.heard!;
    return new Proxy(new Real(...a), { get(t, k) {
      const f = t[k];
      if (typeof f !== "function") return f;
      if (k === "prepare") return (sql: string, ...x: unknown[]) => listenTo((f as Fn).call(t, sql, ...x) as Any, sql, heard);
      if (k === "exec") return (sql: string) => { try { (f as Fn).call(t, sql); heard({ to: "sqlite", ask: sql, answer: { run: null } }); } catch (e) { heard({ to: "sqlite", ask: sql, answer: failed(e as Error) }); throw e; } };
      return (f as Fn).bind(t);
    } });
  };
  try { own.DatabaseSync = Mine as unknown as typeof Real; } catch { /* sealed: then it can't be recorded */ }
}
