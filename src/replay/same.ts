// When are two answers the same? Ids, tokens and times that the app makes up differ on every run. Ignoring every id and
// every date would hide real bugs, such as an answer that carries somebody else's id. So a value may differ only when
// the app made it up: it has the shape of something random, and it came neither from the request nor from a database.
// Short ones ("qzKqqr") have no shape. Those are learned by replaying once right after recording: what differs between
// two runs of the same code was made up. And it has to stay consistent: the id that was inserted is the id that comes back.
import type { Answer, Json, Obj } from "./format";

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

/** "summer-Offer24" and "winter-Offer25" look as random as a token, but chance doesn't write a word in the same place twice. */
function otherWord(a: string, b: string): boolean {
  const word = /^[A-Za-z][a-z]{3,}$/, small = /^[a-z]{4,}$/, x = a.split(/[^A-Za-z0-9]/), y = b.split(/[^A-Za-z0-9]/);
  const wordy = (s: string, parts: string[]): boolean => parts.reduce((n, p) => n + (word.test(p) ? p.length : 0), 0) * 3 >= s.length;
  const differ = (w: RegExp): boolean => x.some((p, i) => p !== y[i] && w.test(p) && w.test(y[i] || ""));
  return x.length > 1 && (differ(small) || (differ(word) && wordy(a, x) && wordy(b, y)));
}

/** "card-x7Kd9Q-big" and "card-x7Kd9Q-small": what looks random is the same in both, so the rest was not made up. */
function besideRandom(a: string, b: string): boolean {
  const inWord = (c: string | undefined): boolean => /[A-Za-z0-9]/.test(c || ""), most = Math.min(a.length, b.length);
  let p = 0, s = 0;
  while (p < most && a[p] === b[p]) p++;
  while (p > 0 && inWord(a[p - 1])) p--;
  while (s < most - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  while (s > 0 && inWord(a[a.length - s])) s--;
  const plain = /^(?:[A-Z]?[a-z]+|[A-Z]+|\d{1,6})$/;
  return p + s > 0 && plain.test(a.slice(p, a.length - s)) && plain.test(b.slice(p, b.length - s)) && (MIXED.test(a.slice(0, p)) || MIXED.test(a.slice(a.length - s)));
}

const VERSION = /(?:^|[^A-Za-z0-9])v?\d{1,4}\.\d{1,4}\.\d{1,4}(?![A-Za-z0-9])/;
const MIXED = /[a-z][A-Z\d]|[A-Z]\d|\d[A-Za-z]|[A-Z]{2}[a-z]/;
/** Random text jumps between small letters, capitals and digits all the time. "/images/shop-2026-01.js" does so only at its signs. */
function looksRandom(s: string): boolean {
  if (!MIXED.test(s) || VERSION.test(s)) return false;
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
  private now = new Map<string, string>();
  private was = new Map<string, string>();
  // The longest first: a signed cookie has the session's id in it, and has to be found before that is taken out.
  private sorted: { now?: Array<[string, string]>; was?: Array<[string, string]> } = {};

  add(was: string, now: string): boolean {
    const a = this.now.get(was), b = this.was.get(now);
    if (a !== undefined || b !== undefined) return a === now && b === was;
    this.now.set(was, now);
    this.was.set(now, was);
    this.sorted = {};
    return true;
  }

  of(was: string): string | undefined { return this.now.get(was); }

  /** Runs `f`. The pairs it found only stay when it returns true. */
  trying(f: () => boolean): boolean {
    const { now, was, sorted } = this;
    this.now = new Map(now);
    this.was = new Map(was);
    if (f()) return true;
    Object.assign(this, { now, was, sorted });
    return false;
  }

  private longest(to: "now" | "was"): Array<[string, string]> { return (this.sorted[to] ||= [...this[to]].sort((a, b) => b[0].length - a[0].length)); }

  /** The recording's text with this run's made-up values in it. */
  toNow(s: string): string { return swap(s, this.longest("now")); }
  /** This run's text with the recording's made-up values in it. */
  toWas(s: string): string { return swap(s, this.longest("was")); }

  deep<T extends Json | undefined>(v: T, to: "toNow" | "toWas" = "toNow"): T {
    if (!this.now.size) return v;
    if (typeof v === "string") return this[to](v) as T;
    if (Array.isArray(v)) return v.map((x) => this.deep(x, to)) as unknown as T;
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [this[to](k), this.deep(x as Json, to)])) as unknown as T;
    return v;
  }
}

