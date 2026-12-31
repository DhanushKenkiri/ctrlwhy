// What `next dev` does by itself, and what has nothing to do with your app.
import type { Json } from "./format";

/** Hot reloading, and the fonts and stacks for the window it shows errors in. */
export const DEV = /^\/(?:__nextjs|_next\/(?:webpack-)?hmr\b)/;

/** What it says when it is started twice in one folder. That is after it has opened its port. */
export const TWICE = /Another next dev server is already running|Unable to acquire lock at .*\bis another instance of next dev running/s;

/** It looks whether there is a newer Next.js, while some request happens to be open. */
export function ofNext(ask: string, args: Json | undefined): boolean {
  const at = ask.match(/^\w+ https:\/\/(?:telemetry\.nextjs\.org(\/)|registry\.npmjs\.org\/(.*))/);
  if (!at) return false;
  if (at[1] || /^(?:-\/package\/)?next(?:\/|$)/.test(at[2])) return true;
  let body = args;
  if (typeof body === "string") { try { body = JSON.parse(body) as Json; } catch { return false; } }
  return at[2] === "-/npm/v1/security/advisories/bulk" && body !== null && typeof body === "object" && Object.keys(body).join() === "next";
}
