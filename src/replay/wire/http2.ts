// HTTP/2 and gRPC. Node reads these connections outside of JavaScript, so there are no bytes to listen to: what the app
// asks is heard where it asks, at http2.connect(). fetch (since Node 26), gRPC and the clients of AWS and Google all go there.
// While replaying, a real HTTP/2 server sits at the other end of the socket that is connected to nobody.
import * as zlib from "node:zlib";
import { Duplex } from "node:stream";
import type * as H2 from "node:http2";
import { packBody, unpackBody, type Answer, type Call, type Json, type Obj } from "../format";
import { packMessage, unpackMessage } from "../protobuf";
import { answerOf, askOf, hideInBody, NOWHERE } from "./http";
import type { Actor, Context, Listener, Stage, Wire } from "./wire";

const h2 = require("node:http2") as typeof H2;
const createServer = h2.createServer.bind(h2), connect = h2.connect.bind(h2);
type Headers = H2.IncomingHttpHeaders & Record<string, string | string[] | number | undefined>;
type Fn = (...a: unknown[]) => unknown;

/** `body`: the messages, one or a list. `open`: it never came to an end, and the app went on without that. `reset`: it was cut off. */
interface Told { status?: number; message?: string; http?: number; headers?: Obj; body?: Json; trailers?: Obj; open?: boolean; reset?: number }

const isGrpc = (type: unknown): boolean => /^application\/grpc(?:$|[+;])/.test(String(type || ""));
const OWN = /^:|^(?:content-type|content-length|date|server|te|user-agent|grpc-(?:status|message|encoding|accept-encoding|timeout))$|^(?:connection|keep-alive|transfer-encoding|upgrade|proxy-connection|http2-settings)$/;
const extra = (h: Headers | undefined): Obj | undefined => {
  const o = Object.entries(h || {}).filter(([k, v]) => v !== undefined && !OWN.test(k));
  return o.length ? hideInBody(Object.fromEntries(o.map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)]))) : undefined;
};
const words = (s: string, f: (x: string) => string): string => { try { return f(s); } catch { return s; } };

