// BSON, MongoDB's binary JSON, to readable JSON and back again without losing a type.
import type { Json, Obj } from "../format";

export function decode(b: Buffer, at = 0, list = false): Obj {
  const end = at + b.readInt32LE(at) - 1;
  const out: Obj = {};
  let p = at + 4;
  while (p < end) {
    const type = b[p++];
    const z = b.indexOf(0, p);
    const key = b.toString("utf8", p, z);
    p = z + 1;
    let v: Json;
    switch (type) {
      case 1: { const n = b.readDoubleLE(p); v = Number.isInteger(n) || !Number.isFinite(n) ? { $numberDouble: Object.is(n, -0) ? "-0" : String(n) } : n; p += 8; break; }
      case 2: { const n = b.readInt32LE(p); v = b.toString("utf8", p + 4, p + 3 + n); p += 4 + n; break; }
      case 3: v = decode(b, p); p += b.readInt32LE(p); break;
      case 4: v = Object.values(decode(b, p, true)); p += b.readInt32LE(p); break;
      case 5: {
        const n = b.readInt32LE(p), sub = b[p + 4], x = b.subarray(p + 5, p + 5 + n);
        v = sub === 4 && n === 16 ? { $uuid: x.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-") } : { $binary: { base64: x.toString("base64"), subType: sub } };
        p += 5 + n;
        break;
      }
      case 6: v = { $undefined: true }; break;
      case 7: v = { $oid: b.toString("hex", p, p + 12) }; p += 12; break;
      case 8: v = b[p++] === 1; break;
      case 9: { const n = b.readBigInt64LE(p); const d = new Date(Number(n)); v = { $date: Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999 ? { $numberLong: String(n) } : d.toISOString() }; p += 8; break; }
      case 10: v = null; break;
      case 11: { const a = b.indexOf(0, p), c = b.indexOf(0, a + 1); v = { $regularExpression: { pattern: b.toString("utf8", p, a), options: b.toString("utf8", a + 1, c) } }; p = c + 1; break; }
      case 13: { const n = b.readInt32LE(p); v = { $code: b.toString("utf8", p + 4, p + 3 + n) }; p += 4 + n; break; }
      case 14: { const n = b.readInt32LE(p); v = { $symbol: b.toString("utf8", p + 4, p + 3 + n) }; p += 4 + n; break; }
      case 16: v = b.readInt32LE(p); p += 4; break;
      case 17: v = { $timestamp: { t: b.readUInt32LE(p + 4), i: b.readUInt32LE(p) } }; p += 8; break;
      case 18: v = { $numberLong: String(b.readBigInt64LE(p)) }; p += 8; break;
      case 19: v = { $decimal128: b.toString("hex", p, p + 16) }; p += 16; break;
      case 127: v = { $maxKey: 1 }; break;
      case 255: v = { $minKey: 1 }; break;
      default: throw new Error(`BSON type ${type}`);
    }
    if (list || key !== "__proto__") out[key] = v;
  }
  return out;
}

const i32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const i64 = (n: bigint): Buffer => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b; };
const f64 = (n: number): Buffer => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
const text = (s: string): Buffer => { const b = Buffer.from(s + "\0", "utf8"); return Buffer.concat([i32(b.length), b]); };

function one(v: Json): [number, Buffer] {
  if (v === null) return [10, Buffer.alloc(0)];
  if (typeof v === "string") return [2, text(v)];
  if (typeof v === "boolean") return [8, Buffer.from([v ? 1 : 0])];
  if (typeof v === "number") return Number.isInteger(v) && v >= -2147483648 && v <= 2147483647 && !Object.is(v, -0) ? [16, i32(v)] : [1, f64(v)];
  if (Array.isArray(v)) return [4, encode(Object.fromEntries(v.map((x, i) => [String(i), x])))];
  const keys = Object.keys(v), k = keys[0];
  if (keys.length === 1 && k.startsWith("$")) {
    const x = v[k];
    if (k === "$oid" && typeof x === "string") return [7, Buffer.from(x, "hex")];
    if (k === "$numberDouble") return [1, f64(Number(x))];
    if (k === "$numberLong") return [18, i64(BigInt(String(x)))];
    if (k === "$uuid" && typeof x === "string") { const b = Buffer.from(x.replace(/-/g, ""), "hex"); return [5, Buffer.concat([i32(b.length), Buffer.from([4]), b])]; }
    if (k === "$binary" && x && typeof x === "object") { const o = x as Obj, b = Buffer.from(String(o.base64), "base64"); return [5, Buffer.concat([i32(b.length), Buffer.from([Number(o.subType)]), b])]; }
    if (k === "$date") return [9, i64(typeof x === "string" ? BigInt(Date.parse(x)) : BigInt(String((x as Obj).$numberLong)))];
    if (k === "$undefined") return [6, Buffer.alloc(0)];
    if (k === "$regularExpression") { const o = x as Obj; return [11, Buffer.from(`${o.pattern}\0${o.options}\0`, "utf8")]; }
    if (k === "$code") return [13, text(String(x))];
    if (k === "$symbol") return [14, text(String(x))];
    if (k === "$timestamp") { const o = x as Obj, b = Buffer.alloc(8); b.writeUInt32LE(Number(o.i), 0); b.writeUInt32LE(Number(o.t), 4); return [17, b]; }
    if (k === "$decimal128") return [19, Buffer.from(String(x), "hex")];
    if (k === "$maxKey") return [127, Buffer.alloc(0)];
    if (k === "$minKey") return [255, Buffer.alloc(0)];
  }
  return [3, encode(v)];
}

export function encode(o: Obj): Buffer {
  const parts: Buffer[] = [];
  for (const k of Object.keys(o)) {
    if (o[k] === undefined) continue;
    const [type, body] = one(o[k]);
    parts.push(Buffer.from([type]), Buffer.from(k + "\0", "utf8"), body);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([i32(body.length + 5), body, Buffer.from([0])]);
}
