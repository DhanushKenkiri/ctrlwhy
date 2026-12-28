// Postgres, protocol version 3: simple and extended queries, prepared statements, transactions.
import { packText, unpackText, type Call, type Json, type Obj } from "../format";
import { stepOf } from "../find";
import { Bytes, type Actor, type Context, type Heard, type Listener, type Stage, type Wire } from "./wire";

const TYPES: Record<number, string> = {
  16: "bool", 17: "bytea", 18: "char", 19: "name", 20: "int8", 21: "int2", 23: "int4", 25: "text", 26: "oid", 114: "json", 600: "point", 700: "float4", 701: "float8",
  790: "money", 829: "macaddr", 869: "inet", 650: "cidr", 1000: "bool[]", 1001: "bytea[]", 1005: "int2[]", 1007: "int4[]", 1009: "text[]", 1015: "varchar[]", 1016: "int8[]", 1021: "float4[]", 1022: "float8[]",
  1042: "bpchar", 1043: "varchar", 1082: "date", 1083: "time", 1114: "timestamp", 1115: "timestamp[]", 1182: "date[]", 1184: "timestamptz", 1185: "timestamptz[]", 1186: "interval", 1231: "numeric[]", 1266: "timetz",
  1700: "numeric", 2950: "uuid", 2951: "uuid[]", 3802: "jsonb", 3807: "jsonb[]", 199: "json[]", 2278: "void", 2249: "record", 3614: "tsvector", 3904: "int4range",
};
const OIDS: Record<string, number> = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, Number(k)]));
const SIZE: Record<string, number> = { bool: 1, char: 1, int2: 2, int4: 4, int8: 8, float4: 4, float8: 8, oid: 4, date: 4, time: 8, timestamp: 8, timestamptz: 8, uuid: 16, money: 8, interval: 16, void: 4 };
const nameOf = (oid: number): string => TYPES[oid] || `#${oid}`;
const oidOf = (t: string): number => (t.startsWith("#") ? Number(t.slice(1)) : OIDS[t] ?? 25);

/** "id int4", and "id int4 binary" when the rows carry it in Postgres' own binary form. */
interface Result { columns?: string[]; rows?: Json[][]; done?: string; error?: Obj; empty?: boolean }

const cstr = (b: Buffer, p: number): [string, number] => { const e = b.indexOf(0, p); return [b.toString("utf8", p, e), e + 1]; };

function fields(b: Buffer): string[] {
  const n = b.readInt16BE(0);
  const out: string[] = [];
  for (let i = 0, p = 2; i < n; i++) {
    const [name, q] = cstr(b, p);
    out.push(`${name} ${nameOf(b.readUInt32BE(q + 6))}${b.readInt16BE(q + 16) === 1 ? " binary" : ""}`);
    p = q + 18;
  }
  return out;
}

function row(b: Buffer): Json[] {
  const n = b.readInt16BE(0);
  const out: Json[] = [];
  for (let i = 0, p = 2; i < n; i++) {
    const len = b.readInt32BE(p);
    p += 4;
    if (len < 0) { out.push(null); continue; }
    out.push(packText(b.subarray(p, p + len)));
    p += len;
  }
  return out;
}

function errorOf(b: Buffer): Obj {
  const out: Obj = {};
  const names: Record<string, string> = { S: "severity", C: "code", M: "message", D: "detail", H: "hint", s: "schema", t: "table", c: "column", d: "dataType", n: "constraint", P: "position" };
  for (let p = 0; p < b.length && b[p]; ) {
    const k = String.fromCharCode(b[p]);
    const [v, q] = cstr(b, p + 1);
    if (names[k]) out[names[k]] = v;
    p = q;
  }
  return out;
}

interface Statement { sql: string; types: number[] }
interface Portal { stmt: Statement; args: Json[]; formats: number[] }

function parseBind(b: Buffer, stmts: Map<string, Statement>): [string, Portal] {
  let p: number, portal: string, name: string;
  [portal, p] = cstr(b, 0);
  [name, p] = cstr(b, p);
  const nf = b.readInt16BE(p); p += 2 + nf * 2;
  const n = b.readInt16BE(p); p += 2;
  const args: Json[] = [];
  for (let i = 0; i < n; i++) {
    const len = b.readInt32BE(p); p += 4;
    if (len < 0) { args.push(null); continue; }
    args.push(packText(b.subarray(p, p + len)));
    p += len;
  }
  const nr = b.readInt16BE(p); p += 2;
  const formats: number[] = [];
  for (let i = 0; i < nr; i++, p += 2) formats.push(b.readInt16BE(p));
  return [portal, { stmt: stmts.get(name) || { sql: "", types: [] }, args, formats }];
}