const WORD = /[A-Za-z0-9]/;
function swap(s: string, map: Array<[string, string]>): string {
  if (s.length < SHORT) return s;
  for (const [a, b] of map) {
    if (s.includes(a)) {
      if (a.length >= 12) s = s.split(a).join(b);
      else {                               // a short one only counts as a whole word
        let out = "", from = 0;
        for (let i = s.indexOf(a); i >= 0; i = s.indexOf(a, i + a.length)) {
          if ((i > 0 && WORD.test(s[i - 1])) || (i + a.length < s.length && WORD.test(s[i + a.length]))) continue;
          out += s.slice(from, i) + b;
          from = i + a.length;
        }
        s = out + s.slice(from);
      }
    }
    else if (/[%+/=:]/.test(a) || a.includes(" ")) { const ea = encodeURIComponent(a); if (ea !== a && s.includes(ea)) s = s.split(ea).join(encodeURIComponent(b)); }
  }
  return s;
}

const BUILT = /(?:\/_next\/static\/|(?<![A-Za-z0-9])static\/(?:chunks|css|js|media)\/|\/_nuxt\/|\/_astro\/|\/assets\/)(?:[\w.@%~()[\]-]+\/)*([\w.@%~()[\]-]+)\.(?:js|mjs|css)\b/g;
const NAMED = /^[a-z]{3,}[-._]/i;     // "index-…" and "about-…" are two files
const MODULE = /-module__([\w-]{6})__/g;                  // Turbopack puts a hash of the folder in the names of classes
/** Not a word, nor a date or a version: another jquery-3.6.0.min.js is a change. */
const looksHashed = (s: string): boolean => s.length >= 8 && /[a-z]/i.test(s) && !/\d\.\d/.test(s) && (/\d/.test(s) || (/[a-z]/.test(s) && /[A-Z]/.test(s)));
/** "page-4f0a9b8c7d6e5f4a" and "page-90ab12cd34ef56a7" are one file, before and after a change. A hash can have a "-" in it too. */
function sameFile(x: string, y: string): boolean {
  if (x === y) return true;
  const [a, b] = [x, y].map((s) => s.replace(/(^|-)_/g, "$1"));
  if (a.length !== b.length) return false;
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  let i = Math.min(same, a.length - 8);
  while (i > 0 && !/[-._]/.test(a[i - 1])) i--;
  return a === b || (i >= 0 && looksHashed(a.slice(i)) && looksHashed(b.slice(i)) && !(NAMED.test(a.slice(i)) && NAMED.test(b.slice(i))));
}
/** Bundlers name a file after what is in it, so every change to a script renames it in all pages. Gives `now` the names of `was`. */
export function renamed(was: string, now: string): string {
  const swap = (names: RegExp, same: (a: RegExpMatchArray, b: RegExpMatchArray) => boolean): void => {
    const a = [...was.matchAll(names)], b = a.length ? [...now.matchAll(names)] : [], to = new Map<string, string>(), from = new Map<string, string>();
    if (!a.length || a.length !== b.length) return;
    for (const [i, x] of a.entries()) {
      const y = b[i][0];
      if (!same(x, b[i]) || (to.get(x[0]) ?? y) !== y || (from.get(y) ?? x[0]) !== x[0]) return;
      to.set(x[0], y); from.set(y, x[0]);
    }
    now = now.replace(names, (y) => from.get(y)!);
  };
  const folder = (m: RegExpMatchArray): string => { const i = m[0].lastIndexOf(m[1]); return m[0].slice(0, i) + m[0].slice(i + m[1].length); };
  swap(BUILT, (a, b) => folder(a) === folder(b) && sameFile(a[1], b[1]));
  swap(MODULE, () => true);
  return now;
}

