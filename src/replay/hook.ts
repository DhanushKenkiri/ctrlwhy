// Runs inside the app, loaded with `node --require` before any of its own code. While recording it listens to the
// requests that come in and to every connection that goes out. While replaying it answers those connections itself,
// so there is no database, no network and no waiting. Nothing in the app's code changes.
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import * as fs from "node:fs";
import * as nodeHttp from "node:http";
import type * as H2 from "node:http2";
import * as https from "node:https";
import * as net from "node:net";
import * as path from "node:path";
import { calmDown } from "./calm";
import { packBody, unpackBody, type Answer, type App, type Call, type Json, type Obj, type Recording } from "./format";
import { Finder, given, setsUp, type Asked, type Seen } from "./find";
import { clean, Pairs, Same, type Difference } from "./same";
import type { Trouble } from "./trouble";
import { WIRES } from "./wire/all";
import { hearHttp2, hearRequest, markHttp2, send2, watchServers } from "./wire/http2";
import { notTheApp, watchNames } from "./names";
import { DEV, ofNext } from "./next";
import { watchPrisma } from "./prisma";
import { hide } from "./settings";
import { watchSqlite } from "./sqlite";
import { watchKeys } from "./wire/keys";
import type { Actor, Context, Listener, Stage, Wire } from "./wire/wire";

export interface Result {
  t: "result"; n: number; answer: Answer | null; differs: Difference[]; seen: Seen; ms: number; error?: string;
  /** What to write down if this is the right answer from now on, with the recording's own ids and times in it. */
  keep?: { answer: Answer; asks: Asked[] };
  /** What the app printed meanwhile. The command line turns it into `trouble`. */
  said?: string;
  trouble?: Trouble;
}

// The object the app gets from require("tls"), not a copy of it: its connect() is replaced below.
const tls = require("node:tls") as typeof import("node:tls");
const { syncBuiltinESMExports } = require("node:module") as { syncBuiltinESMExports(): void };

const mode = process.env.CTRLWHY_HOOK as "record" | "replay" | undefined;
const out = process.env.CTRLWHY_OUT || "";
const HEADER = "x-ctrlwhy-request";

interface Ctx { n: number; at: number; shift: number; finder?: Finder; done?: boolean }

const flights = new AsyncLocalStorage<Ctx>();
const realNow = Date.now.bind(Date);
const realConnect = net.Socket.prototype.connect;
const realTls = tls.connect;

// ---------------------------------------------------------------- telling the command line

let queue: string[] | null = [];
function say(o: object): void {
  const line = JSON.stringify(o) + "\n";
  if (queue) queue.push(line);           // npm and other helpers load this file too; only a process that serves matters
  else fs.appendFileSync(out, line);
}
function serving(): void {
  if (!queue) return;
  const q = queue;
  queue = null;
  if (q.length) fs.appendFileSync(out, q.join(""));
}

// ---------------------------------------------------------------- requests coming in

const RAW = Symbol("ctrlwhy");
const COPY = JSON.parse(process.env.CTRLWHY_COPY || "[]") as Array<[string, string]>;
/** In a private copy the app has another folder. Where that shows in an answer, it gets the name of the project's own one. */
function atHome<T>(v: T): T {
  if (!COPY.length) return v;
  if (typeof v === "string") return COPY.reduce((s: string, [a, b]) => (s.includes(a) ? s.split(a).join(b) : s), v) as T;
  if (Array.isArray(v)) return v.map(atHome) as T;
  return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, atHome(x)])) as T : v;
}
let count = 0, told = false;
const active = new Set<Ctx>();

/** The request that is being answered right now. A driver with a queue of its own can lose track of it, or still be at the last one. */
function asking(): Ctx | undefined {
  const c = flights.getStore();
  if (c && !c.done) return c;
  return active.size === 1 ? active.values().next().value : c;
}

/** The same for what runs inside the app and has no queue: work that goes on after the answer still belongs to its own request. */
const calling = (): Ctx | undefined => flights.getStore() || asking();

