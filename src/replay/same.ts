// When are two answers the same? Ids, tokens and times that the app makes up differ on every run. Ignoring every id and
// every date would hide real bugs, such as an answer that carries somebody else's id. So a value may differ only when
// the app made it up: it has the shape of something random, and it came neither from the request nor from a database.
// And it has to stay consistent: the id that was inserted is the id that comes back.
import type { Json } from "./format";

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HEX = /^[0-9a-f]{16,}$/i;
const HASH = /^\$(?:2[abxy]|argon2\w*|scrypt|5|6)\$/;
const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
const TOKEN = /^[\w+/=%.~-]{12,}$/;

export type Shape = "uuid" | "ulid" | "hex" | "hash" | "jwt" | "token" | "";

export function shape(s: string): Shape {
  if (s.length < 12) return "";
  if (UUID.test(s)) return "uuid";
  if (ULID.test(s) && /\d/.test(s)) return "ulid";
  if (HEX.test(s) && /\d/.test(s) && /[a-f]/i.test(s)) return "hex";
  if (HASH.test(s)) return "hash";
  if (JWT.test(s)) return "jwt";
  return TOKEN.test(s) && looksRandom(s) ? "token" : "";
}

/** Random text jumps between small letters, capitals and digits all the time. "product-image-2026" does not. */
function looksRandom(s: string): boolean {
  let jumps = 0, digits = 0, prev = -1;
  for (const ch of s) {
    const c = ch >= "a" && ch <= "z" ? 0 : ch >= "A" && ch <= "Z" ? 1 : ch >= "0" && ch <= "9" ? 2 : 3;
    if (c === 2) digits++;
    if (prev >= 0 && c !== prev) jumps++;
    prev = c;
  }
  return jumps / (s.length - 1) >= 0.28 && (digits > 0 || /[a-z]/.test(s) && /[A-Z]/.test(s)) && new Set(s).size >= Math.min(9, s.length * 0.5);
}

const ISO = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(?:Z|[+-]\d\d(?::?\d\d)?)?$/;
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d\d \w{3} \d{4} \d\d:\d\d:\d\d GMT$/;

export function timeOf(v: Json): number | null {
  if (typeof v === "string") {
    if (ISO.test(v) || HTTP_DATE.test(v)) { const t = Date.parse(v.replace(/^(\d{4}-\d\d-\d\d) /, "$1T")); return Number.isNaN(t) ? null : t; }
    if (/^1[5-9]\d{11}$|^2[0-4]\d{11}$/.test(v)) return Number(v);
    if (/^1[5-9]\d{8}$|^2[0-4]\d{8}$/.test(v)) return Number(v) * 1000;
    return null;
  }
  if (typeof v !== "number") return null;
  if (v >= 1.5e12 && v < 2.5e12) return v;
  if (v >= 1.5e9 && v < 2.5e9) return v * 1000;
  return null;
}

export interface Difference { at: string; was: Json | undefined; now: Json | undefined }

/** Which made-up value of the recording stands for which one of this run. */
export class Pairs {
  readonly now = new Map<string, string>();
  readonly was = new Map<string, string>();

  add(was: string, now: string): boolean {
    const a = this.now.get(was), b = this.was.get(now);
    if (a !== undefined || b !== undefined) return a === now && b === was;
    this.now.set(was, now);
    this.was.set(now, was);
    return true;
  }

  /** The recording's text with this run's made-up values in it. */
  toNow(s: string): string { return swap(s, this.now); }
  /** This run's text with the recording's made-up values in it. */
  toWas(s: string): string { return swap(s, this.was); }

  deep<T extends Json | undefined>(v: T, to: "toNow" | "toWas" = "toNow"): T {
    if (!this.now.size) return v;
    if (typeof v === "string") return this[to](v) as T;
    if (Array.isArray(v)) return v.map((x) => this.deep(x, to)) as unknown as T;
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [this[to](k), this.deep(x as Json, to)])) as unknown as T;
    return v;
  }
}

function swap(s: string, map: Map<string, string>): string {
  if (s.length < 12) return s;
  for (const [a, b] of map) {
    if (s.includes(a)) s = s.split(a).join(b);
    else if (/[%+/=:]/.test(a) || a.includes(" ")) { const ea = encodeURIComponent(a); if (ea !== a && s.includes(ea)) s = s.split(ea).join(encodeURIComponent(b)); }
  }
  return s;
}

export class Same {
  /** Everything the request and the databases said. A value from here is never made up. */
  private given = new Set<string>();

  constructor(readonly pairs = new Pairs(), private slack = 1500) {}

