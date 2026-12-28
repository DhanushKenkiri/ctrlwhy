// MySQL and MariaDB: plain queries and prepared statements. Rows are kept as text, the way `mysql` prints them, whichever
// of the two ways they travelled.
import { randomBytes } from "node:crypto";
import { packText, unpackText, type Call, type Json, type Obj } from "../format";
import { Bytes, type Actor, type Context, type Heard, type Listener, type Stage, type Wire } from "./wire";

const F = { connectWithDb: 0x8, ssl: 0x800, pluginAuth: 0x80000, lenencAuth: 0x200000, sessionTrack: 0x800000, deprecateEof: 0x1000000, attributes: 0x8000000 };
const MORE = 0x8;                                    // another result follows
const NAMES: Record<number, string> = {
  0: "decimal", 1: "tiny", 2: "short", 3: "long", 4: "float", 5: "double", 6: "null", 7: "timestamp", 8: "longlong", 9: "int24", 10: "date", 11: "time", 12: "datetime", 13: "year", 14: "newdate", 15: "varchar", 16: "bit",
  242: "vector", 245: "json", 246: "newdecimal", 247: "enum", 248: "set", 249: "tiny_blob", 250: "medium_blob", 251: "long_blob", 252: "blob", 253: "var_string", 254: "string", 255: "geometry",
};
const CODES: Record<string, number> = Object.fromEntries(Object.entries(NAMES).map(([k, v]) => [v, Number(k)]));