/** The app's side of a connection, message by message. Works the same while recording and while replaying. */
class FromApp {
  private b = new Bytes();
  started = false;
  stmts = new Map<string, Statement>();
  portals = new Map<string, Portal>();
  constructor(private on: { ssl(gss: boolean): void; startup(params: Obj): void; cancel(): void; message(type: string, body: Buffer): void }) {}

  push(data: Buffer): void {
    this.b.push(data);
    for (;;) {
      if (!this.started) {
        if (this.b.length < 8) return;
        const len = this.b.buf.readInt32BE(0), code = this.b.buf.readInt32BE(4);
        if (this.b.length < len) return;
        const body = this.b.take(len);
        if (code === 80877103 || code === 80877104) { this.on.ssl(code === 80877104); continue; }
        if (code === 80877102) { this.on.cancel(); continue; }
        const params: Obj = {};
        for (let p = 8; p < body.length && body[p]; ) { const [k, q] = cstr(body, p); const [v, r] = cstr(body, q); params[k] = v; p = r; }
        this.started = true;
        this.on.startup(params);
        continue;
      }
      if (this.b.length < 5) return;
      const len = this.b.buf.readInt32BE(1);
      if (this.b.length < len + 1) return;
      const m = this.b.take(len + 1);
      const type = String.fromCharCode(m[0]), body = m.subarray(5);
      if (type === "P") {
        const [name, p] = cstr(body, 0);
        const [sql, q] = cstr(body, p);
        const types: number[] = [];
        for (let i = 0, n = body.readInt16BE(q); i < n; i++) types.push(body.readUInt32BE(q + 2 + i * 4));
        this.stmts.set(name, { sql, types });
      } else if (type === "B") { const [name, portal] = parseBind(body, this.stmts); this.portals.set(name, portal); }
      this.on.message(type, body);
    }
  }
}

type Op = { kind: "Q"; ctx: Context; sql: string; results: Result[]; cur: Result | null }
  | { kind: "D"; stmt?: Statement; portal?: Portal }
  | { kind: "E"; ctx: Context; portal: Portal; rows: Json[][] }
  | { kind: "Z" };

const tidy = (r: Result): Json => r as unknown as Json;