/** What came in, cut into messages. Each one has a byte that says whether it is compressed, and its length. */
function messages(b: Buffer, encoding: unknown, own = false): Json[] {
  const out: Json[] = [], hidden = own ? (x: Json): Json => x : hideInBody;
  for (let at = 0; at + 5 <= b.length; ) {
    const n = b.readUInt32BE(at + 1), m = b.subarray(at + 5, at + 5 + n);
    if (m.length < n) break;
    out.push(hidden(packMessage(b[at] && encoding === "gzip" ? zlib.gunzipSync(m) : b[at] && encoding === "deflate" ? zlib.inflateSync(m) : m)));
    at += 5 + n;
  }
  return out;
}
const some = (list: Json[]): { body?: Json } => (list.length ? { body: list.length > 1 ? list : list[0] } : {});
const framed = (v: Json | undefined): Buffer => Buffer.concat((v === undefined ? [] : Array.isArray(v) ? v : [v]).flatMap((m) => {
  const b = unpackMessage(m), head = Buffer.alloc(5);
  head.writeUInt32BE(b.length, 1);
  return [head, b];
}));
/** "helloworld.Greeter/SayHello" */
const method = (path: unknown): string => String(path || "").replace(/^\//, "");

// ---------------------------------------------------------------- while recording

/** `who`: the request that asks. `to`: where the connection goes. */
export interface Ears { who(): unknown; call(who: unknown, call: Call, session: H2.ClientHttp2Session): void; opened(session: H2.ClientHttp2Session): void; cannot(what: string): void }

function patch(make: (session: H2.ClientHttp2Session) => void): void {
  const real = h2.connect as unknown as Fn;
  const mine = function (this: unknown, ...a: unknown[]): unknown { const s = real.apply(this, a) as H2.ClientHttp2Session; make(s); return s; };
  for (const k of Object.getOwnPropertySymbols(real)) Object.defineProperty(mine, k, Object.getOwnPropertyDescriptor(real, k)!);
  (h2 as unknown as { connect: unknown }).connect = mine;
}

export function hearHttp2(o: Ears): void {
  patch((session) => {
    session.once("connect", () => o.opened(session));
    const request = session.request as Fn;
    session.request = function (this: unknown, ...a: unknown[]) {
      const who = o.who(), stream = request.apply(this, a) as H2.ClientHttp2Stream;
      try { hear(stream, session, (c) => o.call(who, c, session), o.cannot); } catch { /* reading along must never hurt the app */ }
      return stream;
    } as typeof session.request;
  });
}

function hear(stream: H2.ClientHttp2Stream, session: H2.ClientHttp2Session, tell: (c: Call) => void, cannot: (what: string) => void): void {
  const sent: Buffer[] = [], got: Buffer[] = [];
  let head: Headers | undefined, trailers: Headers | undefined, done = false, ended = false, left = false, talks = false;
  let quiet: NodeJS.Timeout | undefined;
  const asked = (): Headers => (stream.sentHeaders || {}) as Headers;
  const grpc = (): boolean => isGrpc(asked()["content-type"]);
  const finish = (how: { open?: boolean; reset?: number } = {}): void => {
    if (done) return;
    done = true;
    clearTimeout(quiet);
    const h = asked(), path = String(h[":path"] || "/"), body = Buffer.concat(sent), all = Buffer.concat(got);
    if (h[":method"] === "CONNECT") { cannot("WebSocket"); return; }
    if (talks) { cannot(`a gRPC call that talks in both directions (${method(path)})`); return; }
    if (!grpc()) {
      if (!head || how.reset) return;
      const list = Object.entries(head).filter((x): x is [string, string] => !x[0].startsWith(":") && x[1] !== undefined).flatMap(([k, v]): Array<[string, string]> => (Array.isArray(v) ? (v as string[]).map((x) => [k, x]) : [[k, String(v)]]));
      tell({ to: "http", ...withArgs(askOf(String(h[":method"] || "GET"), `${String(h[":scheme"] || "https")}://${String(h[":authority"] || h.host || "")}${path}`, body, String(h["content-type"] || ""), String(h["content-encoding"] || ""))), answer: answerOf(Number(head[":status"]), list, all) as unknown as Json });
      return;
    }
    const end = trailers?.["grpc-status"] !== undefined ? trailers : head, status = end?.["grpc-status"];
    const answer: Told = {
      ...(status === undefined ? {} : { status: Number(status) }), ...(end?.["grpc-message"] ? { message: words(String(end["grpc-message"]), decodeURIComponent) } : {}),
      ...(head && head[":status"] !== 200 ? { http: Number(head[":status"]) } : {}), ...how,
      ...some(messages(all, head?.["grpc-encoding"])), ...opt("headers", end === head ? undefined : extra(head)), ...opt("trailers", extra(end)),
    };
    const args = some(messages(body, h["grpc-encoding"])).body;
    tell({ to: "grpc", ask: method(path), ...(args === undefined ? {} : { with: args }), answer: answer as unknown as Json });
  };
  const over = (how?: { open?: boolean; reset?: number }): void => { try { finish(how); } catch (e) { cannot(`an answer over HTTP/2 (${(e as Error).message})`); } };

  const { push, write, end, close, emit } = stream as unknown as Record<string, Fn>;
  const keep = (c: unknown, enc: unknown): void => {
    if (got.length && grpc() && c) talks = true;
    if (typeof c === "string") sent.push(Buffer.from(c, typeof enc === "string" ? enc as BufferEncoding : "utf8")); else if (c instanceof Uint8Array) sent.push(Buffer.from(c));
  };
  Object.assign(stream, {
    write(this: unknown, ...a: unknown[]) { keep(a[0], a[1]); return write.apply(this, a); },
    end(this: unknown, ...a: unknown[]) { if (!ended) { ended = true; if (typeof a[0] !== "function") keep(a[0], a[1]); } return end.apply(this, a); },
    close(this: unknown, ...a: unknown[]) { left = true; return close.apply(this, a); },
    push(this: unknown, c: unknown, ...a: unknown[]) {
      if (c) got.push(typeof c === "string" ? Buffer.from(c) : Buffer.from(c as Buffer));
      else setImmediate(over);           // the headers and trailers are told to the app a moment after the end
      // What stays open is a subscription. What it said so far is what the app worked with.
      if (c && grpc()) { clearTimeout(quiet); quiet = setTimeout(() => { if (!ended) talks = true; over({ open: true }); }, 1000); quiet.unref(); }
      return push.call(this, c, ...a);
    },
    emit(this: unknown, ...a: unknown[]) {
      const [event, h] = a as [string, Headers];
      // A copy, because undici empties the original. And it is told before the app hears of it, and answers.
      if (event === "response") { head = { ...h }; if (grpc() && head["grpc-status"] !== undefined) over(); }
      else if (event === "trailers") { trailers = { ...h }; if (grpc()) over(); }
      else if (event === "end" && !grpc()) over();
      else if (event === "close") {
        const code = stream.rstCode || 0;
        // Cut off by the other side, or given up by the app after it had waited. Without a connection there is nothing to tell.
        if (!session.connecting && asked()[":path"]) over(code && !left && code !== h2.constants.NGHTTP2_CANCEL ? { reset: code } : code ? { open: true } : undefined);
      }
      return emit.apply(this, a);
    },
  });
}
const withArgs = (x: { ask: string; args?: Json }): { ask: string; with?: Json } => ({ ask: x.ask, ...(x.args === undefined ? {} : { with: x.args }) });
const opt = (k: string, v: Json | undefined): Obj => (v === undefined ? {} : { [k]: v });

// ---------------------------------------------------------------- requests that come in

export type Server = H2.Http2Server | H2.Http2SecureServer;
/** Every HTTP/2 server of the app, from the moment it is made. */
export function watchServers(emit: (server: Server, real: Fn, args: unknown[]) => unknown): void {
  for (const name of ["createServer", "createSecureServer"] as const) {
    const make = h2[name] as unknown as Fn;
    (h2 as unknown as Record<string, unknown>)[name] = function (this: unknown, ...a: unknown[]) {
      const s = make.apply(this, a) as Server, real = s.emit as unknown as Fn;
      s.emit = function (this: Server, ...args: unknown[]) { return emit(this, real, args); } as typeof s.emit;
      return s;
    };
  }
}

export interface Came { request: string; headers: Obj; body?: Json; answer: Answer }
/** Reads along on both sides of one request, and tells when it is over. Undefined: it was cut off. */
export function hearRequest(stream: H2.ServerHttp2Stream, h: Headers, done: (x: Came | undefined) => void): void {
  const got: Buffer[] = [], sent: Buffer[] = [], grpc = isGrpc(h["content-type"]);
  let trailers: Headers = {};
  const { push, write, end, sendTrailers } = stream as unknown as Record<string, Fn>;
  const keep = (c: unknown, enc: unknown): void => { if (typeof c === "string") sent.push(Buffer.from(c, typeof enc === "string" ? enc as BufferEncoding : "utf8")); else if (c instanceof Uint8Array) sent.push(Buffer.from(c)); };
  let ended = false;
  Object.assign(stream, {
    push(this: unknown, c: unknown, ...a: unknown[]) { if (c) got.push(Buffer.from(c as Buffer)); return push.call(this, c, ...a); },
    write(this: unknown, ...a: unknown[]) { keep(a[0], a[1]); return write.apply(this, a); },
    end(this: unknown, ...a: unknown[]) { if (!ended) { ended = true; keep(a[0], a[1]); } return end.apply(this, a); },
    sendTrailers(this: unknown, ...a: unknown[]) { trailers = a[0] as Headers; return sendTrailers.apply(this, a); },
  });
  stream.once("close", () => {
    const out = stream.sentHeaders as Headers | undefined, all: Obj = {};
    if (stream.rstCode || !out) { done(undefined); return; }
    for (const [k, v] of [...Object.entries(out), ...Object.entries(trailers)]) if (v !== undefined && !k.startsWith(":")) all[k.toLowerCase()] = Array.isArray(v) ? k.toLowerCase() === "set-cookie" ? v : v.join(", ") : String(v);
    const { ":method": method, ":path": path, ":authority": host, ":scheme": _s, "content-length": _l, ...head } = h;
    done({
      request: `${String(method)} ${String(path)}`, headers: { ...(host ? { host } : {}), ...head as Obj },
      ...opt("body", grpc ? some(messages(Buffer.concat(got), h["grpc-encoding"], true)).body : packBody(Buffer.concat(got), String(h["content-type"] || ""))),
      answer: { status: Number(out[":status"] ?? 200), headers: all, ...opt("body", grpc ? some(messages(Buffer.concat(sent), all["grpc-encoding"], true)).body : packBody(Buffer.concat(sent), String(all["content-type"] || ""), String(all["content-encoding"] || ""))) },
    });
  });
}

/** Sends a recorded request again. What the app answers is heard on its own side. */
export function send2(socket: () => Duplex, secure: boolean, request: string, headers: Obj, body: Json | undefined, failed: (e?: Error) => void): void {
  const [method, path] = request.split(/ ([\s\S]*)/), { host, connection: _c, "content-length": _l, "transfer-encoding": _t, "grpc-encoding": _g, ...head } = headers;
  const session = connect(`${secure ? "https" : "http"}://${String(host || "localhost")}`, { createConnection: socket });
  session.on("error", failed);
  const out = isGrpc(head["content-type"]) ? framed(body) : unpackBody(body);
  const q = session.request({ ":method": method, ":path": path, ...head as Record<string, string> }, { endStream: !out.length });
  q.on("error", failed).on("close", () => { session.close(); setTimeout(failed, 50); }).resume();
  if (out.length) q.end(out);
}

// ---------------------------------------------------------------- while replaying

const FROM = "x-ctrlwhy-from";
const asking = new Map<string, Context>();
let count = 0;

/** All requests share one connection, so each one carries a note that says who asked. */
export function markHttp2(who: () => Context): void {
  patch((session) => {
    const request = session.request as Fn;
    session.request = function (this: unknown, ...a: unknown[]) {
      const id = String(++count), h = a[0];
      asking.set(id, who());
      a[0] = Array.isArray(h) ? [...h, FROM, id] : { ...h as object, [FROM]: id };
      return request.apply(this, a);
    } as typeof session.request;
  });
}

function answer(stage: Stage, stream: H2.ServerHttp2Stream, h: Headers, body: Buffer): void {
  const id = String(h[FROM] || ""), ctx = asking.get(id);
  asking.delete(id);
  if (!isGrpc(h["content-type"])) {
    const verb = String(h[":method"]);
    const { ask, args } = askOf(verb, `${stage.secure ? "https" : "http"}://${String(h[":authority"] || h.host || stage.host)}${String(h[":path"])}`, body, String(h["content-type"] || ""), String(h["content-encoding"] || ""));
    const a = stage.find(ctx, "http", ask, args)?.answer as unknown as Answer | undefined;
    const out = a ? unpackBody(a.body) : Buffer.from(NOWHERE), status = a?.status ?? 501, bare = verb === "HEAD" || status === 204 || status === 304;
    const head = Object.fromEntries(Object.entries(a?.headers || {}).filter(([k]) => !/^(?::.*|connection|keep-alive|transfer-encoding|upgrade|proxy-connection|http2-settings)$/.test(k)));
    stream.respond({ ":status": status, ...head as Record<string, string>, ...(status === 204 || status === 304 ? {} : { "content-length": out.length }) }, { endStream: bare || !out.length });
    if (!bare && out.length) stream.end(out);
    return;
  }
  const args = some(messages(body, h["grpc-encoding"])).body;
  const a = (stage.find(ctx, "grpc", method(h[":path"]), args)?.answer || { status: 12, message: NOWHERE }) as Told;
  const out = framed(a.body);
  const end = { ...(a.status === undefined ? {} : { "grpc-status": String(a.status) }), ...(a.message ? { "grpc-message": encodeURI(a.message) } : {}), ...a.trailers as Record<string, string> };
  const head = { ":status": a.http ?? 200, "content-type": a.http ? "text/plain" : String(h["content-type"]), ...a.headers as Record<string, string> };
  if (a.reset) { if (out.length) { stream.respond(head); stream.write(out); } setImmediate(() => stream.close(a.reset)); return; }
  if (a.open) { if (out.length) { stream.respond(head); stream.write(out); } return; }
  if (!out.length) { stream.respond({ ...head, ...end }, { endStream: true }); return; }
  stream.respond(head, { waitForTrailers: true });
  stream.once("wantTrailers", () => stream.sendTrailers(end));
  stream.end(out);
}

export const http2: Wire = {
  name: "http2",
  ports: [],
  starts: (b) => b.toString("latin1", 0, 14) === "PRI * HTTP/2.0",
  listen: (): Listener => ({ client() { /* heard at http2.connect() */ }, server() {}, close() {} }),

  act(stage: Stage): Actor {
    const wire = new Duplex({ read() { /* it arrives by itself */ }, write(b: Buffer, _enc, cb) { stage.send(Buffer.from(b)); cb(); } });
    wire.on("error", () => {});
    const server = createServer();
    for (const e of ["sessionError", "error"]) server.on(e, () => {});
    server.on("stream", (stream, h) => {
      const got: Buffer[] = [];
      stream.on("error", () => {});
      stream.on("data", (b: Buffer) => got.push(b)).on("end", () => {
        try { answer(stage, stream, h as Headers, Buffer.concat(got)); } catch (e) { if (process.env.CTRLWHY_DEBUG) console.error(e); stream.close(h2.constants.NGHTTP2_INTERNAL_ERROR); }
      });
    });
    server.emit("connection", wire);
    return { client(b) { wire.push(b); } };
  },
};