class Reader {
  constructor(readonly b: Buffer, public p = 0) {}
  u8(): number { return this.b[this.p++]; }
  u16(): number { const v = this.b.readUInt16LE(this.p); this.p += 2; return v; }
  u32(): number { const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
  size(): number | bigint {
    const c = this.u8();
    if (c < 251) return c;
    if (c === 252) return this.u16();
    if (c === 253) { const v = this.b.readUIntLE(this.p, 3); this.p += 3; return v; }
    const v = this.b.readBigUInt64LE(this.p); this.p += 8;
    return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }
  bytes(n: number): Buffer { const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; }
  text(): Buffer { return this.bytes(Number(this.size())); }
  zero(): string { const e = this.b.indexOf(0, this.p); const v = this.b.toString("utf8", this.p, e < 0 ? this.b.length : e); this.p = (e < 0 ? this.b.length : e) + 1; return v; }
  rest(): Buffer { return this.bytes(this.b.length - this.p); }
}

const int = (n: number, size: number): Buffer => { const b = Buffer.alloc(size); b.writeUIntLE(n >>> 0, 0, Math.min(size, 6)); return b; };
function size(v: number | bigint | string): Buffer {
  const n = BigInt(v);
  if (n < 251n) return Buffer.from([Number(n)]);
  if (n < 0x10000n) return Buffer.concat([Buffer.from([252]), int(Number(n), 2)]);
  if (n < 0x1000000n) return Buffer.concat([Buffer.from([253]), int(Number(n), 3)]);
  const b = Buffer.alloc(9); b[0] = 254; b.writeBigUInt64LE(BigInt.asUintN(64, n), 1); return b;
}
const str = (s: Buffer | string): Buffer => { const b = Buffer.from(s as string); return Buffer.concat([size(b.length), b]); };

/** "long 16899 63 11 0 products": type, flags, character set, length, decimals and table. */
interface Column { name: string; type: string }
interface Result { columns?: string[]; types?: string[]; rows?: Json[][]; changed?: Json; id?: Json; info?: string; error?: Obj }

function column(b: Buffer): Column {
  const r = new Reader(b);
  r.text(); r.text();
  const table = r.text().toString("utf8");
  r.text();
  const name = r.text().toString("utf8");
  const more = b.toString("latin1", r.p, b.length - 12);
  r.p = b.length - 12;                               // MariaDB says here what is really in a column
  const charset = r.u16(), length = r.u32(), sent = r.u8(), flags = r.u16(), decimals = r.u8();
  const type = more.includes("json") ? 245 : sent;
  return { name, type: `${NAMES[type] || type} ${flags} ${charset} ${length} ${decimals}${table ? " " + table : ""}` };
}

const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
const micro = (n: number): string => (n ? "." + pad(n, 6) : "");

/** One value in the binary form of prepared statements, as text. */
function value(r: Reader, type: number, unsigned: boolean): Json {
  switch (type) {
    case 1: { const v = r.u8(); return String(unsigned ? v : (v << 24) >> 24); }
    case 2: case 13: { const v = r.u16(); return String(unsigned ? v : (v << 16) >> 16); }
    case 3: case 9: { const v = r.u32(); return String(unsigned ? v : v | 0); }
    case 8: { const v = r.bytes(8); return String(unsigned ? v.readBigUInt64LE() : v.readBigInt64LE()); }
    case 4: return String(Number(r.bytes(4).readFloatLE().toPrecision(7)));
    case 5: return String(r.bytes(8).readDoubleLE());
    case 6: return null;
    case 7: case 10: case 12: case 14: {
      const n = r.u8();
      const y = n ? r.u16() : 0, m = n ? r.u8() : 0, d = n ? r.u8() : 0;
      const day = `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
      if (type === 10) { if (n > 4) r.bytes(n - 4); return day; }
      const h = n > 4 ? r.u8() : 0, i = n > 4 ? r.u8() : 0, s = n > 4 ? r.u8() : 0;
      return `${day} ${pad(h)}:${pad(i)}:${pad(s)}${micro(n > 7 ? r.u32() : 0)}`;
    }
    case 11: {
      const n = r.u8();
      if (!n) return "00:00:00";
      const minus = r.u8(), days = r.u32(), h = r.u8(), m = r.u8(), s = r.u8();
      return `${minus ? "-" : ""}${pad(days * 24 + h)}:${pad(m)}:${pad(s)}${micro(n > 8 ? r.u32() : 0)}`;
    }
    default: return packText(r.text());
  }
}

function binary(v: Json, type: number, unsigned: boolean): Buffer {
  const t = unpackText(v), s = t.toString("latin1");
  switch (type) {
    case 1: return Buffer.from([Number(s) & 255]);
    case 2: case 13: return int(Number(s) & 0xffff, 2);
    case 3: case 9: return int(Number(s) >>> 0, 4);
    case 8: { const b = Buffer.alloc(8); if (unsigned) b.writeBigUInt64LE(BigInt(s)); else b.writeBigInt64LE(BigInt(s)); return b; }
    case 4: { const b = Buffer.alloc(4); b.writeFloatLE(Number(s)); return b; }
    case 5: { const b = Buffer.alloc(8); b.writeDoubleLE(Number(s)); return b; }
    case 7: case 10: case 12: case 14: {
      const [y, m, d, h = 0, i = 0, c = 0, f = ""] = (s.match(/^(\d+)-(\d+)-(\d+)(?:[ T](\d+):(\d+):(\d+)(?:\.(\d+))?)?/) || []).slice(1).map((x, k) => (k < 6 ? Number(x || 0) : x || "")) as [number, number, number, number, number, number, string];
      const us = Number(String(f).padEnd(6, "0"));
      const day = Buffer.concat([int(y, 2), Buffer.from([m, d])]);
      if (type === 10) return Buffer.concat([Buffer.from([4]), day]);
      return us ? Buffer.concat([Buffer.from([11]), day, Buffer.from([h, i, c]), int(us, 4)]) : Buffer.concat([Buffer.from([7]), day, Buffer.from([h, i, c])]);
    }
    case 11: {
      const [, minus, h, m, c, f = ""] = s.match(/^(-?)(\d+):(\d+):(\d+)(?:\.(\d+))?/) || ["", "", "0", "0", "0", ""];
      const us = Number(f.padEnd(6, "0"));
      const head = Buffer.concat([Buffer.from([minus ? 1 : 0]), int(Math.floor(Number(h) / 24), 4), Buffer.from([Number(h) % 24, Number(m), Number(c)])]);
      return us ? Buffer.concat([Buffer.from([12]), head, int(us, 4)]) : Buffer.concat([Buffer.from([8]), head]);
    }
    default: return str(t);
  }
}

/** The arguments of a prepared statement. Types are only sent the first time. */
function bound(r: Reader, n: number, known: number[] | undefined, attributes: boolean): { args: Json[]; types: number[] } {
  if (!n) return { args: [], types: [] };
  const nulls = r.bytes((n + 7) >> 3);
  let types = known || [];
  if (r.u8() === 1) { types = []; for (let i = 0; i < n; i++) { types.push(r.u16()); if (attributes) r.text(); } }
  const args: Json[] = [];
  for (let i = 0; i < n; i++) args.push(nulls[i >> 3] & (1 << (i & 7)) ? null : value(r, types[i] & 255, (types[i] & 0x8000) !== 0));
  return { args, types };
}

/** How many question marks a statement has, not counting those inside quotes and comments. */
export function marks(sql: string): number {
  return (sql.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`[^`]*`|\/\*[\s\S]*?\*\/|--[^\n]*|#[^\n]*/g, "").match(/\?/g) || []).length;
}

/** Splits a stream into packets: three bytes of length, one of order. */
class Packets {
  private b = new Bytes();
  constructor(private each: (body: Buffer, seq: number) => void) {}
  push(data: Buffer): void {
    this.b.push(data);
    while (this.b.length >= 4) {
      const n = this.b.buf.readUIntLE(0, 3);
      if (this.b.length < n + 4) return;
      const seq = this.b.buf[3];
      this.b.take(4);
      this.each(Buffer.from(this.b.take(n)), seq);
    }
  }
}

interface Statement { sql: string; params: number; types?: number[]; columns?: Column[] }
interface Op { cmd: number; ctx: Context; sql: string; args?: Json[]; results: Result[]; stage: "first" | "columns" | "eof" | "rows"; left: number; cols: Column[]; rows: Json[][]; stmt?: Statement; keep?: number }

const errorOf = (b: Buffer): Obj => {
  const code = b.readUInt16LE(1), marked = b[3] === 35;
  return { code, ...(marked ? { state: b.toString("latin1", 4, 9) } : {}), message: b.toString("utf8", marked ? 9 : 3) };
};
const tidy = (r: Result): Json => r as unknown as Json;

export const mysql: Wire = {
  name: "mysql",
  ports: [3306, 3307, 33060],
  greets: true,
  starts: (b) => b.length > 5 && b[3] === 0 && b[4] === 10 && /^\d+\.\d+/.test(b.toString("latin1", 5, 12)),

  listen(heard: Heard): Listener {
    let ctx: Context, phase: "greeting" | "auth" | "ready" = "greeting", caps = 0, theirs = 0;
    const ops: Op[] = [], stmts = new Map<number, Statement>();
    let latest: Statement | undefined;                 // MariaDB's driver runs a statement before it knows its number
    const eof = (b: Buffer): boolean => b[0] === 254 && b.length < 9;
    const noEof = (): boolean => (caps & theirs & F.deprecateEof) !== 0;
    const done = (op: Op): void => {
      ops.splice(ops.indexOf(op), 1);
      if (op.cmd === 0x16) return;
      const call: Call = { to: "mysql", ask: op.sql, answer: op.results.length === 1 ? tidy(op.results[0]) : op.results.map(tidy) };
      if (op.args?.length) call.with = op.args;
      heard.call(op.ctx, call);
    };
    const up = new Packets((b) => {
      if (phase !== "ready") {
        if (!caps && b.length >= 32) caps = b.readUInt32LE(0);
        return;
      }
      const cmd = b[0];
      const op: Op = { cmd, ctx, sql: "", results: [], stage: "first", left: 0, cols: [], rows: [] };
      if (cmd === 3) {
        const r = new Reader(b, 1);
        if (caps & theirs & F.attributes) { const n = Number(r.size()); r.size(); if (n) bound(r, n, undefined, true); }
        op.sql = r.rest().toString("utf8");
      } else if (cmd === 0x16) { op.sql = b.toString("utf8", 1); op.stmt = latest = { sql: op.sql, params: marks(op.sql) }; }
      else if (cmd === 0x17) {
        const id = b.readUInt32LE(1), s = id === 0xffffffff ? latest : stmts.get(id);
        if (!s) { heard.cannot("a MySQL statement prepared before the recording"); op.sql = "?"; } else {
          const r = new Reader(b, 10);
          const extra = (caps & theirs & F.attributes) !== 0;
          if (extra && (b[5] & 8)) r.size();
          try { const x = bound(r, s.params, s.types, extra); if (x.types.length) s.types = x.types; op.args = x.args; } catch { heard.cannot("the arguments of a MySQL statement"); }
          op.sql = s.sql;
          op.stmt = s;
        }
      } else if (cmd === 0x19) { stmts.delete(b.readUInt32LE(1)); return; }
      else if (cmd === 1) return;
      else if (cmd === 0x18) { heard.cannot("long MySQL parameters sent in parts"); return; }
      else if (cmd === 0x11) { phase = "auth"; return; }
      ops.push(op);
    });
    const down = new Packets((b) => {
      if (phase === "greeting") {
        const r = new Reader(b, 1), version = r.zero();
        r.bytes(4 + 8 + 1);
        const low = r.u16();
        const charset = r.u8();
        r.u16();
        theirs = (low | (r.u16() << 16)) >>> 0;
        heard.hello({ version, charset });
        phase = "auth";
        return;
      }
      if (phase === "auth") { if (b[0] === 0) phase = "ready"; return; }
      const op = ops[0];
      if (!op) return;
      if (b[0] === 255) { op.results.push({ error: errorOf(b) }); done(op); return; }
      if (op.cmd === 0x16) {
        if (op.stage === "first") {
          const id = b.readUInt32LE(1), cols = b.readUInt16LE(5), params = b.readUInt16LE(7);
          op.stmt!.params = params;
          stmts.set(id, op.stmt!);
          op.left = (params ? params + (noEof() ? 0 : 1) : 0) + (cols ? cols + (noEof() ? 0 : 1) : 0);
          op.keep = cols;
          op.stage = "columns";
        } else {
          op.left--;
          const from = op.keep! + (noEof() ? 0 : 1);                                              // the columns come last
          if (op.keep && op.left < from && op.left >= from - op.keep) (op.stmt!.columns ||= []).push(column(b));
        }
        if (!op.left) done(op);
        return;
      }
      if (op.cmd !== 3 && op.cmd !== 0x17) { ops.shift(); return; }                               // ping, change database, reset
      if (op.stage === "first") {
        if (b[0] === 0) {
          const r = new Reader(b, 1), changed = r.size(), id = r.size(), status = r.u16();
          r.u16();
          const info = r.p >= b.length ? "" : (caps & theirs & F.sessionTrack ? r.text() : r.rest()).toString("utf8").replace(/^[\x00-\x1f]/, "");
          op.results.push({ changed: plain(changed), ...(id ? { id: plain(id) } : {}), ...(info ? { info } : {}) });
          if (!(status & MORE)) done(op);
        } else if (b[0] === 251) { heard.cannot("LOAD DATA LOCAL"); done(op); }
        else {
          const r = new Reader(b);
          op.left = Number(r.size()); op.cols = []; op.rows = []; op.stage = "columns";
          // MariaDB leaves the columns out when the driver knows them already.
          if (r.p < b.length && b[r.p] === 0) { op.cols = op.stmt?.columns || []; op.stage = noEof() ? "rows" : "eof"; }
        }
        return;
      }
      if (op.stage === "columns") { op.cols.push(column(b)); if (!--op.left) op.stage = noEof() ? "rows" : "eof"; return; }
      if (op.stage === "eof") { op.stage = "rows"; return; }
      if (eof(b) || (noEof() && b[0] === 254 && b.length < 0xffffff)) {
        let status: number;
        if (noEof()) { const r = new Reader(b, 1); r.size(); r.size(); status = r.u16(); } else status = b.readUInt16LE(3);
        op.results.push({ columns: op.cols.map((c) => c.name), types: op.cols.map((c) => c.type), rows: op.rows });
        op.stage = "first";
        if (!(status & MORE)) done(op);
        return;
      }
      if (op.cmd === 3) { const r = new Reader(b); op.rows.push(op.cols.map(() => (b[r.p] === 251 ? (r.p++, null) : packText(r.text())))); return; }
      const r = new Reader(b, 1), nulls = r.bytes((op.cols.length + 9) >> 3);
      op.rows.push(op.cols.map((c, i) => (nulls[(i + 2) >> 3] & (1 << ((i + 2) & 7)) ? null : value(r, codeOf(c.type), unsigned(c.type)))));
    });
    return { client(b, c) { ctx = c; up.push(b); }, server(b) { down.push(b); }, close() { /* nothing left to say */ } };
  },

  act(stage: Stage): Actor {
    const hello = (stage.hello as Obj | null) || {};
    let ctx: Context, seq = 0, authed = false, next = 1, tx = false;
    const stmts = new Map<number, Statement>();
    let latest: Statement | undefined;
    const send = (...parts: Buffer[]): void => {
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(4);
      head.writeUIntLE(body.length, 0, 3);
      head[3] = seq++ & 255;
      stage.send(Buffer.concat([head, body]));
    };
    const status = (more: boolean): Buffer => int(2 | (tx ? 1 : 0) | (more ? MORE : 0), 2);
    const ok = (r: Result = {}, more = false): void => send(Buffer.from([0]), size(String(r.changed ?? 0)), size(String(r.id ?? 0)), status(more), int(0, 2), r.info ? str(r.info) : Buffer.alloc(0));
    const end = (more = false): void => send(Buffer.from([254]), int(0, 2), status(more));
    const fail = (e: Obj): void => send(Buffer.from([255]), int(Number(e.code) || 1105, 2), Buffer.from("#" + String(e.state || "HY000")), Buffer.from(String(e.message), "utf8"));
    const unknown = (sql: string): Obj => ({ code: 1105, state: "CW001", message: `Not in the Ctrl+Why recording: ${sql.replace(/\s+/g, " ").slice(0, 160)}` });
    const define = (name: string, type: string): void => {
      const [t, flags = "0", charset = "45", length = "255", decimals = "0", ...table] = type.split(" ");
      const tab = table.join(" ");
      send(str("def"), str(""), str(tab), str(tab), str(name), str(name), Buffer.from([12]), int(Number(charset), 2), int(Number(length), 4), Buffer.from([codeOf(t)]), int(Number(flags), 2), Buffer.from([Number(decimals)]), int(0, 2));
    };
    const play = (sql: string, call: Call | undefined, bin: boolean): void => {
      if (!call) { if (/^\s*(?:SET|USE)\b/i.test(sql)) ok(); else fail(unknown(sql)); return; }
      if (/^\s*(?:BEGIN|START\s+TRANSACTION)/i.test(sql)) tx = true; else if (/^\s*(?:COMMIT|ROLLBACK)\s*;?\s*$/i.test(sql)) tx = false;
      const list = (Array.isArray(call.answer) ? call.answer : [call.answer]) as unknown as Result[];
      list.forEach((r, i) => {
        const more = i < list.length - 1;
        if (r.error) { fail(r.error); return; }
        if (!r.columns) { ok(r, more); return; }
        const types = r.types || r.columns.map(() => "var_string");
        send(size(r.columns.length));
        r.columns.forEach((c, k) => define(c, types[k]));
        end();
        for (const row of r.rows || []) {
          if (!bin) { send(...row.map((v) => (v === null ? Buffer.from([251]) : str(unpackText(v))))); continue; }
          const nulls = Buffer.alloc((row.length + 9) >> 3);
          row.forEach((v, k) => { if (v === null) nulls[(k + 2) >> 3] |= 1 << ((k + 2) & 7); });
          send(Buffer.from([0]), nulls, ...row.map((v, k) => (v === null ? Buffer.alloc(0) : binary(v, codeOf(types[k]), unsigned(types[k])))));
        }
        end(more);
      });
    };
    const up = new Packets((b, s) => {
      seq = s + 1;
      if (!authed) {
        if (b.length === 32 && b.readUInt32LE(0) & F.ssl) return;                                 // the same again follows, over TLS
        authed = true;
        ok();
        return;
      }
      const cmd = b[0];
      if (cmd === 3) { const sql = b.toString("utf8", 1); play(sql, stage.find(ctx, "mysql", sql, undefined), false); }
      else if (cmd === 0x16) {
        const sql = b.toString("utf8", 1), params = marks(sql), id = next++;
        stmts.set(id, latest = { sql, params });
        send(Buffer.from([0]), int(id, 4), int(0, 2), int(params, 2), Buffer.from([0]), int(0, 2));
        if (params) { for (let i = 0; i < params; i++) define("?", "var_string 128 63 0 0"); end(); }
      } else if (cmd === 0x17) {
        const n = b.readUInt32LE(1), st = n === 0xffffffff ? latest : stmts.get(n);
        if (!st) { fail(unknown("a statement that was never prepared")); return; }
        const x = bound(new Reader(b, 10), st.params, st.types, false);
        if (x.types.length) st.types = x.types;
        play(st.sql, stage.find(ctx, "mysql", st.sql, x.args.length ? x.args : undefined), true);
      } else if (cmd === 0x19) stmts.delete(b.readUInt32LE(1));
      else if (cmd === 1) stage.end();
      else if (cmd === 0x11) { ok(); }
      else if (cmd === 0x1b) end();
      else ok();
    });
    // The server speaks first.
    const salt = Buffer.from(randomBytes(20).map((x) => (x % 93) + 33));
    const caps = 0x81ffffff & ~F.deprecateEof & ~F.sessionTrack & ~0x20 & ~0x80 & ~0x100000 | F.pluginAuth;
    send(Buffer.from([10]), Buffer.from(String(hello.version || "8.0.36") + "\0"), int(4242, 4), salt.subarray(0, 8), Buffer.from([0]), int(caps & 0xffff, 2), Buffer.from([Number(hello.charset) || 45]), int(2, 2), int((caps >>> 16) & 0xffff, 2), Buffer.from([21]), Buffer.alloc(10), salt.subarray(8), Buffer.from([0]), Buffer.from("mysql_native_password\0"));
    return { client(b, c) { ctx = c; up.push(b); } };
  },
};

const codeOf = (type: string): number => { const t = type.split(" ")[0]; return CODES[t] ?? (Number(t) || 253); };
const unsigned = (type: string): boolean => (Number(type.split(" ")[1]) & 32) !== 0;
const plain = (n: number | bigint): Json => (typeof n === "bigint" ? String(n) : n);
