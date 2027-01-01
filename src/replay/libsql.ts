// libSQL, the SQLite of Turso: @libsql/client, and with it Drizzle, and the libsql package itself. Its JavaScript calls plain
// functions of a native module and hands them the database or the statement as `this`.
import type { Call, Json, Obj } from "./format";
import type { Names } from "./names";
import { again, answerFor, args, describing, failed, opens, pack } from "./sqlite";

type Fn = (this: unknown, ...a: unknown[]) => unknown;
type Native = Record<string, Fn>;
interface Statement { reader: boolean; run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; columns(): unknown }

export const isLibsql = (x: unknown): x is Native => typeof (x as Native | undefined)?.databasePrepareSync === "function" && typeof (x as Native).statementRowsSync === "function";

/** Parameters come as one list, or as one object with names. */
const spread = (p: unknown): unknown[] => (Array.isArray(p) ? p : p === undefined ? [] : [p]);

export function listenToLibsql(real: Native, o: Names): Native {
  const sql = new WeakMap<object, string>(), reading = new WeakMap<object, { rows: Json[]; done: (e?: Error) => void; over?: boolean }>();
  /** A mistake in the statement shows before it is run. */
  const wrong = (e: Error): Json => ({ ...failed(e) as Obj, when: "prepare" });
  const heard = (ask: string, p: unknown, answer: Json, who = o.who?.()): void => o.heard!({ to: "sqlite", ask, ...args(spread(p)), answer } as Call, who);
  /** Runs it, and writes down what came of it. */
  const told = (f: () => unknown, ask: string, p: unknown, as: string): unknown => {
    try { const v = f(); heard(ask, p, { [as]: as === "run" && v === undefined ? null : pack(v) }); return v; } catch (e) { heard(ask, p, failed(e as Error)); throw e; }
  };
  const later = async (f: () => unknown, ask: string): Promise<unknown> => {
    const who = o.who?.();
    try { const v = await f(); heard(ask, undefined, { run: null }, who); return v; } catch (e) { heard(ask, undefined, failed(e as Error), who); throw e; }
  };
  const textOf = (st: unknown): string => sql.get(st as object) || "";
  const kept = (st: unknown, text: string): unknown => { if (st && typeof st === "object") sql.set(st, text); return st; };
  const rows = (handle: unknown, ask: string, p: unknown, who: unknown): unknown => {
    const r = { rows: [] as Json[], over: false, done: (e?: Error) => { if (!r.over) { r.over = true; heard(ask, p, e ? failed(e) : { all: r.rows }, who); } } };
    reading.set(handle as object, r);
    return handle;
  };
  return {
    ...real,
    databasePrepareSync(text) {
      try { return kept(real.databasePrepareSync.call(this, text), String(text)); } catch (e) { heard(String(text), undefined, wrong(e as Error)); throw e; }
    },
    async databasePrepareAsync(text) {
      const who = o.who?.();
      try { return kept(await real.databasePrepareAsync.call(this, text), String(text)); } catch (e) { heard(String(text), undefined, wrong(e as Error), who); throw e; }
    },
    databaseExecSync(text) { return told(() => real.databaseExecSync.call(this, text), String(text), undefined, "run"); },
    databaseExecAsync(text) { return later(() => real.databaseExecAsync.call(this, text), String(text)); },
    statementRun(p) { return told(() => real.statementRun.call(this, p), textOf(this), p, "run"); },
    statementGet(p) { return told(() => real.statementGet.call(this, p), textOf(this), p, "get"); },
    statementColumns() { return told(() => real.statementColumns.call(this), describing(textOf(this)), undefined, "columns"); },
    statementRowsSync(p) {
      try { return rows(real.statementRowsSync.call(this, p), textOf(this), p, o.who?.()); } catch (e) { heard(textOf(this), p, failed(e as Error)); throw e; }
    },
    async statementRowsAsync(p) {
      const who = o.who?.(), text = textOf(this);
      try { return rows(await real.statementRowsAsync.call(this, p), text, p, who); } catch (e) { heard(text, p, failed(e as Error), who); throw e; }
    },
    rowsNext(into) {
      const list = into as unknown[], r = reading.get(this as object);
      try { list.fill(undefined); real.rowsNext.call(this, list); } catch (e) { r?.done(e as Error); throw e; }
      if (!r) return undefined;
      const end = list.findIndex((x) => !x);
      r.rows.push(...(end < 0 ? list : list.slice(0, end)).map(pack));
      // Whoever stops reading halfway got this much.
      if (end >= 0) r.done(); else setImmediate(() => r.done());
      return undefined;
    },
  };
}

class LibsqlError extends Error { libsqlError = true; rawCode = 1; constructor(m: string, public code = "SQLITE_ERROR") { super(m); } }

export function pretendLibsql(real: Native | undefined, find: NonNullable<Names["find"]>, peek?: Names["peek"]): Native {
  const error = (): typeof LibsqlError => LibsqlError;
  const prepare = (db: { tx?: boolean }, text: unknown): Statement => {
    const sql = String(text), was = peek?.(sql), e = was?.ask === sql ? was.answer as Obj : undefined;
    if (e?.when === "prepare" && find(sql, undefined)) throw again(e.error as Obj, LibsqlError);
    return answerFor(sql, find, { error, after: () => { db.tx = opens(sql, Boolean(db.tx)); } }) as Statement;
  };
  const nothing = Object.fromEntries(Object.keys(real || {}).map((k) => [k, (() => undefined) as Fn]));
  const mine: Native = {
    databaseOpen: () => ({}), databaseOpenWithSync: () => ({}),
    databaseInTransaction: (db) => Boolean((db as { tx?: boolean }).tx),
    databasePrepareSync(text) { return prepare(this as object, text); },
    databaseExecSync(text) { prepare(this as object, text).run(); return undefined; },
    statementIsReader() { return (this as Statement).reader; },
    statementRaw(on) { if (on && !(this as Statement).reader) throw new Error("The raw() method is only for statements that return data"); return undefined; },
    statementRun(p) { return (this as Statement).run(...spread(p)); },
    statementGet(p) { return (this as Statement).get(...spread(p)); },
    statementRowsSync(p) { return { left: [...(this as Statement).all(...spread(p))] }; },
    statementColumns() { return (this as Statement).columns(); },
    rowsNext(into) { const list = into as unknown[], next = (this as { left: unknown[] }).left.splice(0, list.length); list.fill(undefined); next.forEach((x, i) => { list[i] = x; }); return undefined; },
  };
  for (const k of ["databasePrepare", "databaseExec", "statementRows"]) mine[`${k}Async`] = async function (...a) { return mine[`${k}Sync`].apply(this, a); };
  return { ...nothing, ...mine };
}