  know(v: Json | undefined, except?: Set<string>): void {
    strings(v, (x) => { if (!except?.has(x)) this.given.add(x); });
  }

  /** The strings in `v` that nobody had given the app yet. */
  notGiven(v: Json | undefined, into: Set<string>): void {
    strings(v, (x) => { if (!this.given.has(x)) into.add(x); });
  }

  text(was: string, now: string): boolean {
    if (was === now) return true;
    const bound = this.pairs.now.get(was);
    if (bound !== undefined) return bound === now;
    const a = timeOf(was), b = timeOf(now);
    if (a !== null && b !== null) return Math.abs(a - b) <= this.slack && was.length === now.length;
    const ka = shape(was), kb = shape(now);
    if (ka === "jwt" && kb === "jwt") return this.jwt(was, now) && this.pairs.add(was, now);
    if (ka && kb && (ka === kb || (ka !== "uuid" && kb !== "uuid")) && Math.abs(was.length - now.length) <= (ka === "token" || kb === "token" ? 8 : 0)) {
      return !this.given.has(was) && !this.given.has(now) && this.pairs.add(was, now);
    }
    // Something made up inside a longer text: "/orders/3f0c…/receipt", "sid=…; Path=/".
    const pa = parts(was), pb = parts(now);
    if (pa.length < 2 || pa.length !== pb.length || pa.length > 4000) return false;
    return pa.every((x, i) => x === pb[i] || (x.length > 9 && this.text(x, pb[i])));
  }

  private jwt(was: string, now: string): boolean {
    const read = (t: string): Json => { try { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8")) as Json; } catch { return null; } };
    return !this.compare(read(was), read(now)).length;
  }

  /** Everything that differs, with where it is. Stops after `max`. */
  compare(was: Json | undefined, now: Json | undefined, at = "", out: Difference[] = [], max = 200): Difference[] {
    if (out.length >= max || was === now) return out;
    if (typeof was === "string" && typeof now === "string") {
      if (!this.text(was, now) && !this.embedded(was, now)) out.push({ at, was, now });
    } else if (typeof was === "number" && typeof now === "number") {
      const a = timeOf(was), b = timeOf(now);
      if (a === null || b === null || Math.abs(a - b) > Math.max(this.slack, 1000)) out.push({ at, was, now });
    } else if (Array.isArray(was) && Array.isArray(now)) {
      const n = Math.max(was.length, now.length);
      for (let i = 0; i < n; i++) {
        if (i >= was.length) out.push({ at: `${at}[${i}]`, was: undefined, now: now[i] });
        else if (i >= now.length) out.push({ at: `${at}[${i}]`, was: was[i], now: undefined });
        else this.compare(was[i], now[i], `${at}[${i}]`, out, max);
      }
    } else if (was && now && typeof was === "object" && typeof now === "object" && !Array.isArray(was) && !Array.isArray(now)) {
      const left = new Set(Object.keys(now));
      for (const k of Object.keys(was)) {
        const key = left.has(k) ? k : left.has(this.pairs.now.get(k) || "\0") ? this.pairs.now.get(k)! : undefined;
        if (key === undefined) { out.push({ at: join(at, k), was: was[k], now: undefined }); continue; }
        left.delete(key);
        this.compare(was[k], now[key], join(at, k), out, max);
      }
      for (const k of left) out.push({ at: join(at, k), was: undefined, now: now[k] });
    } else out.push({ at, was, now });
    return out;
  }

  /** JSON kept in a string, the way caches and queues do it. */
  private embedded(was: string, now: string): boolean {
    if (!/^\s*[[{]/.test(was) || !/^\s*[[{]/.test(now)) return false;
    try { return !this.compare(JSON.parse(was), JSON.parse(now)).length; } catch { return false; }
  }
}

/** Every string in there that is long enough to be an id, and the words inside longer ones. */
function strings(v: Json | undefined, each: (s: string) => void): void {
  if (typeof v === "string") {
    if (v.length < 12) return;
    each(v);
    if (v.length < 20000) for (const w of parts(v)) if (w.length >= 12) each(w);
    if (/^\s*[[{]/.test(v)) { try { strings(JSON.parse(v), each); } catch { /* only looked like JSON */ } }
  } else if (Array.isArray(v)) for (const x of v) strings(x, each);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { strings(k, each); strings(x as Json, each); }
}

const parts = (s: string): string[] => s.split(/([\s/?&=;,"'<>(){}|#]+|(?<!\d): ?|:(?!\d))/).filter((x) => x !== "");
const join = (at: string, k: string): string => (/^[A-Za-z_$][\w$-]*$/.test(k) ? (at ? `${at}.${k}` : k) : `${at}[${JSON.stringify(k)}]`);