export const postgres: Wire = {
  name: "postgres",
  ports: [5432, 6432, 6543],
  starts: (b) => b.length >= 8 && [196608, 196610, 80877103, 80877104].includes(b.readInt32BE(4)),

  listen(heard: Heard): Listener {
    let ssl = 0;                                      // single-byte replies still to come
    let ctx: Context;
    const ops: Op[] = [];
    const params: Obj = {};
    const columns = new WeakMap<object, string[] | undefined>();
    const takes = new Map<string, string[]>();
    const down = new Bytes();
    const app = new FromApp({
      ssl: () => { ssl++; },
      startup: () => { /* the user and database name stay out of the file */ },
      cancel: () => { /* its own connection, nothing to record */ },
      message(type, body) {
        if (type === "Q") ops.push({ kind: "Q", ctx, sql: cstr(body, 0)[0], results: [], cur: null });
        else if (type === "D") {
          const [name] = cstr(body, 1);
          ops.push(body[0] === 83 ? { kind: "D", stmt: app.stmts.get(name) } : { kind: "D", portal: app.portals.get(name) });
        } else if (type === "E") {
          const portal = app.portals.get(cstr(body, 0)[0]);
          if (portal) ops.push({ kind: "E", ctx, portal, rows: [] });
        } else if (type === "S") ops.push({ kind: "Z" });
      },
    });
    const report = (c: Context, sql: string, args: Json[] | undefined, r: Result | Result[]): void => {
      const call: Call = { to: "postgres", ask: sql, answer: Array.isArray(r) ? (r.length === 1 ? tidy(r[0]) : r.map(tidy)) : tidy(r) };
      if (args?.length) call.with = args;
      const t = takes.get(sql);
      if (t?.length) call.takes = t;
      heard.call(c, call);
    };
    return {
      client(b, c) { ctx = c; app.push(b); },
      server(b) {
        down.push(b);
        for (;;) {
          if (ssl > 0) { if (!down.length) return; down.take(1); ssl--; continue; }
          if (down.length < 5) return;
          const len = down.buf.readInt32BE(1);
          if (down.length < len + 1) return;
          const m = down.take(len + 1);
          const type = String.fromCharCode(m[0]), body = m.subarray(5);
          const op = ops[0];
          if (type === "S") { const [k, p] = cstr(body, 0); params[k] = cstr(body, p)[0]; }
          else if (type === "Z") {
            if (op?.kind === "Q") { ops.shift(); report(op.ctx, op.sql, undefined, op.results.length ? op.results : [{ empty: true }]); }
            else { while (ops.length && ops[0].kind !== "Z") ops.shift(); if (ops.length) ops.shift(); }
            if (Object.keys(params).length) { heard.hello({ ...params }); for (const k of Object.keys(params)) delete params[k]; }
          } else if (type === "t" && op?.kind === "D" && op.stmt) {
            takes.set(op.stmt.sql, Array.from({ length: body.readInt16BE(0) }, (_, i) => nameOf(body.readUInt32BE(2 + i * 4))));
          } else if (type === "T" || type === "n") {
            const cols = type === "T" ? fields(body) : undefined;
            if (op?.kind === "Q") op.cur = { columns: cols, rows: [] };
            else if (op?.kind === "D") { if (op.stmt) columns.set(op.stmt, cols); if (op.portal) columns.set(op.portal, cols); ops.shift(); }
          } else if (type === "D") {
            if (op?.kind === "Q") op.cur?.rows?.push(row(body));
            else if (op?.kind === "E") op.rows.push(row(body));
          } else if (type === "C" || type === "s" || type === "I") {
            const done = type === "C" ? cstr(body, 0)[0] : type === "s" ? "suspended" : undefined;
            if (op?.kind === "Q") { op.results.push(type === "I" ? { empty: true } : { ...(op.cur || {}), done }); op.cur = null; }
            else if (op?.kind === "E") {
              ops.shift();
              const cols = marked(columns.get(op.portal) ?? columns.get(op.portal.stmt), op.portal.formats);
              report(op.ctx, op.portal.stmt.sql, op.portal.args, { ...(cols ? { columns: cols, rows: op.rows } : {}), ...(type === "I" ? { empty: true } : { done }) });
            }
          } else if (type === "E") {
            const error = errorOf(body);
            if (op?.kind === "Q") { op.results.push({ error }); op.cur = null; }
            else {
              const i = ops.findIndex((o) => o.kind === "Z");
              const e = ops.slice(0, i < 0 ? ops.length : i).find((o): o is Extract<Op, { kind: "E" }> => o.kind === "E");
              if (e) report(e.ctx, e.portal.stmt.sql, e.portal.args, { error });
              ops.splice(0, i < 0 ? ops.length : i);
            }
          } else if (type === "G" || type === "H" || type === "W") heard.cannot("Postgres COPY");
        }
      },
      close() { /* nothing left to say */ },
    };
  },

  act(stage: Stage): Actor {
    let ctx: Context;
    let tx = "I";
    let failed = false;                               // after an error everything is skipped until the next Sync
    const msg = (type: string, ...parts: Buffer[]): void => {
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(5);
      head.write(type, 0, "latin1");
      head.writeInt32BE(body.length + 4, 1);
      stage.send(Buffer.concat([head, body]));
    };
    const z = (s: string): Buffer => Buffer.from(s + "\0", "utf8");
    const i16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
    const i32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32BE(n | 0); return b; };
    const ready = (): void => msg("Z", Buffer.from(tx, "latin1"));
    const describe = (cols: string[] | undefined): void => {
      if (!cols) { msg("n"); return; }
      msg("T", i16(cols.length), ...cols.map((c) => {
        const binary = c.endsWith(" binary");
        const [, name, type] = (binary ? c.slice(0, -7) : c).match(/^([\s\S]*) (\S+)$/) || ["", c, "text"];
        return Buffer.concat([z(name), i32(0), i16(0), i32(oidOf(type)), i16(SIZE[type] ?? -1), i32(-1), i16(binary ? 1 : 0)]);
      }));
    };
    const fail = (e: Obj): void => {
      const letters: Record<string, string> = { severity: "S", code: "C", message: "M", detail: "D", hint: "H", schema: "s", table: "t", column: "c", dataType: "d", constraint: "n", position: "P" };
      const o: Obj = { severity: "ERROR", ...e };
      msg("E", ...Object.entries(o).filter(([k]) => letters[k]).map(([k, v]) => Buffer.concat([Buffer.from(letters[k]), z(String(v))])), ...(o.severity ? [Buffer.from("V"), z(String(o.severity))] : []), Buffer.from([0]));
      if (tx === "T") tx = "E";
    };
    const unknown = (sql: string): Obj => ({ code: "CW001", message: `Not in the Ctrl+Why recording: ${sql.replace(/\s+/g, " ").slice(0, 160)}` });
    const play = (r: Result, describeIt: boolean, sql: string): boolean => {
      if (r.error) { fail(r.error); return false; }
      if (r.empty) { msg("I"); return true; }
      if (describeIt && r.columns) describe(r.columns);
      for (const x of r.rows || []) msg("D", i16(x.length), ...x.map((v) => { if (v === null) return i32(-1); const b = unpackText(v); return Buffer.concat([i32(b.length), b]); }));
      const done = r.done || "SELECT 0";
      if (/^(?:BEGIN|START TRANSACTION)/.test(done)) tx = "T"; else if (/^(?:COMMIT|ROLLBACK)$/.test(done)) tx = stepOf({ to: "postgres", ask: sql }) === "ROLLBACK TO" ? "T" : "I";
      if (done === "suspended") msg("s"); else msg("C", z(done));
      return true;
    };
    const results = (c: Call): Result[] => (Array.isArray(c.answer) ? c.answer : [c.answer]) as unknown as Result[];
    const app = new FromApp({
      ssl: (gss) => stage.send(Buffer.from(gss ? "N" : "S")),
      cancel: () => stage.end(),
      startup() {
        msg("R", i32(0));
        const hello = { server_version: "16.0", client_encoding: "UTF8", server_encoding: "UTF8", DateStyle: "ISO, MDY", integer_datetimes: "on", standard_conforming_strings: "on", TimeZone: "UTC", ...((stage.hello as Obj) || {}) };
        for (const [k, v] of Object.entries(hello)) msg("S", z(k), z(String(v)));
        msg("K", i32(4242), i32(4242));
        ready();
      },
      message(type, body) {
        if (type === "S") { failed = false; ready(); return; }
        if (type === "X") { stage.end(); return; }
        if (type === "Q") {
          const sql = cstr(body, 0)[0];
          const call = stage.find(ctx, "postgres", sql, undefined);
          if (!call && settles(sql)) msg("C", z("SET")); else if (!call) fail(unknown(sql)); else for (const r of results(call)) if (!play(r, true, sql)) break;
          ready();
          return;
        }
        if (failed) return;
        if (type === "P") msg("1");
        else if (type === "B") msg("2");
        else if (type === "C") msg("3");
        else if (type === "D") {
          const name = cstr(body, 1)[0];
          const whole = body[0] === 83;
          const portal = whole ? undefined : app.portals.get(name);
          const stmt = whole ? app.stmts.get(name) : portal?.stmt;
          const call = stmt && (stage.peek(ctx, "postgres", stmt.sql) || stage.find(ctx, "postgres", stmt.sql, portal?.args));
          if (!call) { if (settles(stmt?.sql || "")) { msg("n"); return; } failed = true; fail(unknown(stmt?.sql || "")); return; }
          if (whole) { const t = call.takes || stmt!.types.map(nameOf); msg("t", i16(t.length), ...t.map((x) => i32(oidOf(x)))); }
          const r = results(call).find((x) => x.columns);
          describe(whole ? plain(r?.columns) : r?.columns);
        } else if (type === "E") {
          const portal = app.portals.get(cstr(body, 0)[0]);
          if (!portal) return;
          const call = stage.find(ctx, "postgres", portal.stmt.sql, portal.args.length ? portal.args : undefined);
          if (!call && settles(portal.stmt.sql)) { msg("C", z("SET")); return; }
          if (!call) { failed = true; fail(unknown(portal.stmt.sql)); return; }
          for (const r of results(call)) if (!play(r, false, portal.stmt.sql)) { failed = true; break; }
        }
      },
    });
    return { client(b, c) { ctx = c; app.push(b); } };
  },
};

/** Which columns came back in binary is decided when the app binds, after it asked for their names. */
function marked(cols: string[] | undefined, formats: number[]): string[] | undefined {
  if (!cols || !formats.length) return cols;
  return cols.map((c, i) => ((formats.length === 1 ? formats[0] : formats[i]) === 1 && !c.endsWith(" binary") ? c + " binary" : c));
}
const plain = (cols: string[] | undefined): string[] | undefined => cols?.map((c) => c.replace(/ binary$/, ""));
const settles = (sql: string): boolean => /^\s*(?:SET|DISCARD|DEALLOCATE)\b/i.test(sql);
