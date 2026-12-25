// Everything Ctrl+Why asks of git, through the git command line (no libraries, nothing that writes).
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sha1, toPosix } from "./util";

export interface FileChange { status: string; path: string; from?: string }

export interface CommitMeta {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  at: string;          // author date, ISO
  committer: string;
  committedAt: string;
  subject: string;
  body: string;        // everything after the subject line
  files: FileChange[];
  prs: number[];       // pull requests this commit belongs to, from its message
  issues: number[];    // issues it says it fixes or closes
  reverts?: string;    // the commit this one reverts
  trailers: Record<string, string[]>;
}

export class GitError extends Error {
  constructor(message: string, public readonly code?: number | string) { super(message); }
}

export function git(args: string[], cwd: string, input?: string, maxBuffer = 512 * 1024 * 1024, encoding: BufferEncoding = "utf8"): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      ["-c", "core.quotepath=off", "-c", "i18n.logOutputEncoding=utf-8", "-c", "color.ui=never", ...args],
      { cwd, maxBuffer, windowsHide: true, encoding, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C.UTF-8" } },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") reject(new GitError("git is not installed or not on PATH", "ENOENT"));
          else reject(new GitError((stderr || err.message).trim().split("\n")[0], (err as { code?: number }).code));
        } else resolve(stdout);
      },
    );
    if (input !== undefined) { child.stdin?.write(input); child.stdin?.end(); }
  });
}

export async function repoRoot(cwd: string): Promise<string> {
  const out = await git(["rev-parse", "--show-toplevel"], cwd);
  return path.resolve(out.trim());
}

export async function gitCommonDir(root: string): Promise<string> {
  const out = (await git(["rev-parse", "--git-common-dir"], root)).trim();
  return path.resolve(root, out);
}

export async function headSha(root: string): Promise<string | null> {
  try { return (await git(["rev-parse", "HEAD"], root)).trim(); } catch { return null; }
}

export async function currentBranch(root: string): Promise<string> {
  try { return (await git(["rev-parse", "--abbrev-ref", "HEAD"], root)).trim(); } catch { return ""; }
}

/** A stable id for a repository: its first commits, so clones and worktrees of one project share one memory. */
export async function repoId(root: string): Promise<string> {
  try {
    const roots = (await git(["rev-list", "--max-parents=0", "HEAD"], root)).trim().split("\n").filter(Boolean).sort();
    if (roots.length) return sha1(roots.join(",")).slice(0, 16);
  } catch { /* an empty repository */ }
  return "p" + sha1(toPosix(root).toLowerCase()).slice(0, 15);
}

export interface Remote { host: string; owner: string; repo: string; webBase: string; isGitHub: boolean }

export async function remote(root: string): Promise<Remote | null> {
  let url = "";
  try { url = (await git(["remote", "get-url", "origin"], root)).trim(); } catch {
    try {
      const first = (await git(["remote"], root)).trim().split("\n")[0];
      if (first) url = (await git(["remote", "get-url", first], root)).trim();
    } catch { return null; }
  }
  return parseRemote(url);
}

