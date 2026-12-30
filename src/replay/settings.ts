// What the app finds in its .env, and what it was given in the shell. A fresh checkout, such as the one in CI, has neither, and
// most apps don't start without them. The recording keeps these settings, but no secret: a password, a key or anything else
// that isn't harmless by its form gets a stand-in of the same shape. No database checks it, because there is none.
import { createHash } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "../core/git";
import { direct } from "./direct";
import type { App } from "./format";

export type Settings = Record<string, string>;
/** Among the names of what is needed: not a setting, but the file itself. */
export const FILE = ".env";

/** Reads a .env the way dotenv does: export, quotes, values over several lines, comments and ${OTHER}. */
export function parseEnv(text: string): Settings {
  const out: Settings = {};
  const line = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`|[^\r\n]*)/gm;
  for (const [, name, raw] of text.matchAll(line)) {
    const quote = /^["'`]/.test(raw) && raw.length > 1 && raw.endsWith(raw[0]) ? raw[0] : "";
    let v = quote ? raw.slice(1, -1) : raw.replace(/(?:^|\s)#.*$/, "").trim();
    if (quote === '"') v = v.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\(["\\$])/g, "$1");
    if (quote !== "'") v = v.replace(/\$\{(\w+)\}/g, (all, k: string) => out[k] ?? process.env[k] ?? all);
    out[name] = v;
  }
  return out;
}

const EXAMPLE = /example|sample|template|\.dist$|\.vault$|\.keys$/i;

/** The .env files of an app, the one that wins first. */
export function envFiles(cwd: string, app: Pick<App, "command" | "cwd">, mode: string): string[] {
  const script = direct(app.command, cwd)?.script ?? app.command.join(" ");
  const named = [...script.matchAll(/(?:--env-file(?:-if-exists)?[= ]|DOTENV_CONFIG_PATH=|\bdotenv\b.*? -e |\benv-cmd\b.*? -f )["']?([^\s"']+)/g)].map((m) => m[1]).reverse();
  const names = [...named, `.env.${mode}.local`, ".env.local", `.env.${mode}`, ".env"];
  const root = path.resolve(cwd, app.cwd === "." ? "." : app.cwd.split("/").map(() => "..").join("/"));
  return [...new Set([cwd, root].flatMap((d) => names.map((n) => path.resolve(d, n))))].filter((f) => !EXAMPLE.test(path.basename(f)) && fs.existsSync(f) && fs.statSync(f).isFile());
}

const read = (list: string[]): Settings => Object.assign({}, ...list.map((f) => parseEnv(fs.readFileSync(f, "utf8"))).reverse()) as Settings;

/** The settings that came from a .env and that the app really had, by the names it told. */
export function settingsOf(cwd: string, app: App, names: Set<string>, mode: string): Settings {
  const all = read(envFiles(cwd, app, mode));
  return Object.fromEntries(Object.entries(all).filter(([k]) => names.has(k) && !/^(?:PATH|HOME|NODE_OPTIONS|CTRLWHY_\w+)$/i.test(k)).map(([k, v]) => [k, process.env[k] ?? v]));
}

/** What every computer has, or what says how this one is set up. */
const USUAL = new RegExp(`^(?:${[
  "PATH", "PATHEXT", "HOME", "HOMEDRIVE", "HOMEPATH", "USER", "USERNAME", "USERPROFILE", "USERDOMAIN\\w*", "LOGNAME", "HOSTNAME", "COMPUTERNAME", "SHELL", "SHLVL", "PWD", "OLDPWD",
  "TMP", "TEMP", "TMPDIR", "TERM", "TERM_\\w+", "TERMINFO", "COLORTERM", "LANG", "LANGUAGE", "LC_\\w+", "TZ", "EDITOR", "VISUAL", "PAGER", "DISPLAY", "OS", "COMSPEC", "WINDIR", "SYSTEMROOT", "SYSTEMDRIVE",
  "PROGRAMFILES\\w*", "PROGRAMDATA", "PROCESSOR_\\w+", "NUMBER_OF_PROCESSORS", "APPDATA", "LOCALAPPDATA", "PUBLIC", "CI", "NODE", "NODE_ENV", "NODE_OPTIONS", "NODE_PATH", "NO_COLOR", "FORCE_COLOR", "INIT_CWD",
  "(?:npm|CTRLWHY|RUNNER|VSCODE|NVM|XDG|SSH|WSL)_\\w+", "GIT_(?:EDITOR|PAGER|DIR|ASKPASS|SSH\\w*|AUTHOR_\\w+|COMMITTER_\\w+)", "GITHUB_(?:ACTIONS?|WORKSPACE|ENV|OUTPUT|PATH|RUN_\\w+)",
].join("|")})$`, "i");
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|prisma|json)$/i, NOT_CODE = /(?:^|\/)(?:node_modules|\.git|\.ctrlwhy|dist|build|coverage|\.next)\/|(?:^|\/)package-lock\.json$|\.min\.js$/;

/** The app's own files, those next to it first. */
async function code(cwd: string, root: string | null): Promise<string[]> {
  const listed = root ? (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root).catch(() => "")).split("\0").map((f) => path.join(root, f)) : [];
  const walk = (d: string, deep: number): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (deep && !NOT_CODE.test(`${e.name}/`) ? walk(path.join(d, e.name), deep - 1) : []) : [path.join(d, e.name)]));
  const near = (f: string): number => Number(!f.startsWith(cwd + path.sep));
  return (listed.length > 1 ? listed : walk(cwd, 6)).filter((f) => CODE.test(f) && !NOT_CODE.test(f.replace(/\\/g, "/"))).sort((a, b) => near(a) - near(b)).slice(0, 5000);
}

