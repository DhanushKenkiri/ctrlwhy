// MongoDB: every command is a document, and so is every answer.
import * as zlib from "node:zlib";
import type { Json, Obj } from "../format";
import { decode, encode } from "./bson";
import { saltFor, serverSignature } from "./keys";
import { Bytes, type Actor, type Context, type Heard, type Listener, type Stage, type Wire } from "./wire";

const MSG = 2013, QUERY = 2004, REPLY = 1, COMPRESSED = 2012;
/** Sent along with every command, and different every time. */
const ENVELOPE = new Set(["lsid", "$clusterTime", "txnNumber", "$db", "apiVersion", "apiStrict", "apiDeprecationErrors", "maxTimeMS", "$readPreference"]);
const SETUP = /^(?:hello|ismaster|isMaster|saslStart|saslContinue|authenticate|logout|ping|buildInfo|buildinfo|endSessions|killCursors|connectionStatus|getParameter|hostInfo|serverStatus)\b/;

interface Message { id: number; doc: Obj; flags: number; code: number }

function read(b: Buffer): Message | null {
  let code = b.readInt32LE(12), body = b.subarray(16);
  const id = b.readInt32LE(4);
  if (code === COMPRESSED) {
    code = body.readInt32LE(0);
    const how = body[8], x = body.subarray(9);
    if (how === 0) body = x;
    else if (how === 2) body = zlib.inflateSync(x);
    else if (how === 3 && (zlib as unknown as Record<string, unknown>).zstdDecompressSync) body = (zlib as unknown as Record<string, (y: Buffer) => Buffer>).zstdDecompressSync(x);
    else throw new Error("compressed with snappy; leave compressors out of the connection string while recording");
  }
  if (code === QUERY) { const z = body.indexOf(0, 4); return { id, code, flags: 0, doc: decode(body, z + 9) }; }
  if (code === REPLY) return { id: b.readInt32LE(8), code, flags: 0, doc: body.length > 20 ? decode(body, 20) : {} };
  if (code !== MSG) return null;
  const flags = body.readUInt32LE(0), end = body.length - (flags & 1 ? 4 : 0);
  let doc: Obj = {};
  const more: Obj = {};
  for (let p = 4; p < end; ) {
    const kind = body[p++];
    if (kind === 0) { doc = decode(body, p); p += body.readInt32LE(p); continue; }
    const stop = p + body.readInt32LE(p), z = body.indexOf(0, p + 4), name = body.toString("utf8", p + 4, z), list: Json[] = [];
    for (p = z + 1; p < stop; p += body.readInt32LE(p)) list.push(decode(body, p));
    more[name] = list;
  }
  return { id, code, flags, doc: { ...doc, ...more } };
}

class Messages {
  private b = new Bytes();
  constructor(private each: (m: Message, raw: Buffer) => void) {}
  push(data: Buffer): void {
    this.b.push(data);
    while (this.b.length >= 16) {
      const n = this.b.buf.readInt32LE(0);
      if (n < 16 || this.b.length < n) return;
      const raw = Buffer.from(this.b.take(n));
      const m = read(raw);
      if (m) this.each(m, raw);
    }
  }
}

/** "find users" and everything it was given. */
function toAsk(doc: Obj): { ask: string; args?: Obj } {
  const [name] = Object.keys(doc);
  const on = doc[name];
  const args: Obj = {};
  for (const k of Object.keys(doc)) if (k !== name && !ENVELOPE.has(k)) args[k] = doc[k];
  if (name === "getMore") return { ask: `getMore ${String(doc.collection ?? "")}`, args: { cursor: on, ...args } };
  return { ask: typeof on === "string" ? `${name} ${on}` : name, args: Object.keys(args).length ? args : undefined };
}

const bare = (o: Obj): Obj => { const { $clusterTime: _c, operationTime: _o, ...rest } = o; return rest; };