export function parseRemote(url: string): Remote | null {
  const m = url.match(/^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git@)([^/:]+)(?::\d+)?[/:]([^/]+(?:\/[^/]+)*)\/([^/]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  const host = m[1].toLowerCase();
  return { host, owner: m[2], repo: m[3], webBase: `https://${host}/${m[2]}/${m[3]}`, isGitHub: host === "github.com" || host.endsWith(".ghe.com") };
}

export async function listShas(root: string, limit: number, all = false): Promise<string[]> {
  const args = ["rev-list", `--max-count=${limit}`, all ? "--all" : "HEAD"];
  try {
    return (await git(args, root)).trim().split("\n").filter(Boolean);
  } catch (e) {
    if (String((e as Error).message).match(/unknown revision|bad revision|ambiguous argument 'HEAD'/i)) return [];
    throw e;
  }
}

const RS = "\x1e", US = "\x1f";
const FORMAT = `${RS}%H${US}%P${US}%an${US}%ae${US}%aI${US}%cn${US}%cI${US}%B${US}`;
const PR_SUBJECT = /\(#(\d+)\)\s*$/;
const PR_MERGE = /^Merge pull request #(\d+)/;
// GitLab: "Title (!7)" from a squash, or "See merge request group/project!7" in a merge commit.
const MR_SUBJECT = /\(!(\d+)\)\s*$/;
const MR_MERGE = /^See merge request \S+!(\d+)\s*$/m;
const ISSUE_REF = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/gi;
const REVERT = /This reverts commit ([0-9a-f]{7,40})/i;

export async function readCommits(root: string, shas: string[]): Promise<CommitMeta[]> {
  const out: CommitMeta[] = [];
  for (let i = 0; i < shas.length; i += 400) {
    const batch = shas.slice(i, i + 400);
    const text = await git(["log", "--no-walk=unsorted", "--stdin", `--format=${FORMAT}`, "--name-status", "-M"], root, batch.join("\n") + "\n");
    for (const chunk of text.split(RS)) {
      if (!chunk.trim()) continue;
      const f = chunk.split(US);
      if (f.length < 9) continue;
      const [sha, parents, author, email, at, committer, committedAt, message, rest] = f;
      out.push(parseCommit({ sha, parents, author, email, at, committer, committedAt, message, rest }));
    }
  }
  return out;
}

export function parseCommit(f: { sha: string; parents: string; author: string; email: string; at: string; committer: string; committedAt: string; message: string; rest: string }): CommitMeta {
  const message = f.message.replace(/\r/g, "").trim();
  const nl = message.indexOf("\n");
  const subject = (nl < 0 ? message : message.slice(0, nl)).trim();
  const body = nl < 0 ? "" : message.slice(nl + 1).trim();
  const files: FileChange[] = [];
  for (const line of (f.rest || "").split("\n")) {
    const parts = line.trim() ? line.split("\t") : [];
    if (parts.length < 2) continue;
    const status = parts[0].trim();
    if (!/^[ACDMRTUXB]\d*$/.test(status)) continue;
    if (status.startsWith("R") || status.startsWith("C")) files.push({ status: status[0], from: toPosix(parts[1]), path: toPosix(parts[2] || parts[1]) });
    else files.push({ status: status[0], path: toPosix(parts[1]) });
  }
  const prs = new Set<number>();
  const sm = subject.match(PR_SUBJECT) || subject.match(PR_MERGE) || subject.match(MR_SUBJECT);
  if (sm) prs.add(Number(sm[1]));
  else {
    const mm = message.match(MR_MERGE);
    if (mm) prs.add(Number(mm[1]));
  }
  const issues = new Set<number>();
  for (const m of message.matchAll(ISSUE_REF)) issues.add(Number(m[1]));
  const trailers: Record<string, string[]> = {};
  const lastPara = body.split(/\n\s*\n/).pop() || "";
  for (const line of lastPara.split("\n")) {
    const m = line.match(/^([A-Za-z][A-Za-z-]+):\s+(.+)$/);
    if (m) (trailers[m[1].toLowerCase()] ||= []).push(m[2].trim());
  }
  const rv = body.match(REVERT);
  return {
    sha: f.sha.trim(), parents: f.parents.trim().split(" ").filter(Boolean), author: f.author, email: f.email, at: f.at,
    committer: f.committer, committedAt: f.committedAt, subject, body: body.slice(0, 8000), files: files.slice(0, 400),
    prs: [...prs], issues: [...issues].filter((n) => !prs.has(n)), reverts: rv ? rv[1] : undefined, trailers,
  };
}

export interface BlameLine { sha: string; origLine: number; finalLine: number; origPath: string }

export async function blame(root: string, file: string, start: number, end: number, rev?: string): Promise<BlameLine[]> {
  const args = ["blame", "--porcelain", "-w", "-L", `${start},${end}`];
  const ignore = path.join(root, ".git-blame-ignore-revs");
  if (fs.existsSync(ignore)) args.push("--ignore-revs-file", ignore);
  if (rev) args.push(rev);
  args.push("--", file);
  const out = await git(args, root);
  const lines: BlameLine[] = [];
  const pathOf = new Map<string, string>();
  let cur: BlameLine | null = null;
  for (const line of out.split("\n")) {
    const head = line.match(/^([0-9a-f]{40}) (\d+) (\d+)/);
    if (head) {
      cur = { sha: head[1], origLine: Number(head[2]), finalLine: Number(head[3]), origPath: pathOf.get(head[1]) || file };
      lines.push(cur);
    } else if (cur && line.startsWith("filename ")) {
      cur.origPath = toPosix(line.slice(9));
      pathOf.set(cur.sha, cur.origPath);
    }
  }
  return lines;
}

export async function fileShas(root: string, file: string, limit: number): Promise<string[]> {
  try {
    return (await git(["log", "--follow", "--format=%H", `-n${limit}`, "--", file], root)).trim().split("\n").filter(Boolean);
  } catch { return []; }
}

/** The lines a commit removed from a file, for noticing when a change brings them back. */
export async function removedLines(root: string, sha: string, file: string): Promise<string[]> {
  try {
    const out = await git(["show", "--format=", "--unified=0", "--no-color", sha, "--", file], root);
    return out.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).map((l) => l.slice(1));
  } catch { return []; }
}

/** A file's lines at a commit; empty when it is not there. */
export async function linesAt(root: string, ref: string, file: string): Promise<string[]> {
  try { return (await git(["show", `${ref}:${file}`], root)).split(/\r?\n/); } catch { return []; }
}

/** The text of many blobs with one git process. */
export async function readBlobs(root: string, shas: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!shas.length) return out;
  const raw = Buffer.from(await git(["cat-file", "--batch"], root, shas.join("\n") + "\n", undefined, "latin1"), "latin1");
  for (let p = 0; p < raw.length;) {
    const end = raw.indexOf(10, p);
    const [sha, type, size] = raw.toString("latin1", p, end).split(" ");
    if (type !== "blob") { p = end + 1; continue; } // "<sha> missing"
    out.set(sha, raw.toString("utf8", end + 1, end + 1 + Number(size)));
    p = end + 2 + Number(size);
  }
  return out;
}