/** The settings that came from the shell, Docker or a tool that keeps secrets, if the app's code has a word for them. */
export async function fromShell(cwd: string, root: string | null, names: Set<string>, said: string): Promise<Settings> {
  const open = new Set([...names].filter((k) => /^[A-Z][A-Z0-9_]*$/.test(k) && process.env[k] !== undefined && !USUAL.test(k))), out: Settings = {};
  const take = (k: string): void => { if (open.delete(k)) out[k] = process.env[k]!; };
  // Those that a driver reads by itself are in nobody's code.
  if (/"is":"postgres"/.test(said)) for (const k of ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE"]) take(k);
  if (/\bamazonaws\.com\b/.test(said)) for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_REGION", "AWS_DEFAULT_REGION"]) take(k);
  if (open.size) for (const f of await code(cwd, root)) {
    if (!open.size) break;
    let text: string;
    try { if (fs.statSync(f).size > 500_000) continue; text = fs.readFileSync(f, "utf8"); } catch { continue; }
    for (const w of new Set(text.match(/\b[A-Z][A-Z0-9_]*\b/g))) take(w);
  }
  return out;
}

/** What to give the app that it doesn't have here. A .env that is there wins, and so does what is set in the shell. */
export function fill(cwd: string, app: App): Settings {
  const kept = Object.entries(app.env || {}).filter(([k]) => process.env[k] === undefined);
  if (!kept.length) return {};
  const here = read(envFiles(cwd, app, process.env.NODE_ENV || app.env!.NODE_ENV || "development"));
  return Object.fromEntries(kept.filter(([k]) => !(k in here)));
}

const NOT_IN_GIT = /^stand-in\/file(?:\.\w+)?$/;
/** Of these settings, the ones that name a file which git doesn't have, such as a certificate in a home folder. */
export const filesAmong = (names: string[], app: App): string[] => names.filter((k) => NOT_IN_GIT.test(app.env?.[k] || ""));

/**
 * What to keep of these settings. One that names a file of the project keeps that name, written as seen from here, because
 * everybody who has the code has the file. `files`: the ones that are only on this computer.
 */
export async function standIns(cwd: string, root: string | null, real: Settings, said: string): Promise<{ kept: Map<string, string | undefined>; files: Map<string, string> }> {
  const kept = new Map<string, string | undefined>(), files = new Map<string, string>();
  for (const [k, v] of Object.entries(real)) {
    const file = v.length < 1000 && /[\\/.]/.test(v) && !/[\n\0]|:\/\//.test(v) ? path.resolve(cwd, v) : "";
    if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) { kept.set(k, standIn(k, v, said)); continue; }
    const top = fs.realpathSync(root || cwd), at = fs.realpathSync(file), from = path.relative(top, at);
    const ours = !from.startsWith("..") && !path.isAbsolute(from) && !(root && await git(["check-ignore", "--", from], top).then(Boolean, () => false));
    if (ours) kept.set(k, path.isAbsolute(v) ? "./" + path.relative(fs.realpathSync(cwd), at).replace(/\\/g, "/") : v);
    else { kept.set(k, `stand-in/file${path.extname(v).replace(/[^\w.]/g, "")}`); files.set(k, v); }
  }
  return { kept, files };
}

/** Settings that can't be stood in for and that nobody has set here. */
export function lacking(cwd: string, app: App): string[] {
  if (!app.needs?.length) return [];
  const list = envFiles(cwd, app, process.env.NODE_ENV || app.env?.NODE_ENV || "development"), here = read(list);
  return app.needs.filter((k) => (k === FILE ? !list.length : process.env[k] === undefined && !(k in here)));
}