function incoming(this: nodeHttp.Server, original: (...a: unknown[]) => boolean, args: unknown[]): boolean {
  const [event, req, res] = args as [string, nodeHttp.IncomingMessage & { [RAW]?: true }, nodeHttp.ServerResponse];
  if (event === "listening") { listening(this); return original.apply(this, args); }
  // Express 5 calls the function given to listen() for this as well, so the app may say "listening" and stop.
  if ((event as string) === "error" && (req as { code?: string } | undefined)?.code === "EADDRINUSE") { serving(); say({ t: "busy", port: (req as unknown as { port: number }).port }); }
  if (event === "upgrade" && mode === "record" && !DEV.test(req.url || "")) say({ t: "cannot", what: "WebSocket connections" });
  if (event !== "request" || !req || req[RAW]) return original.apply(this, args);
  req[RAW] = true;
  let ctx: Ctx;
  if (mode === "replay") {
    const n = Number(req.headers[HEADER]);
    if (!current || !(n >= 0)) return original.apply(this, args);
    delete req.headers[HEADER];
    const i = req.rawHeaders.findIndex((h, k) => k % 2 === 0 && h.toLowerCase() === HEADER);
    if (i >= 0) req.rawHeaders.splice(i, 2);
    ctx = current;
  } else {
    ctx = { n: ++count, at: realNow(), shift: 0 };
    active.add(ctx);
    res.once("close", () => { ctx.done = true; active.delete(ctx); });
  }

  const got: Buffer[] = [], sent: Buffer[] = [];
  const push = req.push;
  req.push = function (this: nodeHttp.IncomingMessage, chunk: unknown, enc?: BufferEncoding) {
    if (chunk) got.push(typeof chunk === "string" ? Buffer.from(chunk, enc) : Buffer.from(chunk as Buffer));
    return push.call(this, chunk, enc);
  } as typeof req.push;
  const keep = (chunk: unknown, enc: unknown): void => {
    if (typeof chunk === "string") sent.push(Buffer.from(chunk, typeof enc === "string" ? enc as BufferEncoding : "utf8"));
    else if (chunk instanceof Uint8Array) sent.push(Buffer.from(chunk));
  };
  const { write, end } = res;
  res.write = function (this: nodeHttp.ServerResponse, ...a: unknown[]) { keep(a[0], a[1]); return (write as (...x: unknown[]) => boolean).apply(this, a); } as typeof res.write;
  let ended = false;
  res.end = function (this: nodeHttp.ServerResponse, ...a: unknown[]) {
    if (!ended) { ended = true; keep(a[0], a[1]); }
    return (end as (...x: unknown[]) => nodeHttp.ServerResponse).apply(this, a);
  } as typeof res.end;
  const url = req.url || "/", method = req.method || "GET";
  res.once("finish", () => {
    const { status, headers } = readHead(res);
    const answer: Answer = { status, headers, body: packBody(Buffer.concat(sent), String(headers["content-type"] || ""), String(headers["content-encoding"] || "")) };
    if (mode === "replay") { answered?.(atHome(answer)); return; }
    if (!told) { told = true; say({ t: "env", names: Object.keys(process.env), mode: process.env.NODE_ENV }); }
    const { connection: _c, "content-length": _l, "transfer-encoding": _t, "keep-alive": _k, ...head } = req.headers;
    say({
      t: "exchange", n: ctx.n, request: `${method} ${url}`, headers: head, body: packBody(Buffer.concat(got), String(req.headers["content-type"] || "")),
      response: answer, at: new Date(ctx.at).toISOString(), took: realNow() - ctx.at, port: (req.socket.address() as net.AddressInfo).port,
    });
  });
  if (mode === "record") res.once("close", () => { if (!res.writableFinished) say({ t: "cut", n: ctx.n, request: `${method} ${url}` }); });
  return flights.run(ctx, () => original.apply(this, args));
}

/** The same for a server that speaks HTTP/2, where a request is a stream. */
function incoming2(server: nodeHttp.Server, original: (...a: unknown[]) => unknown, args: unknown[]): unknown {
  const [event, stream, headers] = args as [string, H2.ServerHttp2Stream & { [RAW]?: true }, H2.IncomingHttpHeaders];
  // Its clients may also speak HTTP/1.1 with it.
  if (event === "listening" || event === "error" || (event === "request" && stream instanceof nodeHttp.IncomingMessage)) return incoming.call(server, original as (...a: unknown[]) => boolean, args);
  if (event !== "stream" || stream[RAW]) return original.apply(server, args);
  stream[RAW] = true;
  if (headers[":method"] === "CONNECT") { if (mode === "record") say({ t: "cannot", what: "WebSocket connections" }); return original.apply(server, args); }
  let ctx: Ctx;
  if (mode === "replay") {
    const n = Number(headers[HEADER]);
    if (!current || !(n >= 0)) return original.apply(server, args);
    delete headers[HEADER];
    const raw = args[4] as string[] | undefined, i = raw ? raw.findIndex((h, k) => k % 2 === 0 && h === HEADER) : -1;
    if (i >= 0) raw!.splice(i, 2);
    ctx = current;
  } else {
    ctx = { n: ++count, at: realNow(), shift: 0 };
    active.add(ctx);
  }
  const port = (stream.session?.socket.localPort) || 0;
  hearRequest(stream, { ...headers } as never, (x) => {
    if (mode === "replay") { if (x) answered?.(atHome(x.answer)); return; }
    ctx.done = true;
    active.delete(ctx);
    if (!x) { say({ t: "cut", n: ctx.n, request: `${headers[":method"]} ${headers[":path"]}` }); return; }
    if (!told) { told = true; say({ t: "env", names: Object.keys(process.env), mode: process.env.NODE_ENV }); }
    say({ t: "exchange", n: ctx.n, request: x.request, headers: x.headers, body: x.body, response: x.answer, at: new Date(ctx.at).toISOString(), took: realNow() - ctx.at, port, http: 2 });
  });
  return flights.run(ctx, () => original.apply(server, args));
}
if (mode) watchServers((server, real, args) => incoming2(server as unknown as nodeHttp.Server, real, args));