export const mongodb: Wire = {
  name: "mongodb",
  ports: [27017, 27018, 27019],
  starts: (b) => b.length >= 16 && [MSG, QUERY, COMPRESSED].includes(b.readInt32LE(12)) && b.readInt32LE(0) >= 16 && b.readInt32LE(0) < 48_000_100,

  listen(heard: Heard): Listener {
    let ctx: Context, told = false;
    const waiting = new Map<number, { ctx: Context; ask: string; args?: Obj }>();
    const up = new Messages((m) => { if (!(m.flags & 2)) waiting.set(m.id, { ctx, ...toAsk(m.doc) }); });
    const down = new Messages((m, raw) => {
      const id = raw.readInt32LE(8), q = waiting.get(id);
      if (!q) return;
      waiting.delete(id);
      if (/^(?:hello|ismaster|isMaster)\b/.test(q.ask)) {
        if (told || !m.doc.maxWireVersion) return;
        told = true;
        const { speculativeAuthenticate: _s, topologyVersion: _t, localTime: _l, connectionId: _c, saslSupportedMechs: _m, ...hello } = bare(m.doc);
        heard.hello(hello);
      } else if (!SETUP.test(q.ask)) heard.call(q.ctx, { to: "mongodb", ask: q.ask, ...(q.args ? { with: q.args } : {}), answer: bare(m.doc) });
      else if (/^(?:ping|buildInfo|buildinfo|getParameter|hostInfo|serverStatus|connectionStatus)\b/.test(q.ask)) heard.call(undefined, { to: "mongodb", ask: q.ask, answer: bare(m.doc) });
    });
    return { client(b, c) { ctx = c; up.push(b); }, server(b) { down.push(b); }, close() { /* nothing left to say */ } };
  },

  act(stage: Stage): Actor {
    let ctx: Context, next = 1, scram: { hash: "sha1" | "sha256"; salt: string; first: string; server: string } | null = null;
    const known = (stage.hello as Obj | null) || {};
    const reply = (m: Message, doc: Obj): void => {
      const body = encode(doc);
      const head = Buffer.alloc(16);
      const old = m.code === QUERY;
      const rest = old ? Buffer.concat([Buffer.from([8, 0, 0, 0]), Buffer.alloc(12), Buffer.from([1, 0, 0, 0]), body]) : Buffer.concat([Buffer.alloc(5), body]);
      head.writeInt32LE(16 + rest.length, 0);
      head.writeInt32LE(next++, 4);
      head.writeInt32LE(m.id, 8);
      head.writeInt32LE(old ? REPLY : MSG, 12);
      stage.send(Buffer.concat([head, rest]));
    };
    const payload = (v: Json | undefined): string => Buffer.from(String(((v as Obj | undefined)?.$binary as Obj | undefined)?.base64 || ""), "base64").toString("utf8");
    const pack = (s: string): Json => ({ $binary: { base64: Buffer.from(s, "utf8").toString("base64"), subType: 0 } });
    const hello = (): Obj => {
      // A replica set of one: the server the app is talking to, under the name it calls it by.
      const set: Obj = known.setName ? { setName: known.setName, setVersion: known.setVersion ?? 1, hosts: [stage.host], primary: stage.host, me: stage.host, secondary: false } : {};
      return {
        ...(known.msg ? { msg: known.msg } : {}), helloOk: true, isWritablePrimary: true, ismaster: true, maxBsonObjectSize: 16777216, maxMessageSizeBytes: 48000000, maxWriteBatchSize: 100000,
        logicalSessionTimeoutMinutes: 30, minWireVersion: known.minWireVersion ?? 0, maxWireVersion: known.maxWireVersion ?? 21, readOnly: false, ...set, ok: 1,
      };
    };
    const up = new Messages((m) => {
      const quiet = (m.flags & 2) !== 0;                                                       // the app wants no answer
      const { ask, args } = toAsk(m.doc);
      const name = ask.split(" ")[0];
      if (/^(?:hello|isMaster|ismaster)$/.test(name)) { reply(m, hello()); return; }
      if (name === "saslStart") {
        const hash = m.doc.mechanism === "SCRAM-SHA-1" ? "sha1" : "sha256";
        const first = payload(m.doc.payload).replace(/^n,[^,]*,/, "");
        if (!/^SCRAM/.test(String(m.doc.mechanism))) { reply(m, { conversationId: 1, done: true, payload: pack(""), ok: 1 }); return; }
        const salt = saltFor(first.match(/n=([^,]*)/)?.[1] || "");
        const server = `r=${first.match(/r=([^,]*)/)?.[1]}ctrlwhy,s=${salt},i=4096`;
        scram = { hash, salt, first, server };
        reply(m, { conversationId: 1, done: false, payload: pack(server), ok: 1 });
        return;
      }
      if (name === "saslContinue") {
        const v = scram && serverSignature(scram.hash, scram.salt, `${scram.first},${scram.server},${payload(m.doc.payload).replace(/,p=.*$/, "")}`);
        reply(m, { conversationId: 1, done: true, payload: pack(v ? `v=${v}` : ""), ok: 1 });
        return;
      }
      const setup = SETUP.test(ask);
      const call = setup ? stage.peek(ctx, "mongodb", ask) : stage.find(ctx, "mongodb", ask, args);
      if (quiet) return;
      if (call) reply(m, call.answer as Obj);
      else if (setup) reply(m, { ok: 1 });
      else reply(m, { ok: 0, code: 8000, codeName: "CtrlWhy", errmsg: `Not in the Ctrl+Why recording: ${ask} ${JSON.stringify(args ?? {}).slice(0, 160)}` });
    });
    return { client(b, c) { ctx = c; up.push(b); } };
  },
};