const lost = (f: string, cwd: string, hidden: string[]): boolean => { const p = path.resolve(cwd, f); return hidden.includes(p) || !fs.existsSync(p); };
/** Node doesn't start with --env-file when that file isn't there. What was in it is given in another way. */
export const withoutLost = (script: string, cwd: string, hidden: string[] = []): string => script.replace(/\s--env-file(?:=|\s+)(["']?)([^\s"']+)\1(?=\s|$)/g, (all, _q, f: string) => (lost(f, cwd, hidden) ? "" : all));
export function startable(command: string[], cwd: string, hidden: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < command.length; i++) {
    const m = command[i].match(/^--env-file(?:=(.*))?$/), f = m && (m[1] ?? command[i + 1]);
    if (!f || !lost(f, cwd, hidden)) out.push(command[i]); else if (m[1] === undefined) i++;
  }
  return out;
}

/** In the app: these files are not there, however it looks for them. */
export function hide(list: string[]): void {
  const gone = new Set(list.map((f) => path.resolve(f)));
  const missing = (f: unknown): NodeJS.ErrnoException | null => {
    const p = typeof f === "string" ? f : f instanceof URL && f.protocol === "file:" ? fileURLToPath(f) : Buffer.isBuffer(f) ? f.toString() : null;
    return p !== null && gone.has(path.resolve(p)) ? Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT", errno: -2, syscall: "open", path: p }) : null;
  };
  type Fn = (...a: unknown[]) => unknown;
  const f = fs as unknown as Record<string, Fn>, later = fs.promises as unknown as Record<string, Fn>;
  const { existsSync } = f;
  f.existsSync = (p) => !missing(p) && existsSync(p);
  for (const k of ["readFileSync", "openSync", "statSync", "lstatSync", "accessSync"]) { const was = f[k]; f[k] = function (this: unknown, ...a) { const e = missing(a[0]); if (e) { if ((a[1] as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) return undefined; throw e; } return was.apply(this, a); }; }
  for (const k of ["readFile", "open", "stat", "lstat", "access"]) {
    const was = f[k], soon = later[k];
    f[k] = function (this: unknown, ...a) { const e = missing(a[0]); if (e) { process.nextTick(a[a.length - 1] as Fn, e); return undefined; } return was.apply(this, a); };
    later[k] = function (this: unknown, ...a) { const e = missing(a[0]); return e ? Promise.reject(e) : soon.apply(this, a); };
  }
}

// ---------------------------------------------------------------- secrets

const SECRET = /pass|pwd|secret|token|key|cred|private|salt|pepper|signature|cert|webhook|dsn|auth|session|cookie|encrypt|hash|(?:^|_)(?:pin|otp)(?:_|$)/i;
const ONLY_A_NAME = /_(?:name|domain|path|prefix|host|issuer|audience|realm|region|bucket)$/i, SURELY = /pass|pwd|secret|private/i;
/** Whole words only: ADMIN_PASSWORD is not a MIN of anything. */
const MEASURE = /^(?:expir\w*|expires?|ttl|age|minutes?|hours?|days?|seconds?|ms|length|size|rounds|max|min|limit|count|port|enabled?|disabled?|iterations|timeout|required?|algorithm|strategy|provider|method|use|samesite|secure)$/i;
const measures = (name: string): boolean => name.replace(/([a-z])([A-Z])/g, "$1_$2").split(/[_.-]/).some((w) => MEASURE.test(w));
const PUBLIC = /^(?:NEXT_PUBLIC|VITE|REACT_APP|NUXT_PUBLIC|PUBLIC|EXPO_PUBLIC)_/;
const PLAIN = [
  /^$/, /^(?:true|false|yes|no|on|off|null|none)$/i, /^-?\d{1,7}(?:\.\d{1,4})?$/, /^\d{1,5} ?(?:ms|s|m|h|d|w|y|sec|min|hours?|days?|minutes?|seconds?|kb|mb|gb)$/i,
  /^(?:development|dev|production|prod|testing|test|staging|local|debug|info|warn|warning|error|verbose|silent|trace|fatal|https?|memory|redis|postgres|postgresql|pg|mysql2?|mariadb|sqlite3?|better-sqlite3|mongodb|smtp|console|json|pretty|lax|strict|file|disk|s3|utf-?8|utc|public|hs(?:256|384|512)|rs256|es256|sha(?:1|256|512)|aes-\d+-\w+)$/i,
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1?)(?::\d{1,5})?$/i, /^(?:file:)?\.{0,2}\/?(?:[\w-]+\/)*[\w-]+\.(?:db|sqlite3?|json|ya?ml|log)$/i, /^\.{1,2}(?:\/[\w@+. -]+)+\/?$/, /^\/$/, /^[a-z]{2}(?:[-_][A-Z]{2})?$/, /^(?:Africa|America|Asia|Atlantic|Australia|Europe|Pacific|Etc)\/[\w+-]+(?:\/\w+)?$/, /^\*$/,
];
const plain = (v: string): boolean => PLAIN.some((p) => p.test(v));

/** Letters and digits that look random and are the same on every computer. */
const noise = (name: string, n: number, form: "hex" | "base64"): string => { let s = ""; for (let i = 0; s.length < n; i++) s += createHash("sha256").update(`stand-in ${i} ${name}`).digest(form).replace(/[+/=]/g, "x"); return s.slice(0, n); };

const LOCAL = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?$/i;
const simple = (part: string, strict: boolean): boolean => part.length <= (strict ? 6 : 24) && !(part.length > 10 && ((/\d/.test(part) && /[a-z]/i.test(part)) || (/[a-z]/.test(part) && /[A-Z]/.test(part))));

/** An address keeps where it points, if the recording says that anyway, and loses who signs in. */
function address(v: string, said: string, strict: boolean): string | undefined {
  const m = v.match(/^([a-z][\w+.-]*:\/\/)(?:([^/?#]*)@)?([^/?#@]*)([^?#]*)(?:\?([^#]*))?(?:#.*)?$/i);
  if (!m) return undefined;
  const [, scheme, who, host, where, query] = m;
  const known = host.split(",").every((h) => LOCAL.test(h) || !h || (h.length > 3 && said.includes(h)));
  const user = who === undefined ? "" : who.includes(":") ? "stand:in@" : "standin@";
  const rest = where.split("/").map((p) => (simple(p, strict) ? p : "stand-in")).join("/");
  const asks = (query || "").split("&").filter((q) => { const [k, x = ""] = q.split("="); return k && !SECRET.test(k) && (plain(x) || /^[a-z_-]{1,20}$/i.test(x)); }).join("&");
  return `${scheme}${user}${known ? host : "stand-in.invalid"}${rest}${asks ? `?${asks}` : ""}`;
}

/** The value itself when nobody minds seeing it in git, else something of the same shape. Nothing, if there is no such thing. */
export function standIn(name: string, v: string, said: string): string | undefined {
  const secret = SECRET.test(name) && !PUBLIC.test(name) && (SURELY.test(name) || !ONLY_A_NAME.test(name));
  if (PUBLIC.test(name) || (plain(v) && (!secret || measures(name) || /^(?:|true|false)$/i.test(v)))) return v;
  if (/^[a-z][\w+.-]*:\/\//i.test(v)) {
    const list = /^(?:mongodb|redis|kafka)/i.test(v) ? [v] : v.split(/,(?=\s*[a-z][\w+.-]*:\/\/)/i);
    const all = list.map((x) => address(x.trim(), said, /webhook|hook|secret|token|key/i.test(name)));
    return all.includes(undefined) ? undefined : all.join(",");
  }
  if (!secret && v.length > 2 && said.includes(JSON.stringify(v).slice(1, -1))) return v;     // everybody who sees the recording sees it
  if (!secret && v.includes(",") && v.split(",").every((x) => plain(x.trim()))) return v;
  if (/-----BEGIN|^\s*[[{]|\n/.test(v)) return undefined;
  if (/^[^\s@]+@[^\s@]+\.\w+$/.test(v)) return "stand-in@example.com";
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)) return noise(name, 32, "hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
  if (/^[0-9a-f]{16,}$/i.test(v)) return noise(name, v.length, "hex");
  const start = v.match(/^(?:(?:sk|pk|rk)_(?:test|live)_|whsec_|xox[abp]-|xapp-|SG\.|re_|gh[pous]_|AKIA|AC(?=[0-9a-f]{32}$)|sk-)/)?.[0];
  if (start) return start.replace("live", "test") + noise(name, Math.max(24, v.length - start.length), start === "AC" ? "hex" : "base64");
  if (/^[\w+/-]{20,}={0,2}$/.test(v) && /\d/.test(v)) { const end = v.match(/=*$/)![0]; return noise(name, v.length - end.length, "base64") + end; }
  // A folder somewhere on this computer. The app may make it, and that shouldn't be in the project.
  if (/^(?:[a-z]:)?[\\/][^\\/]+[\\/]/i.test(v)) return `/tmp/stand-in-for-${name}`;
  // Some keys have to be exactly this long, others at least so long.
  const n = [16, 24, 32, 48, 64].includes(v.length) ? v.length : 40;
  return `stand-in-for-${name}-`.padEnd(n, "stand-in-").slice(0, Math.max(n, v.length === n ? 0 : `stand-in-for-${name}`.length));
}
