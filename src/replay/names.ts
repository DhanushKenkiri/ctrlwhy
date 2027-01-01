// Questions the app asks the name server itself: "does this domain exist?", "where is my database cluster?".
// Those that Node asks on its own while it opens a connection are not the app's, and are left alone.
import type { Call, Json } from "./format";

type Fn = (...a: unknown[]) => unknown;
const ASKS = ["lookup", "lookupService", "reverse", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTlsa", "resolveTxt"];

let quiet = 0;
/** What is looked up during `f` belongs to a connection, not to the app. */
export function notTheApp<T>(f: () => T): T { quiet++; try { return f(); } finally { quiet--; } }

/** `who`: the request that is asking now. An answer can arrive after that request is over, while another one is open. */
export interface Names { heard?(call: Call, who?: unknown): void; who?(): unknown; find?(ask: string, args: Json | undefined): Call | undefined; cannot?(what: string): void; peek?(ask: string): Call | undefined }

interface Told { error?: { message: string; code?: string }; told?: Json[] }

export function watchNames(o: Names): void {
  const dns = require("node:dns") as Record<string, unknown> & { Resolver: { prototype: Record<string, unknown> }; promises: Record<string, unknown> & { Resolver: { prototype: Record<string, unknown> } } };
  for (const holder of [dns, dns.Resolver.prototype, dns.promises, dns.promises.Resolver.prototype]) {
    const promised = holder === dns.promises || holder === dns.promises.Resolver.prototype;
    for (const name of ASKS) {
      const real = holder[name] as Fn | undefined;
      if (typeof real !== "function") continue;
      const mine = function (this: unknown, ...a: unknown[]): unknown {
        const cb = promised ? undefined : a[a.length - 1] as Fn;
        const given = promised ? a : a.slice(0, -1);
        if (quiet || (!promised && typeof cb !== "function")) return real.apply(this, a);
        const ask = `${name} ${String(given[0])}`;
        const more = given.slice(1).filter((x) => x !== undefined);
        const args = more.length ? JSON.parse(JSON.stringify(more)) as Json : undefined;
        const call = (answer: Told): Call => ({ to: "dns", ask, ...(args === undefined ? {} : { with: args }), answer: answer as Json });
        if (o.find) {
          if (/^(?:localhost|127\.0\.0\.1|::1)$/.test(String(given[0]))) return real.apply(this, a);
          const got = o.find(ask, args)?.answer as Told | undefined;
          const error = got ? got.error : { message: `${name} ${String(given[0])}: not in the Ctrl+Why recording`, code: "ENOTFOUND" };
          const e = error && Object.assign(new Error(error.message), { code: error.code, syscall: name, hostname: String(given[0]) });
          if (promised) return e ? Promise.reject(e) : Promise.resolve(got!.told![0]);
          setImmediate(() => { if (e) cb!(e); else cb!(null, ...got!.told!); });
          return {};
        }
        const who = o.who?.();
        const failed = (e: NodeJS.ErrnoException): Told => ({ error: { message: e.message, code: e.code } });
        if (promised) {
          const p = real.apply(this, a) as Promise<Json>;
          p.then((v) => o.heard!(call({ told: [v] }), who), (e: NodeJS.ErrnoException) => o.heard!(call(failed(e)), who));
          return p;
        }
        return real.apply(this, [...given, (e: NodeJS.ErrnoException | null, ...told: Json[]) => { o.heard!(call(e ? failed(e) : { told }), who); cb!(e, ...told); }]);
      };
      // promisify(dns.lookup) gives an object, not the first value, because Node says so in this list.
      for (const s of Object.getOwnPropertySymbols(real)) Object.defineProperty(mine, s, Object.getOwnPropertyDescriptor(real, s)!);
      try { holder[name] = mine; } catch { /* sealed: it stays as it is */ }
    }
  }
}