/** The status and headers as they went out, whichever way the app set them. */
function readHead(res: nodeHttp.ServerResponse): { status: number; headers: Obj } {
  const text = String((res as unknown as { _header?: string })._header || "");
  const lines = text.split("\r\n");
  const headers: Obj = {};
  for (const l of lines.slice(1)) {
    const i = l.indexOf(":");
    if (i <= 0) continue;
    const k = l.slice(0, i).toLowerCase(), v = l.slice(i + 1).trim();
    if (k === "set-cookie") (headers[k] ||= [] as Json[]) && (headers[k] as Json[]).push(v);
    else headers[k] = k in headers ? `${String(headers[k])}, ${v}` : v;
  }
  return { status: res.statusCode, headers };
}

for (const S of [nodeHttp.Server, https.Server]) {
  const original = S.prototype.emit as (...a: unknown[]) => boolean;
  S.prototype.emit = function (this: nodeHttp.Server, ...args: unknown[]) { return incoming.call(this, original, args); } as typeof S.prototype.emit;
}

// ---------------------------------------------------------------- the clock, while replaying

/** The app sees the time at which the request was recorded, so a login token from last month is still valid. */
function turnBackTheClock(base: number): void {
  const Real = Date;
  const now = (): number => realNow() + (flights.getStore()?.shift ?? current?.shift ?? base);
  const Clock = function (this: unknown, ...a: unknown[]): unknown {
    if (!new.target) return new Real(now()).toString();
    return Reflect.construct(Real, a.length ? a : [now()], (new.target as unknown) === Clock ? Real : new.target);
  } as unknown as DateConstructor;
  Object.defineProperties(Clock, { name: { value: "Date" }, length: { value: 7 }, prototype: { value: Real.prototype, writable: false } });
  Clock.now = now;
  Clock.parse = Real.parse;
  Clock.UTC = Real.UTC;
  Real.prototype.constructor = Clock;
  Object.setPrototypeOf(Clock, Real);
  globalThis.Date = Clock;
}

// ---------------------------------------------------------------- connections going out

const hostOf = (o: { host?: string; port?: number | string; path?: string }): string => (o.path ? o.path : `${o.host || "localhost"}:${o.port}`);
const isDatabaseSocket = (p: string): boolean => /\.s\.PGSQL\.\d+$|mysqld?\.sock$|redis[\w.-]*\.sock$|mongodb-\d+\.sock$/.test(p);

/** The options of any of the ways to call connect(). Node wraps them in an array when it calls itself. */
function optionsOf(args: unknown[]): net.TcpNetConnectOpts & { path?: string } {
  let a = args;
  if (Array.isArray(a[0])) a = a[0] as unknown[];
  const [x, y] = a;
  if (x && typeof x === "object") return x as net.TcpNetConnectOpts;
  if (typeof x === "string" && !/^\d+$/.test(x)) return { path: x } as never;
  return { port: Number(x), host: typeof y === "string" ? y : "localhost" };
}

/** The fast way to read a socket: Node writes into one buffer and calls back, and the stream never sees the bytes. */
interface Fast { cb: symbol; buffer: () => Uint8Array }
function fast(sock: net.Socket): Fast | null {
  const all = Object.getOwnPropertySymbols(sock), o = sock as unknown as Record<symbol, unknown>;
  const at = (name: string): symbol | undefined => all.find((x) => x.description === name);
  const cb = at("kBufferCb"), buffer = at("kBuffer"), make = at("kBufferGen");
  if (!cb || typeof o[cb] !== "function") return null;
  return { cb, buffer: () => (make && typeof o[make] === "function" ? (o[make] as () => Uint8Array)() : o[buffer!] as Uint8Array) };
}

/** Who asked. `lost`: nobody we know of, so it goes to the one request that is open, if there is one. `or`: it looks like work
 *  that an answered request goes on with, but a driver that is still at its last one would look the same: then it was this one. */
interface Heard { ctx?: Ctx; lost?: boolean; or?: number }
/** With a connection that several requests share, and a queue in front of it, nobody is sure. */
function heardFrom(): Heard {
  const store = flights.getStore(), open = asking();
  return { ctx: calling(), lost: !store || store.done, or: store?.done && store !== open ? open?.n : undefined };
}
const TAP = Symbol("ctrlwhy.tap");
let lines = 0;
interface Tap { id: number; host: string; listener?: Listener; wire?: Wire; early: Array<[0 | 1, Buffer, Context]>; off?: boolean }
type Tapped = net.Socket & { [TAP]?: Tap; [ACT]?: Acting; encrypted?: boolean };

function asked(c: Heard | undefined, call: Call, line?: number): void {
  if (!ofNext(call.ask, call.with)) say({ t: "call", n: c?.ctx?.n || 0, call, line, lost: c?.lost || undefined, or: c?.or });
}

