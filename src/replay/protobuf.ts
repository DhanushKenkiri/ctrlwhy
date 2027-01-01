// The messages of gRPC, without the .proto file: fields have their number instead of their name, and everything that can
// be read is readable. What doesn't come back byte for byte from that is kept as it was.
import type { Json, Obj } from "./format";

class Short extends Error {}

/** Protobuf itself gives up at 100. */
const DEEPEST = 100;

function varint(b: Buffer, at: number): [bigint | number, number] {
  for (let i = 0, n = 0; i < 4 && at + i < b.length; i++) {
    n |= (b[at + i] & 127) << (7 * i);
    if (b[at + i] < 128) return [n, at + i + 1];
  }
  let v = 0n;
  for (let i = 0; i < 10; i++) {
    if (at + i >= b.length) break;
    v |= BigInt(b[at + i] & 127) << BigInt(7 * i);
    if (b[at + i] < 128) return [v, at + i + 1];
  }
  throw new Short();
}

/** 0.1 was sent as the nearest number of four bytes. It is shown as 0.1, not as 0.10000000149011612. */
function short(x: number): number {
  for (let d = 1; d < 10; d++) { const y = Number(x.toPrecision(d)); if (Math.fround(y) === x) return y; }
  return x;
}
const plain = (x: number): boolean => x === 0 ? !Object.is(x, -0) : Number.isFinite(x) && Math.abs(x) > 1e-9 && Math.abs(x) < 1e18;

function read(b: Buffer, deep: number): Obj {
  const out: Obj = {};
  for (let at = 0; at < b.length; ) {
    let tag: bigint | number, v: Json;
    [tag, at] = varint(b, at);
    const field = Math.floor(Number(tag) / 8), kind = Number(tag) % 8;
    if (field < 1 || field > 536870911) throw new Short();
    if (kind === 0) { let n: bigint | number; [n, at] = varint(b, at); v = n <= Number.MAX_SAFE_INTEGER ? Number(n) : { $int: String(BigInt.asIntN(64, BigInt(n))) }; }
    else if (kind === 1 || kind === 5) {
      const size = kind === 1 ? 8 : 4;
      if (at + size > b.length) throw new Short();
      const x = kind === 1 ? b.readDoubleLE(at) : b.readFloatLE(at);
      v = kind === 1 ? plain(x) ? { $double: x } : { $fixed64: String(b.readBigInt64LE(at)) } : plain(x) ? { $float: short(x) } : { $fixed32: b.readInt32LE(at) };
      at += size;
    } else if (kind === 2) {
      let n: bigint | number;
      [n, at] = varint(b, at);
      if (n > b.length - at) throw new Short();
      v = inside(b.subarray(at, at + Number(n)), deep + 1);
      at += Number(n);
    } else throw new Short();
    const k = String(field), had = out[k];
    if (had === undefined) out[k] = v; else if (Array.isArray(had)) had.push(v); else out[k] = [had, v];
  }
  return out;
}

/** A text, another message or plain bytes: the format doesn't say which. */
function inside(b: Buffer, deep: number): Json {
  const s = b.toString("utf8"), text = !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) && Buffer.from(s, "utf8").equals(b);
  if (text && !/^[\n\r\t]/.test(s)) return s;
  return (deep < DEEPEST ? message(b, deep) : undefined) ?? (text ? s : { $base64: b.toString("base64") });
}

function message(b: Buffer, deep = 0): Obj | undefined {
  try { const m = read(b, deep); return write(m).equals(b) ? m : undefined; } catch { return undefined; }
}

function size(n: bigint): Buffer {
  const out: number[] = [];
  n = BigInt.asUintN(64, n);
  do { out.push(Number(n & 127n) | (n > 127n ? 128 : 0)); n >>= 7n; } while (n);
  return Buffer.from(out);
}

function write(m: Obj): Buffer {
  const out: Buffer[] = [];
  for (const [k, all] of Object.entries(m)) for (const v of Array.isArray(all) ? all : [all]) {
    const put = (kind: number, ...b: Buffer[]): void => { out.push(size((BigInt(k) << 3n) | BigInt(kind)), ...b); };
    const long = (b: Buffer): void => put(2, size(BigInt(b.length)), b);
    if (typeof v === "number") put(0, size(BigInt(v)));
    else if (typeof v === "string") long(Buffer.from(v, "utf8"));
    else {
      const o = v as Obj, b = Buffer.alloc("$float" in o || "$fixed32" in o ? 4 : 8);
      if ("$int" in o) put(0, size(BigInt(String(o.$int))));
      else if ("$double" in o) { b.writeDoubleLE(Number(o.$double)); put(1, b); }
      else if ("$fixed64" in o) { b.writeBigInt64LE(BigInt(String(o.$fixed64))); put(1, b); }
      else if ("$float" in o) { b.writeFloatLE(Number(o.$float)); put(5, b); }
      else if ("$fixed32" in o) { b.writeInt32LE(Number(o.$fixed32)); put(5, b); }
      else if (typeof o.$base64 === "string") long(Buffer.from(o.$base64, "base64"));
      else long(write(o));
    }
  }
  return Buffer.concat(out);
}

/** `$base64` at the top: this one is no protobuf, or written in a way of its own. */
export const packMessage = (b: Buffer): Json => message(b) ?? { $base64: b.toString("base64") };
export const unpackMessage = (v: Json): Buffer => (typeof (v as Obj)?.$base64 === "string" ? Buffer.from((v as { $base64: string }).$base64, "base64") : write(v as Obj));
