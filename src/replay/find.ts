// Which recorded answer belongs to what the app asks now?
import type { Call, Json, Recording } from "./format";
import { Pairs, Same, type Difference } from "./same";

export interface Asked { to: string; ask: string; with?: Json; fresh?: boolean }
export interface Changed { was: Asked; now: Asked; differs: Difference[]; at?: number }

/** What a replayed request did besides answering. */
export interface Seen {
  calls: number;
  missing: Asked[];     // recorded, and no longer asked
  extra: Asked[];       // asked more often than recorded, or (`fresh`) a new write that has the same answer everywhere
  changed: Changed[];   // the closest recorded call, answered with what that one got
  unknown: Asked[];     // nothing like it in the recording
  beside?: Asked[];     // the same, but perhaps asked by a job in the background
}

const READS: Record<string, RegExp> = {
  sql: /^\s*(?:\/\*[\s\S]*?\*\/\s*)?(?:select|show|pragma|explain|values|table|set|describe|desc|with(?![\s\S]*\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from)\b))\b(?![\s\S]*\binto\s+outfile\b)/i,
  redis: /^(?:GET|MGET|HGET|HMGET|HGETALL|HKEYS|HVALS|HLEN|HEXISTS|EXISTS|TTL|PTTL|TYPE|STRLEN|GETRANGE|KEYS|SCAN|HSCAN|SSCAN|ZSCAN|SMEMBERS|SISMEMBER|SMISMEMBER|SCARD|LRANGE|LLEN|LINDEX|ZRANGE\w*|ZREVRANGE\w*|ZSCORE|ZMSCORE|ZCARD|ZCOUNT|ZRANK|ZREVRANK|XRANGE|XREVRANGE|XLEN|XINFO\b.*|XREAD|PING|DBSIZE|TIME|SCRIPT EXISTS|SCRIPT LOAD|JSON\.GET|JSON\.MGET|FT\.SEARCH)$/i,
  http: /^(?:GET|HEAD|OPTIONS) /,
  dns: /^/,
  grpc: /\/(?:Batch|Run|Stream)?(?:Get|List|Read|Search|Find|Fetch|Look[uU]p|Query|Count|Check|Describe|Watch|Show|Listen)/,
  prisma: /^(?:find|aggregate|groupBy|count|begin|dmmf)/,
  mongodb: /^(?:find|aggregate|count|distinct|getMore|listCollections|listIndexes|hello|ping|killCursors|explain)\b/,
};

const SQL = new Set(["postgres", "mysql", "sqlite"]);

