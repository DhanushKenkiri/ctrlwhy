// HTTP/1.1 calls the app makes to other services.
import { createHash } from "node:crypto";
import { STATUS_CODES } from "node:http";
import { packBody, unpackBody, type Answer, type Json, type Obj } from "../format";
import type { Actor, Context, Heard, Listener, Stage, Wire } from "./wire";

export interface Message { first: string; headers: Array<[string, string]>; body: Buffer }

/** Reads messages from one side of a connection. */
export class Reader {
  private buf: Buffer = Buffer.alloc(0);
  private msg: Message | null = null;
  private body: Buffer[] = [];
  private need = 0;                       // bytes of body still to come; -1 = chunked, -2 = until the connection closes
  private chunk = -1;                     // bytes left in this chunk; -1 = expecting a size line, -2 = trailers

  constructor(private response: boolean, private done: (m: Message) => void, private o: { started?: () => void; noBody?: () => boolean; upgraded?: () => void } = {}) {}

  push(b: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b;
    while (this.step());
  }

  close(): void { if (this.msg && this.need === -2) this.finish(); }

  private step(): boolean {
    if (!this.msg) {
      while (this.buf.length && (this.buf[0] === 13 || this.buf[0] === 10)) this.buf = this.buf.subarray(1);
      if (!this.buf.length) return false;
      const end = this.buf.indexOf("\r\n\r\n");
      if (end < 0) return false;
      const lines = this.buf.toString("latin1", 0, end).split("\r\n");
      this.buf = this.buf.subarray(end + 4);
      const msg: Message = { first: lines[0], headers: [], body: Buffer.alloc(0) };
      for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) msg.headers.push([l.slice(0, i).toLowerCase(), l.slice(i + 1).trim()]); }
      const status = this.response ? Number(msg.first.split(" ")[1]) : 0;
      if (status === 101) { this.o.upgraded?.(); this.buf = Buffer.alloc(0); return false; }
      if (status >= 100 && status < 200) return true;
      this.msg = msg;
      this.body = [];
      this.o.started?.();
      const h = (k: string): string | undefined => msg.headers.find(([n]) => n === k)?.[1];
      const len = h("content-length");
      if (this.response && (this.o.noBody?.() || status === 204 || status === 304)) this.need = 0;
      else if (/chunked/i.test(h("transfer-encoding") || "")) { this.need = -1; this.chunk = -1; }
      else if (len !== undefined) this.need = Number(len) || 0;
      else this.need = this.response ? -2 : 0;
      if (this.need === 0) this.finish();
      return true;
    }
    if (!this.buf.length) return false;
    if (this.need === -2) { this.body.push(this.buf); this.buf = Buffer.alloc(0); return false; }
    if (this.need > 0) {
      const part = this.buf.subarray(0, this.need);
      this.buf = this.buf.subarray(part.length);
      this.body.push(part);
      this.need -= part.length;
      if (this.need === 0) this.finish();
      return true;
    }
    if (this.chunk > 0) {
      const part = this.buf.subarray(0, this.chunk);
      this.buf = this.buf.subarray(part.length);
      this.body.push(part);
      this.chunk -= part.length;
      if (this.chunk === 0) this.chunk = -3;
      return true;
    }
    const nl = this.buf.indexOf("\r\n");
    if (nl < 0) return false;
    const line = this.buf.toString("latin1", 0, nl);
    this.buf = this.buf.subarray(nl + 2);
    if (this.chunk === -3) this.chunk = -1;                                  // the empty line after a chunk
    else if (this.chunk === -2) { if (!line) this.finish(); }                // trailers, then an empty line
    else { this.chunk = parseInt(line, 16) || 0; if (this.chunk === 0) this.chunk = -2; }
    return true;
  }

  private finish(): void {
    const m = this.msg!;
    m.body = this.body.length === 1 ? this.body[0] : Buffer.concat(this.body);
    this.msg = null;
    this.body = [];
    this.done(m);
  }
}

const SECRET_NAME = /(?:^|[_.-])(?:api_?key|key|token|secret|sig|signature|password|passwd|auth|access_?key|client_secret)$/i;
const SECRET_FIELD = /^(?:access|refresh|id|session|auth|bearer)_?token$|secret|password|passwd|private_?key|^api_?key$/i;
const KNOWN_KEYS = /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{10,}|\bsk-[\w-]{20,}|\bAIza[\w-]{30,}/g;

/** A stand-in for a secret: always the same for the same secret, and useless to anyone. */
export const hide = (s: string): string => {
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(s)) { const p = s.split("."); return `${p[0]}.${p[1]}.${"x".repeat(p[2].length)}`; }
  return "hidden-" + createHash("sha256").update("ctrlwhy:" + s).digest("hex").slice(0, 10);
};

export function hideInUrl(url: string): string {
  const q = url.indexOf("?");
  if (q < 0) return url;
  return url.slice(0, q + 1) + url.slice(q + 1).split("&").map((p) => {
    const i = p.indexOf("=");
    return i > 0 && SECRET_NAME.test(decode(p.slice(0, i))) && !p.slice(i + 1).startsWith("hidden-") ? `${p.slice(0, i)}=${hide(p.slice(i + 1))}` : p;
  }).join("&");
}