function attach(sock: Tapped, tap: Tap): void {
  sock[TAP] = tap;
  const secure = Boolean(sock.encrypted);
  const heard = {
    call: (ctx: Context, call: Call) => asked(ctx as Heard | undefined, call, tap.id),
    hello: (info: Json) => say({ t: "hello", host: tap.host, is: tap.wire!.name, info }),
    cannot: (what: string) => say({ t: "cannot", what }),
  };
  const choose = (wire: Wire | undefined): void => {
    if (!wire) { tap.off = true; tap.early = []; say({ t: "cannot", what: `what it says to ${tap.host}` }); return; }
    tap.wire = wire;
    tap.listener = wire.listen(heard, tap.host, secure);
    say({ t: "service", host: tap.host, is: wire.name });
    for (const [side, b, c] of tap.early) if (side === 0) tap.listener.client(b, c); else tap.listener.server(b);
    tap.early = [];
  };
  const hear = (side: 0 | 1, b: Buffer): void => {
    if (tap.off || sock[TAP] !== tap || !b.length) return;
    try {
      const ctx = heardFrom();
      if (!tap.listener) {
        tap.early.push([side, Buffer.from(b), ctx]);
        const port = Number(tap.host.split(":").pop());
        const first = tap.early[0];
        if (first[0] === 1) choose(WIRES.find((w) => w.greets && w.starts(first[1])));
        else choose(WIRES.find((w) => !w.greets && w.ports.includes(port) && w.starts(first[1])) || WIRES.find((w) => !w.greets && w.starts(first[1])));
        return;
      }
      if (side === 0) tap.listener.client(Buffer.from(b), ctx); else tap.listener.server(Buffer.from(b));
    } catch (e) {
      tap.off = true;                    // reading along must never hurt the app
      say({ t: "cannot", what: `a message to ${tap.host} (${(e as Error).message})` });
      if (process.env.CTRLWHY_DEBUG) console.error((e as Error).stack, side, b.toString("hex").slice(0, 4000));
    }
  };
  const bytes = (c: unknown, enc: unknown): Buffer => (typeof c === "string" ? Buffer.from(c, typeof enc === "string" ? enc as BufferEncoding : "utf8") : c instanceof Uint8Array ? Buffer.from(c.buffer, c.byteOffset, c.byteLength) : Buffer.alloc(0));
  const { push, end } = sock;
  const write = net.Socket.prototype.write;
  sock.write = function (this: net.Socket, ...a: unknown[]) { hear(0, bytes(a[0], a[1])); return (write as (...x: unknown[]) => boolean).apply(this, a); } as typeof sock.write;
  sock.end = function (this: net.Socket, ...a: unknown[]) { if (a[0] && typeof a[0] !== "function") hear(0, bytes(a[0], a[1])); return (end as (...x: unknown[]) => net.Socket).apply(this, a); } as typeof sock.end;
  sock.push = function (this: net.Socket, c: unknown, enc?: BufferEncoding) { if (c) hear(1, bytes(c, enc)); return push.call(this, c, enc); } as typeof sock.push;
  const quick = fast(sock);
  if (quick) {
    const o = sock as unknown as Record<symbol, (n: number, b: Uint8Array) => unknown>;
    const cb = o[quick.cb];
    o[quick.cb] = function (this: unknown, n: number, b: Uint8Array) { if (n > 0) hear(1, Buffer.from(b.buffer, b.byteOffset, n)); return cb.call(this, n, b); };
  }
  sock.once("close", () => { if (sock[TAP] === tap) { try { tap.listener?.close(); } catch { /* it was cut short */ } } });
}

function listenIn(): void {
  const heard = (call: Call, who: unknown = calling()): void => { say({ t: "call", n: (who as Ctx | undefined)?.n || 0, call }); };
  watchNames({ heard, who: asking });
  watchPrisma({ heard, who: calling });
  watchSqlite({ heard, who: calling, cannot: (what) => say({ t: "cannot", what }) });
  const tapOf = (s: { socket: net.Socket }): Tap | undefined => { try { return (s.socket as Tapped)[TAP]; } catch { return undefined; } };
  const ids = new WeakMap<object, number | undefined>();
  hearHttp2({
    who: heardFrom,
    call: (who, call, s) => asked(who as Heard, call, ids.get(s)),
    opened: (s) => { const t = tapOf(s); if (t) { ids.set(s, t.id); t.off = true; say({ t: "service", host: t.host, is: "http2" }); } },
    cannot: (what) => say({ t: "cannot", what }),
  });
  const listen = net.Server.prototype.listen as (...a: unknown[]) => net.Server;
  net.Server.prototype.listen = function (this: net.Server, ...a: unknown[]) { return notTheApp(() => listen.apply(this, a)); } as typeof net.Server.prototype.listen;
  net.Socket.prototype.connect = function (this: Tapped, ...args: unknown[]) {
    const o = optionsOf(args);
    const r = notTheApp(() => (realConnect as (...a: unknown[]) => net.Socket).apply(this, args));
    if (!o.path || isDatabaseSocket(o.path)) {
      const host = hostOf(o as never);
      attach(this, { id: ++lines, host, early: [] });
      // Seen afterwards, because a listener for "error" would hide it from an app that has none.
      this.once("close", () => { const e = this.errored as NodeJS.ErrnoException | null; if (e?.code && !this.bytesRead && !this.bytesWritten) say({ t: "refused", host, code: e.code }); });
    }
    return r;
  } as typeof net.Socket.prototype.connect;
  // Postgres and MySQL start in the clear and then wrap the same connection in TLS.
  (tls as { connect: unknown }).connect = function (...args: unknown[]) {
    const s = notTheApp(() => (realTls as (...a: unknown[]) => Tapped)(...args));
    const under = (args[0] as { socket?: Tapped } | undefined)?.socket;
    const tap = under?.[TAP];
    if (under && tap) { under[TAP] = undefined; attach(s, tap.listener ? { ...tap } : { id: tap.id, host: tap.host, early: [] }); }
    return s;
  };
}