/** A call that changes something out there. Those matter even when the answer to the user stays the same. */
export function writes(c: Asked): boolean {
  if (c.to === "prisma" && /^(?:queryRaw|batch of)/.test(c.ask)) return c.ask.startsWith("batch") ? c.ask.slice(9).split(", ").some((x) => !READS.prisma.test(x)) : !READS.sql.test(String((c.with as { arguments?: { query?: string } })?.arguments?.query || ""));
  const kind = SQL.has(c.to) ? "sql" : c.to;
  if (kind === "mongodb" && /^aggregate\b/.test(c.ask) && /\$(?:out|merge)"/.test(JSON.stringify(c.with ?? null))) return true;
  return READS[kind] ? !READS[kind].test(c.ask) : true;
}

/** What a driver asks once per connection: "select version()", "SHOW server_encoding". Pools open connections whenever
 *  they like, so these belong to no request. */
export function setsUp(c: Asked): boolean {
  if (c.to === "prisma") return c.ask === "dmmf";
  if (!SQL.has(c.to)) return false;
  if (!READS.sql.test(c.ask) || /\b(?:nextval|setval|random|rand|uuid\w*|gen_\w+|now|pg_(?:advisory|notify|try)\w*|get_lock)\s*\(/i.test(c.ask)) return false;
  const from = [...c.ask.matchAll(/\b(?:from|join)\s+["`]?([\w.]+)/gi)].map((m) => m[1]);
  return from.every((t) => /^(?:pg_|information_schema)/i.test(t)) && !(from.length === 0 && Array.isArray(c.with) && c.with.length > 0);
}

/** Opening and closing a transaction has the same answer in every app, so it never needs a recording. */
export function stepOf(c: Asked): string {
  if (c.to === "mongodb") return c.ask.match(/^(?:commit|abort)Transaction\b/)?.[0] || "";
  if (!SQL.has(c.to)) return "";
  const m = c.ask.match(/^\s*(begin|start\s+transaction|commit|end|rollback(?:\s+(?:work\s+|transaction\s+)?to\b)?|abort|savepoint|release)\b[^;]*;?\s*$/i);
  const w = m ? m[1].replace(/\s+/g, " ").toUpperCase() : "";
  return w.startsWith("ROLLBACK ") ? "ROLLBACK TO" : w === "END" ? "COMMIT" : w === "ABORT" ? "ROLLBACK" : w;
}
/** The ones that keep what was written: more of them than recorded changes nothing that is stored. */
export const keeps = (c: Asked): boolean => /^(?:BEGIN|START TRANSACTION|COMMIT|SAVEPOINT|RELEASE|commitTransaction)$/.test(stepOf(c));
const stepped = (c: Asked, step: string): Call => ({ to: c.to, ask: c.ask, with: c.with, answer: c.to === "postgres" ? { done: step.replace(/ TO$/, "") } : c.to === "mongodb" ? { ok: 1 } : {} });

/**
 * What a write is told that nobody reads anything back from. In a request it is reported, and what the request answers can
 * still be compared. While the app starts (a new job is registered, a table is added) it is no news at all.
 */
function unread(c: Asked, starting: boolean): Json | undefined {
  if (!SQL.has(c.to) || /\breturning\b/i.test(c.ask) || (!starting && c.to !== "postgres")) return undefined;
  const [, verb, what] = c.ask.match(/^\s*(?:\/\*[\s\S]*?\*\/\s*)?(insert|update|delete|create|alter|drop|truncate)\s+(?:(?:or\s+replace|unique|temp(?:orary)?|materialized)\s+)*(\w+)/i) || [];
  if (!verb || (!starting && verb.toLowerCase() !== "insert")) return undefined;
  if (c.to !== "postgres") return c.to === "mysql" ? { changed: 1 } : {};
  return { done: /insert/i.test(verb) ? "INSERT 0 1" : /update|delete/i.test(verb) ? `${verb.toUpperCase()} 1` : `${verb} ${what}`.toUpperCase() };
}

const squeeze = (s: string): string => s.replace(/\s+/g, " ").trim();
const bag = (s: string): string[] => squeeze(s).toLowerCase().match(/[a-z_][\w.]*|\d+|[^\s\w]/g) || [];

/** How alike two statements are, 0 to 1. */
export function alike(a: string, b: string): number {
  if (a === b) return 1;
  const x = bag(a), y = bag(b);
  if (!x.length || !y.length) return 0;
  const left = new Map<string, number>();
  for (const w of x) left.set(w, (left.get(w) || 0) + 1);
  let hit = 0;
  for (const w of y) { const n = left.get(w) || 0; if (n) { hit++; left.set(w, n - 1); } }
  return (2 * hit) / (x.length + y.length);
}

/** What a query gives back: "id, name" in "select id, name from people". */
const gives = (sql: string): string => squeeze(sql).match(/^\s*select (.*?) from\b/i)?.[1] || "";

const thing = (c: Asked): string => {
  if (c.to === "http") return c.ask.split("?")[0];
  if (SQL.has(c.to)) {
    const s = squeeze(c.ask).toLowerCase();
    return `${s.split(" ")[0]} ${s.match(/\b(?:from|into|update|table)\s+(?:only\s+)?["`]?([\w."`]+)/)?.[1] || ""}`.replace(/["`]/g, "");
  }
  if (c.to === "mongodb" || c.to === "prisma" || c.to === "dns" || c.to === "grpc") return c.ask;
  return `${c.ask} ${Array.isArray(c.with) ? String(c.with[0]).split(":")[0] : ""}`;
};

export class Finder {
  private used: boolean[];
  readonly seen: Seen = { calls: 0, missing: [], extra: [], changed: [], unknown: [] };

  constructor(readonly calls: Call[], readonly same: Same, private boot?: Finder) {
    this.used = calls.map(() => false);
  }

  find(to: string, ask: string, args: Json | undefined, lost = false): Call | undefined {
    this.seen.calls++;
    const list = this.calls;
    const free = (i: number): boolean => !this.used[i];
    const use = (i: number): Call => { this.used[i] = true; return this.answer(list[i]); };
    const text = (c: Call): boolean => c.to === to && (c.ask === ask || this.same.pairs.toNow(c.ask) === ask);
    const json = JSON.stringify(args);
    let i = list.findIndex((c, n) => free(n) && text(c) && JSON.stringify(this.same.pairs.deep(c.with)) === json);
    if (i >= 0) return use(i);
    i = list.findIndex((c, n) => free(n) && text(c) && this.tries(c.with, args, c.varies));
    if (i >= 0) return use(i);
    const step = stepOf({ to, ask });
    if (step) {
      i = list.findIndex((c, n) => free(n) && c.to === to && stepOf(c) === step);
      if (i >= 0) return use(i);
      if (!lost) this.seen.extra.push({ to, ask, fresh: !list.some((c) => c.to === to && stepOf(c) === step) });
      return stepped({ to, ask, with: args }, step);
    }
    const flat = squeeze(ask);
    i = list.findIndex((c, n) => free(n) && c.to === to && (c.varies?.includes("ask") ? alike(c.ask, ask) > 0.8 : this.same.text(squeeze(c.ask), flat)) && this.tries(c.with, args, c.varies));
    if (i >= 0) return use(i);
    // Asked before with the same words: the answer is known, but it is one call more than there was.
    i = list.findIndex((c) => text(c) && this.tries(c.with, args, c.varies));
    if (i >= 0 && setsUp(list[i])) return this.answer(list[i]);
    if (i >= 0) { this.seen.extra.push({ to, ask, with: args }); return this.answer(list[i]); }
    const old = this.boot?.known(to, ask, args);
    if (old) return old;
    if (lost) { const c = this.boot?.known(to, ask, args); if (c) return c; }
    // Something close: the app asks for it differently now. It gets the old answer, and the change is reported.
    const what = thing({ to, ask, with: args });
    let best = -1, top = 0.55;
    list.forEach((c, n) => {
      if (!free(n) || c.to !== to || thing(c) !== what) return;
      // Rows with other columns are no answer, however alike the rest of the two queries is.
      if (SQL.has(to) && c.ask !== ask && gives(c.ask) && gives(ask) && alike(gives(c.ask), gives(ask)) < 0.4) return;
      const s = 0.8 * alike(c.ask, ask) + 0.2 * alike(JSON.stringify(c.with ?? ""), json ?? "");
      if (s > top) { top = s; best = n; }
    });
    if (best >= 0) {
      const c = list[best];
      const differs = this.same.compare({ ask: squeeze(c.ask), ...(c.with === undefined ? {} : { with: c.with }) }, { ask: flat, ...(args === undefined ? {} : { with: args }) });
      this.seen.changed.push({ was: bare(c), now: { to, ask, with: args }, differs, at: best });
      return use(best);
    }
    if (lost && this.boot) {
      const c = this.boot.find(to, ask, args);
      if (!c) (this.seen.beside ||= []).push({ to, ask, with: args });
      return c;
    }
    const told = unread({ to, ask }, !this.boot);
    if (told) { this.seen.extra.push({ to, ask, with: args, fresh: true }); return { to, ask, with: args, answer: told }; }
    this.seen.unknown.push({ to, ask, with: args });
    return undefined;
  }

  /** The first call that says the same, used or not, without counting anything. */
  known(to: string, ask: string, args: Json | undefined): Call | undefined {
    const json = JSON.stringify(args);
    const c = this.calls.find((x) => x.to === to && x.ask === ask && JSON.stringify(x.with) === json)
      || this.calls.find((x) => x.to === to && squeeze(x.ask) === squeeze(ask) && this.tries(x.with, args));
    return c && this.answer(c);
  }

  peek(to: string, ask: string): Call | undefined {
    const c = this.calls.find((x) => x.to === to && (x.ask === ask || squeeze(x.ask) === squeeze(ask))) || this.boot?.peek(to, ask);
    if (c) return c;
    const step = stepOf({ to, ask });
    if (step) return stepped({ to, ask }, step);
    const what = thing({ to, ask });
    let best: Call | undefined, top = 0.6;
    for (const x of to === "redis" ? [] : this.calls) if (x.to === to && thing(x) === what) { const s = alike(x.ask, ask); if (s > top) { top = s; best = x; } }
    const told = best ? undefined : unread({ to, ask }, !this.boot);
    return told ? { to, ask, answer: told } : best;
  }

  finish(): Seen {
    this.calls.forEach((c, i) => { if (!this.used[i] && !setsUp(c)) this.seen.missing.push(bare(c)); });
    return this.seen;
  }

  left(): number { return this.calls.filter((c, i) => !this.used[i] && !setsUp(c)).length; }

  private answer(c: Call): Call { return { ...c, answer: this.same.pairs.deep(c.answer) }; }

  /** Equal but for made-up values. Pairs found on the way only stay when everything fits. */
  private tries(was: Json | undefined, now: Json | undefined, varies?: string[]): boolean {
    if (was === undefined && now === undefined) return true;
    return this.same.pairs.trying(() => !this.same.compare(was, now, "with", [], 1, varies).length);
  }
}

const bare = (c: Call): Asked => ({ to: c.to, ask: c.ask, with: c.with });

/** Everything the app was given while it answered this request. */
export function given(r: Recording, pairs: Pairs, slack: () => number): Same {
  const s = new Same(pairs, slack, new Set(r.made));
  s.know(r.request);
  s.know(r.headers);
  s.know(r.body);
  // An id the app made up and stored comes back in the answer. It is still the app's own.
  const own = new Set<string>();
  for (const c of r.calls) { s.notGiven([c.ask, c.with ?? null], own); s.know(c.answer, own); }
  return s;
}
