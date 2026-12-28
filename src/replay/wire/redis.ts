// Redis (and Valkey, KeyDB, Dragonfly): RESP2 and RESP3.
import { packText, unpackText, type Json, type Obj } from "../format";
import { Bytes, type Actor, type Context, type Heard, type Listener, type Stage, type Wire } from "./wire";

/** Reads one value at `p`; null when it isn't all there yet. */
export function read(b: Buffer, p: number): { v: Json; next: number; push?: boolean } | null {
  const nl = b.indexOf("\r\n", p);
  if (nl < 0) return null;
  const line = b.toString("utf8", p + 1, nl);
  const next = nl + 2;
  switch (b[p]) {
    case 43: return { v: { ok: line }, next };                                                  // +OK
    case 45: return { v: { error: line }, next };                                               // -ERR
    case 58: { const n = Number(line); return { v: Number.isSafeInteger(n) ? n : { int: line }, next }; }  // :1
    case 95: return { v: null, next };                                                          // _
    case 35: return { v: line === "t", next };                                                  // #t
    case 44: return { v: { double: line }, next };                                              // ,1.5
    case 40: return { v: { big: line }, next };                                                 // (123
    case 36: case 61: case 33: {                                                                // $5 =15 !21
      const n = Number(line);
      if (n < 0) return { v: null, next };
      if (b.length < next + n + 2) return null;
      const body = b.subarray(next, next + n);
      return { v: b[p] === 36 ? packText(body) : b[p] === 61 ? { verbatim: body.toString("utf8") } : { error: body.toString("utf8") }, next: next + n + 2 };
    }
    case 42: case 126: case 62: case 37: case 124: {                                            // *2 ~2 >2 %1 |1
      const n = Number(line);
      if (n < 0) return { v: { none: true }, next };
      const items: Json[] = [];
      let q = next;
      const count = b[p] === 37 || b[p] === 124 ? n * 2 : n;
      for (let i = 0; i < count; i++) {
        if (q >= b.length) return null;
        const r = read(b, q);
        if (!r) return null;
        items.push(r.v);
        q = r.next;
      }
      if (b[p] === 124) return read(b, q);                                                      // attributes come before the value they describe
      return { v: b[p] === 37 ? { map: items } : b[p] === 126 ? { set: items } : items, next: q, push: b[p] === 62 };
    }
    default: return { v: { error: "unreadable" }, next: b.length };
  }
}

export function write(v: Json): Buffer {
  const line = (s: string): Buffer => Buffer.from(s + "\r\n", "utf8");
  if (v === null) return line("$-1");
  if (typeof v === "number") return line(`:${v}`);
  if (typeof v === "boolean") return line(v ? "#t" : "#f");
  if (Array.isArray(v)) return Buffer.concat([line(`*${v.length}`), ...v.map(write)]);
  if (typeof v === "object") {
    const o = v as Obj;
    if ("ok" in o) return line(`+${o.ok}`);
    if ("error" in o) return line(`-${o.error}`);
    if ("int" in o) return line(`:${o.int}`);
    if ("double" in o) return line(`,${o.double}`);
    if ("big" in o) return line(`(${o.big}`);
    if ("none" in o) return line("*-1");
    if ("verbatim" in o) { const s = Buffer.from(String(o.verbatim)); return Buffer.concat([line(`=${s.length}`), s, line("")]); }
    if ("map" in o) { const a = o.map as Json[]; return Buffer.concat([line(`%${a.length / 2}`), ...a.map(write)]); }
    if ("set" in o) { const a = o.set as Json[]; return Buffer.concat([line(`~${a.length}`), ...a.map(write)]); }
  }
  const s = unpackText(v);
  return Buffer.concat([line(`$${s.length}`), s, line("")]);
}

const BLOCKS = /^(?:BLPOP|BRPOP|BLMOVE|BRPOPLPUSH|BZPOPMIN|BZPOPMAX|BLMPOP|BZMPOP|WAIT|XREAD(?:GROUP)?\b.*\bBLOCK\b)/i;
const LISTENS = /^(?:P|S)?SUBSCRIBE\b/i;
const SETUP = /^(?:AUTH|HELLO|CLIENT|INFO|SELECT|COMMAND|READONLY|PING|QUIT|CLUSTER|SENTINEL|ROLE|CONFIG GET)\b/i;

function toAsk(v: Json): { ask: string; args?: Json } {
  const a = Array.isArray(v) ? v : [];
  const name = typeof a[0] === "string" ? a[0].toUpperCase() : "?";
  const args = a.slice(1);
  if (name === "AUTH" || (name === "HELLO" && args.length > 1)) return { ask: name };               // a password never reaches the file
  if ((name === "CLIENT" || name === "CONFIG" || name === "COMMAND" || name === "SCRIPT" || name === "CLUSTER") && typeof args[0] === "string") return { ask: `${name} ${args[0].toUpperCase()}`, args: args.slice(1) };
  return { ask: name, args: args.length ? args : undefined };
}

const full = (q: { ask: string; args?: Json }): string => [q.ask, ...(Array.isArray(q.args) ? q.args.map((x) => String(x)) : [])].join(" ");

export const redis: Wire = {
  name: "redis",
  ports: [6379, 6380],
  starts: (b) => /^\*\d+\r\n\$\d+\r\n/.test(b.toString("latin1", 0, 32)),

  listen(heard: Heard): Listener {
    const up = new Bytes(), down = new Bytes();
    const waiting: Array<{ ctx: Context; ask: string; args?: Json }> = [];
    let listening = false;
    return {
      client(b, ctx) {
        up.push(b);
        for (let r; up.length && (r = read(up.buf, 0)); up.take(r.next)) {
          const q = toAsk(r.v);
          if (LISTENS.test(q.ask)) { listening = true; continue; }
          waiting.push({ ctx, ...q });
        }
      },
      server(b) {
        down.push(b);
        for (let r; down.length && (r = read(down.buf, 0)); down.take(r.next)) {
          if (r.push || (listening && !waiting.length)) continue;
          const q = waiting.shift();
          if (q) heard.call(SETUP.test(full(q)) ? undefined : q.ctx, { to: "redis", ask: q.ask, with: q.args, answer: r.v });
        }
      },
      close() { /* nothing left to say */ },
    };
  },

  act(stage: Stage): Actor {
    const up = new Bytes();
    return {
      client(b, ctx) {
        up.push(b);
        for (let r; up.length && (r = read(up.buf, 0)); up.take(r.next)) {
          const q = toAsk(r.v);
          const line = full(q);
          if (LISTENS.test(line)) {                                                              // subscribed, and nobody ever publishes
            (Array.isArray(q.args) ? q.args : []).forEach((c, i) => stage.send(write([q.ask.toLowerCase(), c, i + 1])));
            continue;
          }
          const setup = SETUP.test(line);
          const call = setup ? stage.peek(ctx, "redis", q.ask) : stage.find(ctx, "redis", q.ask, q.args);
          if (call) stage.send(write(call.answer));
          else if (BLOCKS.test(line)) continue;                                                  // waits for work that never comes
          else if (setup) stage.send(write(/^PING/i.test(line) ? { ok: "PONG" } : /^INFO/i.test(line) ? "redis_version:7.0.0\r\nloading:0\r\n" : /^HELLO/i.test(line) ? { error: "ERR unknown command 'HELLO'" } : { ok: "OK" }));
          else stage.send(write({ error: "ERR this command is not in the Ctrl+Why recording" }));
        }
      },
    };
  },
};
