// Prisma up to version 6 talks to the database from native code, where no connection can be seen. But everything it asks
// goes through one object, the query engine, as JSON. That is where we listen, and where we answer. (Prisma 7 uses the
// ordinary drivers and needs none of this.)
import type { Call, Json, Obj } from "./format";
import type { Names } from "./names";

interface Engine { query(body: string, headers: string, tx?: string): Promise<string>; [k: string]: unknown }
type EngineClass = new (...a: unknown[]) => Engine;

const ENGINE = /query[_-]engine.*\.node$/;
const parse = (s: unknown): Json => { try { return JSON.parse(String(s)) as Json; } catch { return String(s); } };

/** {"modelName":"User","action":"findMany","query":{…}} reads as "findMany User". */
function name(body: Json): { ask: string; args?: Json } {
  const b = body as Obj;
  if (Array.isArray(b.batch)) return { ask: `batch of ${b.batch.map((x) => name(x).ask).join(", ")}`, args: { batch: b.batch.map((x) => name(x).args ?? null), ...(b.transaction ? { transaction: b.transaction } : {}) } };
  const q = b.query as Obj | undefined;
  // Version 4 and before: "mutation { createOneUser(data: …) }"
  if (typeof b.query === "string") return { ask: b.query.match(/^\s*(?:query|mutation)\b[^{]*\{\s*(?:\w+:\s*)?(\w+)/)?.[1] || "query", args: { graphql: b.query, ...(b.variables && Object.keys(b.variables as Obj).length ? { variables: b.variables } : {}) } };
  return { ask: [b.action, b.modelName].filter(Boolean).join(" "), args: q && Object.keys(q.arguments as Obj || {}).length ? q : q?.selection === undefined ? undefined : { selection: q.selection } };
}

export function watchPrisma(o: Names): void {
  const dlopen = process.dlopen as (...a: unknown[]) => void;
  process.dlopen = function (this: unknown, ...a: unknown[]): void {
    const [module, file] = a as [{ exports: Record<string, unknown> }, string];
    if (!ENGINE.test(String(file))) { dlopen.apply(this, a); return; }
    if (o.find) { module.exports = { QueryEngine: answering(o.find), version: () => ({ commit: "", version: "" }), getDmmf: () => "{}", debugPanic() { /* nothing to panic about */ } }; return; }
    dlopen.apply(this, a);
    const Real = module.exports?.QueryEngine as EngineClass | undefined;
    if (Real) module.exports = { ...module.exports, QueryEngine: listening(Real, o) };
  } as typeof process.dlopen;
}

function listening(Real: EngineClass, o: Names): unknown {
  return function (...a: unknown[]): object {
    const real = new Real(...a);
    const tell = (ask: string, args: Json | undefined, p: Promise<unknown>): void => {
      const call = (answer: Json): Call => ({ to: "prisma", ask, ...(args === undefined ? {} : { with: args }), answer });
      const who = o.who?.();
      p.then((s) => o.heard!(call(s === undefined ? null : parse(s)), who), (e: Error) => o.heard!(call({ rejected: parse(e.message) }), who));
    };
    return new Proxy(real, {
      get(t, k) {
        const f = t[k as string];
        if (typeof f !== "function") return f;
        if (k === "query") return (body: string, ...rest: unknown[]) => { const { ask, args } = name(parse(body)); const p = (f as (...x: unknown[]) => Promise<string>).call(t, body, ...rest); tell(ask, args, p); return p; };
        if (k === "startTransaction") return (body: string, ...rest: unknown[]) => { const p = (f as (...x: unknown[]) => Promise<string>).call(t, body, ...rest); tell("begin", undefined, p); return p; };
        if (k === "dmmf") return (...x: unknown[]) => { const p = (f as (...y: unknown[]) => Promise<string>).apply(t, x); tell("dmmf", undefined, p); return p; };   // version 4 asks how the tables look
        if (k === "commitTransaction" || k === "rollbackTransaction") return (...x: unknown[]) => { const p = (f as (...y: unknown[]) => Promise<string>).apply(t, x); tell(k === "commitTransaction" ? "commit" : "rollback", undefined, p); return p; };
        return (f as (...x: unknown[]) => unknown).bind(t);
      },
    });
  };
}

function answering(find: NonNullable<Names["find"]>): unknown {
  const answer = async (ask: string, args?: Json): Promise<string> => {
    const got = find(ask, args);
    if (!got) throw new Error(JSON.stringify({ message: `Not in the Ctrl+Why recording: ${ask}`, is_panic: false, error_code: "P1001", backtrace: null }));
    const r = got.answer as Obj | null;
    if (r && typeof r === "object" && "rejected" in r) throw new Error(typeof r.rejected === "string" ? r.rejected : JSON.stringify(r.rejected));
    return JSON.stringify(r);
  };
  return class {
    connect(): Promise<void> { return Promise.resolve(); }
    disconnect(): Promise<void> { return Promise.resolve(); }
    query(body: string): Promise<string> { const { ask, args } = name(parse(body)); return answer(ask, args); }
    startTransaction(): Promise<string> { return answer("begin"); }
    commitTransaction(): Promise<string> { return answer("commit"); }
    rollbackTransaction(): Promise<string> { return answer("rollback"); }
    dmmf(): Promise<string> { return answer("dmmf"); }
    metrics(): Promise<string> { return Promise.resolve("{}"); }
    applyPendingMigrations(): Promise<void> { return Promise.resolve(); }
    trace(): Promise<null> { return Promise.resolve(null); }
    sdlSchema(): Promise<string> { return Promise.resolve(""); }
  };
}