/** The last commits before `ref` that changed a text count or matched a changed-line regex. */
export async function touchedText(root: string, ref: string, file: string, text: string, max = 5, ignoreCase = false, matchLines = false): Promise<string[]> {
  try { return (await git(["log", `${matchLines ? "-G" : "-S"}${text}`, ...(ignoreCase ? ["--regexp-ignore-case"] : []), "--format=%H", `-n${max}`, ref, "--", file], root)).trim().split("\n").filter(Boolean); } catch { return []; }
}

export async function mergeBase(root: string, a: string, b: string): Promise<string | null> {
  try { return (await git(["merge-base", a, b], root)).trim() || null; } catch { return null; }
}

export interface DiffFile { path: string; added: string[]; addedAt: number[]; removed: string[]; removedAt: number[] }

export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let next = 0; // the new file's line number of the next added or context line
  let prev = 0; // the old file's line number of the next removed or context line
  for (const line of diff.replace(/\r/g, "").split("\n")) {
    if (line.startsWith("diff --git ")) { cur = null; continue; }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      if (p === "/dev/null") { cur = null; continue; }
      cur = { path: toPosix(p.replace(/^b\//, "")), added: [], addedAt: [], removed: [], removedAt: [] };
      files.push(cur);
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (!cur) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { prev = Number(hunk[1]); next = Number(hunk[2]); continue; }
    if (line.startsWith("+")) { cur.added.push(line.slice(1)); cur.addedAt.push(next); next++; }
    else if (line.startsWith("-")) { cur.removed.push(line.slice(1)); cur.removedAt.push(prev); prev++; }
    else if (line.startsWith(" ")) { next++; prev++; }
  }
  return files;
}

export async function workingDiff(root: string, staged = false): Promise<string> {
  return git(staged ? ["diff", "--cached", "--unified=0"] : ["diff", "HEAD", "--unified=0"], root).catch(() => "");
}

/** What a branch changes since it left `base` (a pull request's diff). */
export async function branchDiff(root: string, base: string): Promise<string> {
  return git(["diff", "--unified=0", `${base}...HEAD`], root);
}

export async function shasSince(root: string, base: string): Promise<string[]> {
  try { return (await git(["rev-list", `${base}..HEAD`], root)).trim().split("\n").filter(Boolean); } catch { return []; }
}

export async function showCommit(root: string, sha: string, maxPatch = 12_000): Promise<{ stat: string; patch: string }> {
  const stat = await git(["show", "--stat=120", "--format=", sha], root).catch(() => "");
  let patch = await git(["show", "--format=", "--unified=2", sha], root).catch(() => "");
  if (patch.length > maxPatch) patch = patch.slice(0, maxPatch) + "\n… (patch truncated)";
  return { stat: stat.trim(), patch };
}

export async function isAncestor(root: string, a: string, b: string): Promise<boolean> {
  try { await git(["merge-base", "--is-ancestor", a, b], root); return true; } catch { return false; }
}
