// A protocol, read on the way past while recording and spoken by us while replaying.
import type { Call, Json } from "../format";

export type Context = object | undefined;

/** Where a protocol reports what it read. */
export interface Heard {
  call(ctx: Context, call: Call): void;
  hello(info: Json): void;           // what the server says about itself when a connection opens
  cannot(what: string): void;        // something on this connection we don't know how to replay
}

/** What a protocol needs to answer in place of the real server. */
export interface Stage {
  send(b: Buffer): void;
  end(): void;
  hello: Json;
  host: string;                      // host:port the app thinks it is talking to
  secure: boolean;
  /** The recorded answer, or undefined when the recording has nothing for this. */
  find(ctx: Context, to: string, ask: string, args: Json | undefined): Call | undefined;
  /** A recorded call with this text, whatever its arguments: for questions about a statement rather than its rows. */
  peek(ctx: Context, to: string, ask: string): Call | undefined;
}

export interface Listener { client(b: Buffer, ctx: Context): void; server(b: Buffer): void; close(): void }
export interface Actor { client(b: Buffer, ctx: Context): void }

export interface Wire {
  name: string;
  ports: number[];
  /** Does a connection that starts with these bytes speak this protocol? */
  starts(first: Buffer): boolean;
  listen(h: Heard, host: string, secure: boolean): Listener;
  act(s: Stage): Actor;
  /** Protocols where the server speaks first. */
  greets?: boolean;
}

/** Collects bytes until a whole message is there. */
export class Bytes {
  buf: Buffer = Buffer.alloc(0);
  push(b: Buffer): void { this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b; }
  take(n: number): Buffer { const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out; }
  get length(): number { return this.buf.length; }
}