const ACT = Symbol("ctrlwhy.act");
interface Acting { actor?: Actor; stage: Stage; to: Tapped; wire?: Wire }

const HELD = Symbol("ctrlwhy.held");
/** Gives the app bytes the way it asked to read them. */
function hand(sock: Tapped & { [HELD]?: Buffer[] | null }, b: Buffer): void {
  const quick = fast(sock);
  if (!quick) { sock.push(b); return; }
  if (sock[HELD] === undefined) {
    sock[HELD] = null;
    const { pause, resume } = sock;
    sock.pause = function () { sock[HELD] ||= []; return pause.call(sock); };
    sock.resume = function () { const list = sock[HELD]; sock[HELD] = null; for (const x of list || []) hand(sock, x); return resume.call(sock); };
  }
  while (b.length) {
    if (sock[HELD]) { sock[HELD]!.push(b); return; }
    const into = quick.buffer(), n = Math.min(into.length, b.length);
    into.set(b.subarray(0, n));
    b = b.subarray(n);
    if ((sock as unknown as Record<symbol, (n: number, x: Uint8Array) => unknown>)[quick.cb](n, into) === false) sock[HELD] ||= [];
  }
}

/** HTTP/2 when that is what it was then, or the only thing the app speaks. */
function agreed(offered: unknown, was: string | undefined): string | false {
  const list = Array.isArray(offered) ? offered.map(String) : offered instanceof Uint8Array ? Buffer.from(offered).toString("latin1").split(/[\0-\x1f]/).filter(Boolean) : [];
  return list.includes("h2") && (was === "http2" || list.length === 1) ? "h2" : list.length && list.includes("http/1.1") ? "http/1.1" : false;
}

/** A socket that is connected to nobody: what the app writes is answered from the recording. */
function pretend(sock: Tapped, host: string, secure: boolean, shared?: Acting, speaks?: unknown): void {
  const inContext = new AsyncResource("CTRLWHY");
  const acting: Acting = shared || { to: sock, stage: undefined as never };
  acting.to = sock;
  sock[ACT] = acting;
  let open = false;
  const waiting: Buffer[] = [];
  const deliver = (b: Buffer): void => { setImmediate(() => inContext.runInAsyncScope(() => { if (!acting.to.destroyed) hand(acting.to, b); })); };
  if (!shared) {
    acting.stage = {
      send: (b) => { if (open || acting.to !== sock) deliver(b); else waiting.push(b); },
      end: () => { setImmediate(() => { if (!acting.to.destroyed) acting.to.push(null); }); },
      hello: app.services[host]?.hello ?? Object.values(app.services).find((s) => s.is === acting.wire?.name)?.hello ?? null,
      host, secure,
      find: look,
      peek: (ctx, to, ask) => finderOf(ctx).peek(to, ask),
    };
  }
  const start = (first?: Buffer): boolean => {
    const known = app.services[host]?.is;
    const port = Number(host.split(":").pop());
    acting.wire = first ? WIRES.find((w) => !w.greets && w.name === known && w.starts(first)) || WIRES.find((w) => !w.greets && w.starts(first))
      : WIRES.find((w) => w.greets && (w.name === known || (!known && w.ports.includes(port))));
    if (!acting.wire) return false;
    acting.stage.hello = app.services[host]?.hello ?? Object.values(app.services).find((s) => s.is === acting.wire!.name)?.hello ?? null;
    acting.actor = acting.wire.act(acting.stage);
    return true;
  };
  const raw = sock as unknown as Record<string, unknown>;
  Object.assign(raw, {
    connecting: true,
    _write(chunk: Buffer | string, enc: BufferEncoding, cb: (e?: Error) => void) {
      const b = typeof chunk === "string" ? Buffer.from(chunk, enc) : chunk;
      if (!acting.actor && !start(b)) { cb(Object.assign(new Error(`${host} is not in the Ctrl+Why recording`), { code: "ECONNRESET" })); return; }
      const ctx = flights.getStore();
      try { acting.actor!.client(b, ctx); } catch (e) { cb(e as Error); return; }
      cb();
    },
    _writev: null,
    _read() { /* answers arrive by themselves */ },
    _final(cb: () => void) { cb(); setImmediate(() => { if (!sock.destroyed && !sock.readableEnded) sock.push(null); }); },
    setKeepAlive() { return sock; }, setNoDelay() { return sock; }, ref() { return sock; }, unref() { return sock; },
    address() { return { address: "127.0.0.1", family: "IPv4", port: 40000 }; },
  });
  const at = host.match(/^(.*):(\d+)$/);
  for (const [k, v] of Object.entries({ remoteAddress: "127.0.0.1", remoteFamily: "IPv4", remotePort: at ? Number(at[2]) : undefined, localAddress: "127.0.0.1", localPort: 40000, readyState: "open", pending: false })) {
    Object.defineProperty(sock, k, { value: v, configurable: true });
  }
  if (secure) Object.assign(raw, {
    encrypted: true, authorized: true, authorizationError: null, alpnProtocol: agreed(speaks, app.services[host]?.is), servername: host.split(":")[0],
    getPeerCertificate: () => ({ subject: { CN: host.split(":")[0] }, subjectaltname: `DNS:${host.split(":")[0]}` }), getCipher: () => ({ name: "TLS_AES_256_GCM_SHA384", version: "TLSv1.3" }), getProtocol: () => "TLSv1.3",
    getSession: () => undefined, isSessionReused: () => false, setServername() { /* nobody to tell */ }, getFinished: () => undefined, getPeerFinished: () => undefined, exportKeyingMaterial: (n: number) => Buffer.alloc(n), setMaxSendFragment: () => true,
  });
  setImmediate(() => inContext.runInAsyncScope(() => {
    if (sock.destroyed) return;
    raw.connecting = false;
    // Nobody was there when it was recorded either, and the app had an answer for that.
    if (app.services[host]?.is === "nobody") {
      const code = String(app.services[host].hello);
      sock.destroy(Object.assign(new Error(`connect ${code} ${host}`), { code, syscall: "connect", address: at?.[1], port: at ? Number(at[2]) : undefined }));
      return;
    }
    open = true;
    sock.emit("connect");
    sock.emit("ready");
    if (secure) { sock.emit("secureConnect"); sock.emit("secure"); }
    for (const b of waiting.splice(0)) deliver(b);
    if (!acting.actor && !shared && (app.services[host] ? WIRES.find((w) => w.name === app.services[host].is)?.greets : WIRES.some((w) => w.greets && w.ports.includes(Number(host.split(":").pop()))))) start();
  }));
}

