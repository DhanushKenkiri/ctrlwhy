// What a recording looks like on disk: one JSON file per request, plain enough to read in a pull request.
import * as zlib from "node:zlib";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Obj = { [k: string]: Json };

/** One thing the app asked another service, and what it was told. */
export interface Call {
  to: string;           // postgres, mysql, redis, mongodb, http, grpc …
  ask: string;          // the SQL, the command, or "GET https://…"
  with?: Json;          // parameters, arguments or a request body
  answer: Json;
  takes?: string[];     // Postgres: the types of the parameters, when the app asked for them
  varies?: string[];    // what the app never sends the same way twice, such as a duration it logs
}

/** `reason`: the words after the status, when they are not the usual ones. */
export interface Answer { status: number; reason?: string; headers: Obj; body?: Json }

export interface Recording {
  request: string;      // "POST /orders"
  headers: Obj;
  body?: Json;
  calls: Call[];
  response: Answer;
  varies?: string[];    // what differs between two runs of the same code, found by replaying right after recording
  made?: string[];      // short ids and codes the app makes up anew on every run
  skip?: string;        // why this one can't be replayed
  accepted?: Array<{ at: string; commit?: string; what: string; why?: string }>;
  at: string;
  took: number;
  port?: number;
  http?: 2;             // it came in over HTTP/2. The body of a gRPC call is its message, or a list of them
}

export interface App {
  command: string[];
  build?: string;
  cwd: string;          // from the root of the repository, "." when it is the root
  commit?: string;
  changed?: boolean;    // recorded with changes that were not committed
  node: string;
  tz: string;
  at: string;
  ports: number[];
  services: { [host: string]: { is: string; hello?: Json } };
  env?: { [name: string]: string };   // what came from .env, with a stand-in for every secret
  needs?: string[];                   // settings of which the real value is needed
  version: 1;
}

const MAX_BODY = 1024 * 1024;

/** A body as JSON when nothing is lost that way, else as text, else as base64. Very large ones keep only a fingerprint. */
export function packBody(raw: Buffer, type = "", encoding = ""): Json | undefined {
  let b = raw;
  if (!b.length) return undefined;
  if (encoding) {
    try { b = inflate(b, encoding); } catch { return { $base64: raw.toString("base64"), encoding }; }
  }
  if (b.length > MAX_BODY) return { $sha256: require("node:crypto").createHash("sha256").update(b).digest("hex"), bytes: b.length };
  const text = b.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(b)) return { $base64: b.toString("base64") };
  if (/json/i.test(type) || /^\s*[[{]/.test(text)) {
    try {
      const v = JSON.parse(text) as Json;
      if (JSON.stringify(v) === text && !special(v)) return v;
    } catch { /* not JSON after all */ }
  }
  return { $text: text };
}

const special = (v: Json): boolean => v !== null && typeof v === "object" && !Array.isArray(v) && ("$text" in v || "$base64" in v || "$sha256" in v);

export function unpackBody(v: Json | undefined): Buffer {
  if (v === undefined) return Buffer.alloc(0);
  if (special(v)) {
    const o = v as Obj;
    if (typeof o.$text === "string") return Buffer.from(o.$text, "utf8");
    if (typeof o.$base64 === "string") return Buffer.from(o.$base64, "base64");
    return Buffer.alloc(0);
  }
  return Buffer.from(JSON.stringify(v), "utf8");
}

function inflate(b: Buffer, encoding: string): Buffer {
  for (const e of encoding.toLowerCase().split(",").map((s) => s.trim()).reverse()) {
    if (e === "gzip" || e === "x-gzip") b = zlib.gunzipSync(b);
    else if (e === "deflate") b = (b[0] & 0x0f) === 8 ? zlib.inflateSync(b) : zlib.inflateRawSync(b);
    else if (e === "br") b = zlib.brotliDecompressSync(b);
    else if (e === "zstd" && (zlib as unknown as Record<string, (x: Buffer) => Buffer>).zstdDecompressSync) b = (zlib as unknown as Record<string, (x: Buffer) => Buffer>).zstdDecompressSync(b);
    else if (e && e !== "identity") throw new Error(`unknown encoding ${e}`);
  }
  return b;
}

/** Text that survives a trip through JSON, or base64 when it isn't text. */
export function packText(b: Buffer): Json {
  const s = b.toString("utf8");
  return Buffer.from(s, "utf8").equals(b) ? s : { $base64: b.toString("base64") };
}

export function unpackText(v: Json): Buffer {
  if (v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.$base64 === "string") return Buffer.from(v.$base64, "base64");
  return Buffer.from(typeof v === "string" ? v : String(v), "utf8");
}

/** JSON with short things on one line, so a row of a table is a row in the file. */
export function pretty(v: Json | undefined, indent = "", width = 110): string {
  if (v === undefined) return "null";
  const flat = inline(v);
  if (v === null || typeof v !== "object" || flat.length + indent.length <= width) return flat;
  const next = indent + "  ";
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) {
    const lines = [next];
    v.forEach((x, i) => {
      const s = JSON.stringify(x) + (i < v.length - 1 ? "," : "");
      if (lines[lines.length - 1].length > next.length && lines[lines.length - 1].length + s.length + 1 > width) lines.push(next);
      lines[lines.length - 1] += (lines[lines.length - 1].length > next.length ? " " : "") + s;
    });
    return `[\n${lines.join("\n")}\n${indent}]`;
  }
  if (Array.isArray(v)) return `[\n${v.map((x) => next + pretty(x, next, width)).join(",\n")}\n${indent}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  return `{\n${keys.map((k) => `${next}${JSON.stringify(k)}: ${pretty(v[k], next, width)}`).join(",\n")}\n${indent}}`;
}

function inline(v: Json): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(inline).join(", ")}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  return keys.length ? `{ ${keys.map((k) => `${JSON.stringify(k)}: ${inline(v[k])}`).join(", ")} }` : "{}";
}

/** A file name people can recognise: "003-GET-products-_id". */
export function fileName(n: number, request: string): string {
  const [method, url = "/"] = request.split(" ");
  const path = url.split("?")[0].split("/").filter(Boolean)
    .map((p) => (/^\d+$|^[0-9a-f-]{16,}$/i.test(p) ? "_id" : p.replace(/[^\w.-]+/g, "_").slice(0, 30))).slice(0, 5).join("-");
  return `${String(n).padStart(3, "0")}-${method}${path ? "-" + path : ""}.json`;
}
