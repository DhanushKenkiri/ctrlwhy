// Some servers prove to the app that they know the password too (SCRAM). While replaying there is no such server, and the
// password is in no file of ours. But the app works out a key from it in this very process, with a salt we chose, so that
// key is caught as it is made. It is kept in memory only.
import { createHash, createHmac } from "node:crypto";

const salts = new Set<string>();
const keys = new Map<string, Buffer>();

/** A salt that belongs to this user, so that the app's own cache of keys keeps working. */
export function saltFor(user: string): string {
  const s = createHash("sha256").update("ctrlwhy " + user).digest().subarray(0, 16).toString("base64");
  salts.add(s);
  return s;
}

export function serverSignature(hash: "sha1" | "sha256", salt: string, message: string): string | null {
  const key = keys.get(salt);
  if (!key) return null;
  const server = createHmac(hash, key).update("Server Key").digest();
  return createHmac(hash, server).update(message).digest("base64");
}

const note = (salt: unknown, key: unknown): void => {
  try {
    const s = typeof salt === "string" ? Buffer.from(salt).toString("base64") : Buffer.from(salt instanceof ArrayBuffer ? new Uint8Array(salt) : salt as Uint8Array).toString("base64");
    if (salts.has(s)) keys.set(s, Buffer.from(key instanceof ArrayBuffer ? new Uint8Array(key) : key as Uint8Array));
  } catch { /* not one of ours */ }
};

export function watchKeys(): void {
  const c = require("node:crypto") as Record<string, unknown> & { webcrypto?: { subtle?: object } };
  const sync = c.pbkdf2Sync as (...a: unknown[]) => Buffer, later = c.pbkdf2 as (...a: unknown[]) => void;
  c.pbkdf2Sync = function (...a: unknown[]) { const k = sync.apply(this, a); note(a[1], k); return k; };
  c.pbkdf2 = function (...a: unknown[]) {
    const cb = a[a.length - 1];
    if (typeof cb === "function") a[a.length - 1] = function (this: unknown, e: unknown, k: Buffer) { if (!e) note(a[1], k); return cb.call(this, e, k); };
    return later.apply(this, a);
  };
  const proto = c.webcrypto?.subtle && Object.getPrototypeOf(c.webcrypto.subtle) as { deriveBits?: (...a: unknown[]) => Promise<ArrayBuffer> };
  const bits = proto?.deriveBits;
  if (proto && bits) proto.deriveBits = async function (this: unknown, ...a: unknown[]) { const k = await bits.apply(this, a); note((a[0] as { salt?: unknown })?.salt, k); return k; };
}