function playAll(): void {
  calmDown();
  markHttp2(() => flights.getStore());
  watchNames({ find: (ask, args) => look(flights.getStore(), "dns", ask, args) });
  watchPrisma({ find: (ask, args) => look(flights.getStore(), "prisma", ask, args) });
  watchSqlite({ find: (ask, args) => look(flights.getStore(), "sqlite", ask, args), peek: (ask) => finderOf(flights.getStore()).peek("sqlite", ask) });
  net.Socket.prototype.connect = function (this: Tapped, ...args: unknown[]) {
    const o = optionsOf(args);
    if (o.path && !isDatabaseSocket(o.path)) return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const list = Array.isArray(args[0]) ? args[0] as unknown[] : args;
    const cb = list.find((x) => typeof x === "function") as (() => void) | undefined;
    if (cb) this.once("connect", cb);
    pretend(this, hostOf(o as never), false);
    return this;
  } as typeof net.Socket.prototype.connect;
  (tls as { connect: unknown }).connect = function (...args: unknown[]) {
    const o = optionsOf(args) as net.TcpNetConnectOpts & { socket?: Tapped; path?: string };
    const more = args.find((x, i) => i > 0 && x && typeof x === "object") as object | undefined;
    const all = { ...o, ...more } as typeof o;
    const cb = args.find((x) => typeof x === "function") as (() => void) | undefined;
    const s = new net.Socket((all as { onread?: object }).onread ? { onread: (all as { onread?: object }).onread } as never : undefined) as Tapped;
    if (cb) s.once("secureConnect", cb);
    const under = all.socket;
    pretend(s, under?.[ACT]?.stage.host || hostOf(all as never), true, under?.[ACT], (all as { ALPNProtocols?: unknown }).ALPNProtocols);
    return s;
  };
  // Metrics and logs sent over UDP go nowhere.
  const dgram = require("node:dgram") as typeof import("node:dgram");
  dgram.Socket.prototype.send = function (...a: unknown[]) { const cb = a[a.length - 1]; if (typeof cb === "function") process.nextTick(cb, null, 0); } as typeof dgram.Socket.prototype.send;
  // Every port the app asks for becomes a free one, so a replay never fights with the app you have running.
  const listen = net.Server.prototype.listen as (...a: unknown[]) => net.Server;
  net.Server.prototype.listen = function (this: net.Server & { [ASKED]?: number }, ...a: unknown[]) {
    const x = a[0];
    if (typeof x === "number" || (typeof x === "string" && /^\d+$/.test(x))) { this[ASKED] = Number(x); a[0] = 0; }
    else if (x && typeof x === "object" && "port" in x && (x as { port?: unknown }).port !== undefined) { this[ASKED] = Number((x as { port: unknown }).port); a[0] = { ...x, port: 0 }; }
    return notTheApp(() => listen.apply(this, a));
  } as typeof net.Server.prototype.listen;
}
const ASKED = Symbol("ctrlwhy.port");

// ---------------------------------------------------------------- replaying