export class Same {
  /** Everything the request and the databases said. A value from here is never made up. */
  private given = new Set<string>();

  /** `slack`: how far apart two times of the same moment may be. `made`: what this app was seen to make up, whatever it looks like. */
  constructor(readonly pairs = new Pairs(), private slack = (): number => 1500, private made: ReadonlySet<string> = new Set()) {}

  know(v: Json | undefined, except?: Set<string>): void {
    strings(v, (x) => { if (!except?.has(x)) this.given.add(x); });
  }

  /** The strings in `v` that nobody had given the app yet. */
  notGiven(v: Json | undefined, into: Set<string>): void {
    strings(v, (x) => { if (!this.given.has(x)) into.add(x); });
  }

  text(was: string, now: string): boolean {
    if (was === now) return true;
    const bound = this.pairs.of(was);
    if (bound !== undefined) return bound === now;
    const a = timeOf(was), b = timeOf(now);
    if (a !== null && b !== null) return Math.abs(a - b) <= this.slack() && was.length === now.length;
    const fresh = !this.given.has(was) && !this.given.has(now);
    if (this.made.has(was)) return fresh && this.pairs.add(was, now);
    const ka = shape(was), kb = shape(now);
    if (ka === "jwt" && kb === "jwt") return this.inside(was, now) && this.pairs.add(was, now);
    // A session or a cursor kept as base64 text looks random, but it says something: compare that.
    const x = opened(was), y = opened(now);
    if (x !== undefined && y !== undefined) return !this.compare(x, y).length && this.pairs.add(was, now);
    if (ka === "token" && kb === "token" && this.pairs.trying(() => this.piece(was, now))) return true;
    const la = unescaped(was).length, lb = unescaped(now).length;
    if (ka && kb && !otherWord(was, now) && !besideRandom(was, now) && (ka === kb || (ka !== "uuid" && kb !== "uuid")) && Math.abs(la - lb) <= (ka === "token" || kb === "token" ? 8 : 0)) {
      return fresh && this.pairs.add(was, now);
    }
    // Something made up inside a longer text: "/orders/3f0c…/receipt", "sid=…; Path=/".
    const both = split(was, now);
    return both !== null && both.every(([p, q]) => p === q || (p.length >= SHORT && this.text(p, q)));
  }

  /** "sid=s%3Aid.signature" as a whole looks random too. But the id in it is what the database knows. */
  private piece(was: string, now: string): boolean {
    const name = was.match(/^(?:[\w.$-]{1,60}=)?(?:s%3A|s:)?/i)![0], a = was.slice(name.length).split("."), b = now.slice(name.length).split(".");
    return now.startsWith(name) && (name !== "" || a.length > 1) && a.length === b.length && a.every((p, i) => p === b[i] || (p.length >= SHORT && this.text(p, b[i])));
  }

  /** Two login tokens are alike when they say the same. */
  private inside(was: string, now: string): boolean {
    const read = (t: string): Json => t.split(".").slice(0, 2).map((x) => opened(x) ?? x);
    return !this.compare(read(was), read(now)).length;
  }