/** Secrets of other services never reach the recording: the app does not need the real ones when nobody real answers. */
export function hideInBody<T extends Json | undefined>(v: T): T {
  if (typeof v === "string") return v.replace(KNOWN_KEYS, hide) as T;
  if (Array.isArray(v)) return v.map((x) => hideInBody(x)) as unknown as T;
  if (v && typeof v === "object") {
    const o: Obj = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "$text" && typeof x === "string" && /^[\w.%+-]+=[^\s]*$/.test(x)) o[k] = hideInUrl("?" + x).slice(1);
      else o[k] = typeof x === "string" && SECRET_FIELD.test(k) && x && !x.startsWith("hidden-") ? hide(x) : hideInBody(x as Json);
    }
    return o as unknown as T;
  }
  return v;
}

const decode = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
const DROP = new Set(["date", "connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "set-cookie", "alt-svc", "nel", "report-to", "strict-transport-security", "via", "cf-ray"]);

/** The same whichever version of HTTP it went over, so a recording made with one can be replayed with the other. */
export const askOf = (method: string, url: string, body: Buffer, type = "", encoding = ""): { ask: string; args?: Json } => ({ ask: `${method} ${hideInUrl(url)}`, args: hideInBody(packBody(body, type, encoding)) });

export function answerOf(status: number, all: Iterable<[string, string]>, body: Buffer, reason = ""): Answer {
  const headers: Obj = {};
  let encoding = "";
  for (const [k, v] of all) {
    if (k === "content-encoding") encoding = v;
    if (!DROP.has(k)) headers[k] = hideInBody(k in headers ? `${String(headers[k])}, ${v}` : v);
  }
  return { status, ...(reason && reason !== STATUS_CODES[status] ? { reason } : {}), headers, body: hideInBody(packBody(body, String(headers["content-type"] || ""), encoding)) };
}

function toAsk(m: Message, host: string, secure: boolean): { ask: string; args?: Json } {
  const [method, target] = m.first.split(" ");
  const h = (k: string): string => m.headers.find(([n]) => n === k)?.[1] || "";
  const url = /^https?:\/\//i.test(target) ? target : `${secure ? "https" : "http"}://${h("host") || host}${target}`;
  return askOf(method, url, m.body, h("content-type"), h("content-encoding"));
}

export const NOWHERE = "This call is not in the Ctrl+Why recording.";

export const http: Wire = {
  name: "http",
  ports: [80, 443, 8080],
  starts: (b) => /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+ HTTP\/1\.[01]\r?\n/.test(b.toString("latin1", 0, Math.min(b.length, 8192))) || /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+$/.test(b.toString("latin1", 0, 2048)),

  listen(heard: Heard, host: string, secure: boolean): Listener {
    const waiting: Array<{ ctx: Context; ask: string; args?: Json; head: boolean }> = [];
    let ctx: Context;
    let latest: Context;
    const from = new Reader(false, (m) => { const a = toAsk(m, host, secure); waiting.push({ ctx, ...a, head: m.first.startsWith("HEAD ") }); }, { started: () => { ctx = latest; } });
    const to = new Reader(true, (m) => {
      const q = waiting.shift();
      if (!q) return;
      const [, status, reason] = m.first.match(/^\S+ (\d+) ?(.*)$/) || [];
      const answer = answerOf(Number(status), m.headers, m.body, reason);
      heard.call(q.ctx, { to: "http", ask: q.ask, with: q.args, answer: answer as unknown as Json });
    }, { noBody: () => Boolean(waiting[0]?.head), upgraded: () => heard.cannot("WebSocket") });
    return {
      client(b, c) { latest = c; from.push(b); },
      server(b) { to.push(b); },
      close() { to.close(); },
    };
  },

  act(stage: Stage): Actor {
    let latest: Context;
    const from = new Reader(false, (m) => {
      const { ask, args } = toAsk(m, stage.host, stage.secure);
      const call = stage.find(latest, "http", ask, args);
      const a = call?.answer as unknown as Answer | undefined;
      const body = a ? unpackBody(a.body) : Buffer.from(NOWHERE);
      const status = a?.status ?? 501;
      let head = `HTTP/1.1 ${status} ${a ? a.reason ?? STATUS_CODES[status] ?? "" : "Not recorded"}\r\n`;
      for (const [k, v] of Object.entries(a?.headers || {})) for (const x of Array.isArray(v) ? v : [v]) head += `${k}: ${String(x)}\r\n`;
      const bare = status === 204 || status === 304;
      if (!bare) head += `content-length: ${body.length}\r\n`;
      stage.send(Buffer.concat([Buffer.from(head + "\r\n", "latin1"), m.first.startsWith("HEAD ") || bare ? Buffer.alloc(0) : body]));
    });
    return { client(b, c) { latest = c; from.push(b); } };
  },
};