let app: App = { command: [], cwd: ".", node: "", tz: "", at: "", ports: [], services: {}, version: 1 };
let tests: Array<{ n: number; r: Recording }> = [];
let boot: Finder;
let current: Ctx | null = null;
let answered: ((a: Answer) => void) | null = null;
interface Door { port: number; host: string; secure: boolean; server: nodeHttp.Server }
const open = new Map<number, Door>();
let started = false;

const finderOf = (ctx: Context): Finder => { const c = ctx as Ctx | undefined; return (c && c !== current && current ? current : c || current)?.finder || boot; };

/** What nobody asked for in particular may come from a job in the background: then it is no news about the request. */
function look(ctx: Context, to: string, ask: string, args: Json | undefined): Call | undefined {
  if (ofNext(ask, args)) return undefined;
  return finderOf(ctx).find(to, atHome(ask), atHome(args), !ctx || (ctx as Ctx).done);
}

function listening(server: nodeHttp.Server): void {
  const a = server.address();
  if (!a || typeof a === "string") return;
  serving();
  const asked = (server as unknown as { [ASKED]?: number })[ASKED] || a.port;
  say({ t: "listening", port: asked });
  if (mode !== "replay") return;
  // "localhost" can be ::1 alone, and then nobody is at 127.0.0.1.
  open.set(asked, { port: a.port, host: /^(?:::|0\.0\.0\.0|)$/.test(a.address) ? "127.0.0.1" : a.address, secure: server instanceof tls.Server, server });
  const want = new Set(tests.map((t) => t.r.port).filter((p) => p !== undefined));
  const go = (after: number): void => { setTimeout(() => { if (!started) { started = true; void drive(); } }, after); };
  // It may use another port today than it did then, so a port that never opens is not waited for.
  go([...want].every((p) => open.has(p!)) || open.size >= want.size ? 30 : 1500);
}

/** What the app prints while it answers, through console.log or straight to the terminal the way loggers do. */
let said = "";
function overhear(): void {
  const keep = (x: unknown): void => { if (current && said.length < 20_000) said += typeof x === "string" ? x : x instanceof Uint8Array ? Buffer.from(x).toString("utf8") : ""; };
  for (const s of [process.stdout, process.stderr]) {
    const { write } = s;
    s.write = function (this: NodeJS.WriteStream, ...a: unknown[]) { keep(a[0]); return (write as (...x: unknown[]) => boolean).apply(this, a); } as typeof s.write;
  }
  const f = require("node:fs") as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const k of ["write", "writeSync"]) { const real = f[k]; f[k] = function (this: unknown, ...a: unknown[]) { if (a[0] === 1 || a[0] === 2) keep(a[1]); return real.apply(this, a); }; }
}

const workers: number[] = [];
function countWorkers(): void {
  const { ChildProcess } = require("node:child_process") as { ChildProcess: { prototype: { spawn(...a: unknown[]): unknown; pid?: number } } };
  const { spawn } = ChildProcess.prototype;
  ChildProcess.prototype.spawn = function (this: { pid?: number }, ...a: unknown[]) { const r = spawn.apply(this as never, a); if (this.pid) workers.push(this.pid); return r; };
}

let last = 0, over = false;
const isOpen = (): boolean => [...open.values()].some((d) => d.server.listening);

async function drive(): Promise<void> {
  const pairs = new Pairs();
  let shut = false;
  for (const { n, r } of tests) {
    const res = await one(n, r, pairs);
    // An app that shuts itself down after an error takes all later requests with it. They get a fresh start without that one.
    if (last && /ECONNREFUSED/.test(res.error || "")) { shut = true; break; }
    say(res);
    last = n;
    for (let i = 0; res.error && i < 10 && isOpen(); i++) await wait(10);
    if (!isOpen() && n !== tests[tests.length - 1].n) { shut = true; break; }
  }
  over = true;
  say(shut ? { t: "shut", n: last } : { t: "end", boot: boot.seen });
  // Nothing after this matters, and leaving is quicker than being stopped from outside.
  for (const pid of workers) { try { process.kill(pid, "SIGKILL"); } catch { /* it had left */ } }
  setTimeout(() => (process as unknown as { reallyExit(n: number): void }).reallyExit(0), 5);
}

/** What the clock of the app said when the last request was over. It never goes back, or a login could be younger than its token. */
let clock = 0;
const wait = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const LIMIT = Number(process.env.CTRLWHY_LIMIT) || 10_000;

/** The server that got this request. With other ports today than then, the servers still open in the same order. */
function doorOf(port: number | undefined): Door {
  const gone = app.ports.filter((p) => !open.has(p)), fresh = [...open].filter(([p]) => !app.ports.includes(p));
  return open.get(port!) || fresh[gone.indexOf(port!)]?.[1] || [...open.values()][0];
}