  /** Everything that differs, with where it is. Stops after `max`. */
  compare(was: Json | undefined, now: Json | undefined, at = "", out: Difference[] = [], max = 200, varies?: string[]): Difference[] {
    if (out.length >= max || was === now || varies?.includes(at)) return out;
    if (typeof was === "string" && typeof now === "string") {
      now = renamed(was, now);
      if (!this.text(was, now) && !this.embedded(was, now)) out.push({ at, was, now });
    } else if (typeof was === "number" && typeof now === "number") {
      const a = timeOf(was), b = timeOf(now);
      if (a === null || b === null || Math.abs(a - b) > this.slack()) out.push({ at, was, now });
    } else if (Array.isArray(was) && Array.isArray(now)) {
      const n = Math.max(was.length, now.length);
      for (let i = 0; i < n; i++) {
        if (i >= was.length) out.push({ at: `${at}[${i}]`, was: undefined, now: now[i] });
        else if (i >= now.length) out.push({ at: `${at}[${i}]`, was: was[i], now: undefined });
        else this.compare(was[i], now[i], `${at}[${i}]`, out, max, varies);
      }
    } else if (was && now && typeof was === "object" && typeof now === "object" && !Array.isArray(was) && !Array.isArray(now)) {
      const left = new Set(Object.keys(now));
      for (const k of Object.keys(was)) {
        const key = left.has(k) ? k : left.has(this.pairs.of(k) || "\0") ? this.pairs.of(k)! : undefined;
        if (key === undefined) { out.push({ at: join(at, k), was: was[k], now: undefined }); continue; }
        left.delete(key);
        this.compare(was[k], now[key], join(at, k), out, max, varies);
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
    if (v.length < SHORT) return;
    each(v);
    if (v.length < 20000) for (const w of parts(v)) if (w.length >= SHORT) each(w);
    if (/^\s*[[{]/.test(v)) { try { strings(JSON.parse(v), each); } catch { /* only looked like JSON */ } } else strings(opened(v), each);
  } else if (Array.isArray(v)) for (const x of v) strings(x, each);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { strings(k, each); strings(x as Json, each); }
}

/** The shortest text that can be somebody's id. */
const SHORT = 5;

const DATE = /(\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d(?::?\d\d)?)?|\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d\d \w{3} \d{4} \d\d:\d\d:\d\d GMT)/;
const cutAt = (r: RegExp) => (s: string): string[] => s.split(DATE).flatMap((x, i) => (i % 2 ? [x] : x.split(r))).filter((x) => x !== "");
const parts = cutAt(/([\s/?&=;,"'<>(){}|#\\]+|(?<!\d): ?|:(?!\d))/);
// From wide to narrow. A signature in base64 has a "/" here and there, so a cookie is not cut at those before it is cut at its dots.
const CUTS = [cutAt(/([\s;,"'<>(){}|\\]+)/), cutAt(/([.:~!$*@]+)/), parts, cutAt(/([_-]+)/)];

/** The text with everything random in it replaced by what kind of thing it is, so two runs can be compared. */
export function faceless(v: Json | undefined): Json {
  if (typeof v === "string") return v.length < 200_000 ? face(v) : v;
  if (Array.isArray(v)) return v.map(faceless);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, faceless(x)]));
  return v ?? null;
}
function face(s: string, from = 0): string {
  if (timeOf(s) !== null) return "time";
  const kind = shape(s);
  if (kind) return kind;
  if (s.length < SHORT) return s;
  for (let i = from; i < CUTS.length; i++) { const a = CUTS[i](s); if (a.length > 1) return a.map((x) => face(x, i)).join(""); }
  return s;
}

/** Both texts cut at the same places, or null when they are not built the same way. */
function split(was: string, now: string): Array<[string, string]> | null {
  for (const cut of CUTS) {
    const a = cut(was);
    if (a.length < 2 || a.length > 4000) continue;
    const b = cut(now);
    if (a.length === b.length) return a.map((x, i) => [x, b[i]]);
  }
  return null;
}

const unescaped = (s: string): string => { if (!s.includes("%")) return s; try { return decodeURIComponent(s); } catch { return s; } };

/** JSON that was packed as base64 to travel in a cookie, a token or a link. */
function opened(s: string): Json | undefined {
  const x = unescaped(s);
  if (x.length < 8 || !/^(?:ey|W[1-9yz]|e[yw3])[\w+/-]*={0,2}$/.test(x)) return undefined;
  try { const v = JSON.parse(Buffer.from(x, "base64").toString("utf8")) as Json; return v && typeof v === "object" ? v : undefined; } catch { return undefined; }
}

const MEASURED = /^(?:took|elapsed|(?:response|query|search|exec|execution|process|processing|request|render|elapsed)[-_ ]?(?:time|duration)|(?:took|elapsed|(?:response|query|search|exec|execution|process|processing|request|render|elapsed)[-_ ]?(?:time|duration)?)[-_ ]?(?:in[-_ ]?)?(?:ms|millis|seconds|secs))$/i;
const PERHAPS = /^(?:time|duration|runtime|latency)$/i;

/**
 * "took": 12 and "time": "0.01" say how long the answer took. Two runs can give the same by luck, so comparing them doesn't
 * show it. The name has to say it, and the number has to fit how long the request really took. A "duration" of 30 is most
 * likely that of a film, so a name like that needs a fraction as well, and nothing that a database said is taken for one.
 */
export function durations(r: { calls: Array<{ answer: Json }>; body?: Json; response: { headers: Obj; body?: Json }; took: number }): string[] {
  const given = new Set<string>(), out: string[] = [];
  const gather = (v: Json | undefined): void => {
    if (typeof v === "number" || (typeof v === "string" && v.length < 16)) given.add(String(v));
    else if (typeof v === "string") { if (/^\s*[[{]/.test(v)) try { gather(JSON.parse(v) as Json); } catch { /* only looked like JSON */ } }
    else if (v && typeof v === "object") for (const x of Object.values(v)) gather(x);
  };
  gather(r.body);
  for (const c of r.calls) gather(c.answer);
  const fits = (n: number): boolean => n === 0 || (n >= r.took * 0.1 && n <= r.took + 10);
  const look = (v: Json | undefined, at: string): void => {
    if (Array.isArray(v)) v.slice(0, 50).forEach((x, i) => look(x, `${at}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      const name = k.replace(/^x-/i, ""), sure = MEASURED.test(name);
      const m = (sure || PERHAPS.test(name)) && !given.has(String(x)) && (typeof x === "number" || typeof x === "string") ? String(x).match(/^(\d+(\.\d+)?)\s*(ms|s)?$/) : null;
      if (m && (sure || m[2] || m[3]) && ((m[3] !== "s" && fits(Number(m[1]))) || (m[3] !== "ms" && fits(Number(m[1]) * 1000)))) out.push(join(at, k)); else look(x, join(at, k));
    }
  };
  look(r.response.headers, "headers");
  look(r.response.body, "body");
  return out;
}

/**
 * The same code gave `was` and then `now`. Which part of it did it make up? Only something that can be recognised
 * elsewhere counts: "12" in "took 12 ms" is just different every time.
 */
export function madeUp(was: string, now: string, out: string[] = []): string[] {
  if (was === now || timeOf(was) !== null) return out;
  const x = opened(was), y = opened(now);
  if (x !== undefined && y !== undefined) return pairUp(x, y, out);
  for (const cut of CUTS) {
    const a = cut(was), b = cut(now);
    if (a.length < 2 || a.length !== b.length) continue;
    // "ord_x7Qp" keeps its "ord". When nothing stays the same, the sign was only part of something random.
    if ((cut === CUTS[1] || cut === CUTS[3]) && !a.some((p, i) => p === b[i] && /[A-Za-z0-9]/.test(p))) continue;
    a.forEach((p, i) => madeUp(p, b[i], out));
    return out;
  }
  if (was.length >= SHORT && !/^[\d.,]+$/.test(was) && Math.abs(was.length - now.length) <= 8) out.push(was);
  return out;
}

function pairUp(was: Json | undefined, now: Json | undefined, out: string[]): string[] {
  if (typeof was === "string" && typeof now === "string") return madeUp(was, now, out);
  if (was && now && typeof was === "object" && typeof now === "object") for (const k of Object.keys(was)) pairUp((was as Obj)[k], (now as Obj)[k], out);
  return out;
}

const join = (at: string, k: string): string => (/^[A-Za-z_$][\w$-]*$/.test(k) ? (at ? `${at}.${k}` : k) : `${at}[${JSON.stringify(k)}]`);

const HEADERS_THAT_FOLLOW = new Set(["date", "connection", "keep-alive", "content-length", "transfer-encoding", "etag", "content-encoding", "x-ctrlwhy-request"]);

/** The answer without what only follows from it, and without what this app never gives the same way twice. */
export function clean(a: Answer, varies: string[] = []): Answer {
  const headers: Obj = {};
  for (const [k, v] of Object.entries(a.headers)) if (!HEADERS_THAT_FOLLOW.has(k)) headers[k] = v;
  const copy = JSON.parse(JSON.stringify({ status: a.status, headers, body: a.body })) as unknown as Answer;
  for (const v of varies) drop(copy as unknown as Json, v);
  return copy;
}

const stepsOf = (where: string): string[] => [...where.matchAll(/\[(\d+|\*|"(?:[^"\\]|\\.)*")\]|([^.[\]]+)/g)].map((m) => (m[2] !== undefined ? m[2] : m[1].startsWith('"') ? JSON.parse(m[1]) as string : m[1]));

function drop(v: Json, where: string): void {
  const steps = stepsOf(where);
  const go = (x: Json, i: number): void => {
    if (!x || typeof x !== "object") return;
    const keys = steps[i] === "*" ? Object.keys(x) : [steps[i]];
    for (const k of keys) {
      if (i === steps.length - 1) { if (k in x) (x as Obj)[k] = "varies"; } else go((x as Obj)[k], i + 1);
    }
  };
  if (steps.length) go(v, 0);
}

/** What an answer has at "body.items[0].price". */
export const valueAt = (a: Answer, where: string): Json | undefined =>
  stepsOf(where).reduce<Json | undefined>((x, k) => (x && typeof x === "object" ? (x as Obj)[k] : undefined), a as unknown as Json);

/** Nothing of the body is compared any more. */
export function allVaries(r: { response: Answer; varies?: string[] }): boolean {
  const left = (v: Json | undefined): boolean => (v && typeof v === "object" ? (Object.values(v) as Json[]).some(left) : v !== undefined && v !== "varies");
  return r.response.body !== undefined && !left(clean(r.response, r.varies).body);
}

const TIMED = /(?:^|[-_])(?:ms|millis|seconds|secs|time|took|elapsed|duration|latency|uptime|runtime|age|ago)$|(?:Ms|MS|Millis|Seconds|Secs|Time|Took|Elapsed|Duration|Latency|Uptime|Runtime|Age|Ago)$/;
const BESIDE = /^headers\b.*(?:rate-?limit|retry-after|x-cache|x-served-by|\bage\b|timing|x-(?:response|runtime|request))/i;
/**
 * Two replays gave the same, and it isn't what was recorded. Then it isn't different by itself: the replay lacks something.
 * How long things took can be alike twice by luck, and headers that count requests follow from which ones were kept.
 */
export function tellsNothing(at: string, was: Json | undefined, now: Json | undefined): boolean {
  const last = stepsOf(at).pop() || "";
  if (BESIDE.test(at) || (TIMED.test(last) && [was, now].every((v) => v === undefined || /^[\d.]+\s*\w{0,3}$/.test(String(v))))) return true;
  const words = (v: Json | undefined): string => String(v).replace(/\d+(?:\.\d+)?/g, "0");
  return typeof was === "string" && typeof now === "string" && /\d\s?(?:ms|µs|s|secs?|seconds?|minutes?)\b/i.test(was) && words(was) === words(now);
}