async function one(n: number, r: Recording, pairs: Pairs): Promise<Result> {
  const began = realNow(), at = Date.parse(r.at), ahead = Math.max(0, clock - at);
  // Both started at the same moment, so a time they wrote down can only be as far apart as they took, and a rounded second.
  const same = given(r, pairs, () => ahead + Math.max(r.took, realNow() - began) + 1100);
  const finder = new Finder(r.calls, same, boot);
  said = "";
  current = { n, at: began, shift: at + ahead - began, finder };
  const [method, url] = r.request.split(/ ([\s\S]*)/);
  const door = doorOf(r.port);
  const body = unpackBody(pairs.deep(r.body));
  const headers = { ...(pairs.deep(r.headers) as nodeHttp.OutgoingHttpHeaders), [HEADER]: String(n), connection: "close", ...(body.length || r.body !== undefined ? { "content-length": String(body.length) } : {}) };
  let answer: Answer | null = null, error: string | undefined, code: number | undefined;
  try {
    answer = await new Promise<Answer>((ok, no) => {
      answered = ok;
      const timer = setTimeout(() => no(new Error(`No answer within ${LIMIT / 1000} s`)), LIMIT + r.took);
      const createConnection = (): net.Socket => {
        const s = new net.Socket();
        (realConnect as (...a: unknown[]) => net.Socket).call(s, { port: door.port, host: door.host });
        return door.secure ? realTls({ socket: s, rejectUnauthorized: false, ...(r.http === 2 ? { ALPNProtocols: ["h2"] } : {}) }) : s;
      };
      if (r.http === 2) {
        send2(createConnection, door.secure, `${method} ${pairs.toNow(url)}`, { ...pairs.deep(r.headers) as Obj, [HEADER]: String(n) }, pairs.deep(r.body), (e) => { clearTimeout(timer); setTimeout(() => no(e || new Error("The app closed the connection without an answer")), 50); });
        return;
      }
      const q = (door.secure ? https : nodeHttp).request({ method, path: pairs.toNow(url), headers, createConnection }, (res) => { code = res.statusCode; res.on("error", () => {}); res.resume(); });
      q.on("error", (e) => { setTimeout(() => no(e), 50); });
      q.on("close", () => setTimeout(() => { clearTimeout(timer); no(new Error(`The app's web server turned the request away${code ? ` with ${code}` : ""}`)); }, 50));
      q.end(body);
    });
    // What the app does after answering belongs to the request too. As long as it goes on asking, it isn't done.
    for (let i = 0, still = 0, asked = finder.seen.calls; still < 40 && i < 400 && finder.left(); i++) {
      await wait(still < 5 ? 1 : 5);
      if (finder.seen.calls === asked) still++; else { still = 0; asked = finder.seen.calls; }
    }
  } catch (e) { error = (e as Error).message; }
  answered = null;
  clock = realNow() + current.shift;
  current.done = true;
  const was = clean(r.response, r.varies), now = answer ? clean(answer, r.varies) : null;
  // What varies can also be there at one time and not at the other.
  const differs = now ? same.compare(was as unknown as Json, now as unknown as Json).filter((d) => !r.varies?.includes(d.at)) : [];
  current = null;
  const seen = finder.finish();
  const keep = answer && (differs.length || seen.changed.length) ? { answer: pairs.deep(answer as unknown as Json, "toWas") as unknown as Answer, asks: seen.changed.map((c) => pairs.deep(c.now as unknown as Json, "toWas") as unknown as Asked) } : undefined;
  return { t: "result", n, answer, differs, seen, ms: realNow() - began, error, keep, said: said && (error || answer!.status >= 400 || differs.length) ? said : undefined };
}

// ---------------------------------------------------------------- start

if (mode === "record" && out) {
  listenIn();
  syncBuiltinESMExports();
} else if (mode === "replay" && out) {
  const dir = process.env.CTRLWHY_DIR!;
  if (process.env.CTRLWHY_HIDE) hide(JSON.parse(process.env.CTRLWHY_HIDE) as string[]);
  const load = <T>(f: string, or: T): T => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as T; } catch { return or; } };
  app = load("app.json", app);
  const last = Number(process.env.CTRLWHY_LAST || Infinity);
  const leave = new Set((process.env.CTRLWHY_LEAVE || "").split(",").filter(Boolean).map(Number));
  const only = process.env.CTRLWHY_ONLY ? new Set(process.env.CTRLWHY_ONLY.split(",").map(Number)) : null;
  tests = fs.existsSync(path.join(dir, "requests")) ? fs.readdirSync(path.join(dir, "requests")).filter((f) => /^\d+.*\.json$/.test(f)).sort()
    .map((f) => ({ n: parseInt(f, 10), r: load<Recording>(path.join("requests", f), null as never) })).filter((t) => t.r && !t.r.skip && !leave.has(t.n) && t.n <= last && (!only || only.has(t.n))) : [];
  const calls = [...load<Call[]>("boot.json", []), ...tests.flatMap((t) => t.r.calls.filter(setsUp))];
  boot = new Finder(calls, new Same());
  turnBackTheClock(Date.parse(app.at) - realNow());
  playAll();
  watchKeys();
  countWorkers();
  overhear();
  process.on("exit", () => { if (current) say({ t: "died", n: current.n, unknown: current.finder!.seen.unknown }); else if (last && !over) say({ t: "shut", n: last }); });
  syncBuiltinESMExports();
}
