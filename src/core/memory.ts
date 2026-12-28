// One repository's memory: indexing its history, and answering "why", "what should I know before editing this",
// and "what did we decide about X". Used by the CLI, the MCP server, Claude Code hooks and the VS Code extension.
import * as fs from "node:fs";
import * as path from "node:path";
import * as G from "./git";
import { GitHub, RateLimited, findToken, type TokenSource } from "./github";
import { GitLab, findGitLabToken, isGitLabHost, type GitLabTokenSource } from "./gitlab";
import { cleanTitle, isCarrier, isPrMerge, readCommit, readPullRequest, type PullRequest, type Text, reasons } from "./reader";
import { Index, type Doc } from "./search";
import { Store, STORE_VERSION } from "./store";
import type { Decision, FileIndex, Quote, RepoState, Rule } from "./types";
import { envVar, locate, matchesAny, toPosix, words, realPath } from "./util";

export interface OpenOptions { github?: "auto" | "off"; allowGitCredential?: boolean }

export interface SyncOptions {
  limit?: number;          // how many commits back to read (default 5000)
  all?: boolean;           // every branch, not only the current one
  github?: boolean;        // fetch pull requests from GitHub (default: when the remote is GitHub)
  githubLimit?: number;    // how many pull requests to fetch in this pass
  onProgress?: (message: string) => void;
}

export interface SyncReport { newCommits: number; commits: number; decisions: number; prsFetched: number; githubNote?: string; ms: number }

export interface WhyLine {
  sha: string;
  lines: [number, number];
  subject: string;
  author: string;
  at: string;
  decision?: Decision;
  hops: number;            // formatting or move commits looked past
}

export interface WhyAnswer { file: string; range?: [number, number]; uncommitted: boolean; lines: WhyLine[]; related: Decision[]; commit?: G.CommitMeta }

export interface ContextAnswer {
  files: string[];
  rules: Rule[];
  decisions: Decision[];
  coupled: Array<{ file: string; with: string; together: number; total: number }>;
  experts: Array<{ file: string; people: Array<[string, number]> }>;
  reverts: Array<{ sha: string; subject: string; at: string; files: string[] }>;
}

export interface SearchHit { type: "decision" | "rule" | "commit"; id: string; score: number; decision?: Decision; rule?: Rule; commit?: G.CommitMeta }

const DEFAULT_LIMIT = 5000;

export class Memory {
  private index: Index | null = null;
  private indexKey = "";
  github?: { token?: string; source: TokenSource };
  gitlab?: { token?: string; source: GitLabTokenSource };

  private constructor(
    readonly root: string,
    readonly repoId: string,
    readonly store: Store,
    readonly remote: G.Remote | null,
    readonly opts: OpenOptions,
  ) {}

  static async open(cwd: string, opts: OpenOptions = {}): Promise<Memory> {
    const root = await G.repoRoot(cwd);
    const id = await G.repoId(root);
    const remote = await G.remote(root);
    const store = new Store(id);
    const m = new Memory(root, id, store, remote, { ...opts, github: envVar("GITHUB") === "off" ? "off" : opts.github ?? "auto" });
    if (!store.state()) m.writeState({});
    return m;
  }

  rel(file: string): string {
    const abs = path.isAbsolute(file) ? file : path.resolve(this.root, file);
    const within = (root: string, p: string) => { const r = toPosix(path.relative(root, p)); return r.startsWith("..") || path.isAbsolute(r) ? null : r; };
    // Git names the real folder. A path through a link to it (/tmp on a Mac, a linked project folder) is the same file.
    return within(this.root, abs) ?? within(realPath(this.root), realPath(abs)) ?? toPosix(file);
  }

  state(): RepoState {
    return this.store.state() || { version: STORE_VERSION, root: this.root, repoId: this.repoId, commits: 0, decisions: 0 };
  }

  private writeState(patch: Partial<RepoState>): RepoState {
    const s = { ...this.state(), ...patch, version: STORE_VERSION, root: this.root, repoId: this.repoId, remote: this.remote };
    this.store.saveState(s);
    return s;
  }

  async githubClient(): Promise<GitHub | null> {
    if (!this.remote || !this.remote.isGitHub || this.opts.github === "off") return null;
    if (!this.github) this.github = await findToken(this.remote.host, Boolean(this.opts.allowGitCredential));
    return new GitHub(this.remote, this.github.token);
  }

  async gitlabClient(): Promise<GitLab | null> {
    if (!this.remote || !isGitLabHost(this.remote.host) || this.opts.github === "off") return null;
    if (!this.gitlab) this.gitlab = await findGitLabToken(this.remote.host, Boolean(this.opts.allowGitCredential));
    return new GitLab(this.remote, this.gitlab.token);
  }

  /** The client for the forge this repository lives on, or null when it lives on neither GitHub nor GitLab. */
  private async forgeClient(): Promise<GitHub | GitLab | null> {
    return this.remote?.isGitHub ? this.githubClient() : this.gitlabClient();
  }

  // ------------------------------------------------------------------------------------------------ indexing

  async sync(o: SyncOptions = {}): Promise<SyncReport> {
    const started = Date.now();
    const say = o.onProgress || (() => {});
    const limit = o.limit || DEFAULT_LIMIT;
    const shas = await G.listShas(this.root, limit, o.all);
    const commits = { ...this.store.commits() };
    const unknown = shas.filter((s) => !commits[s]);
    if (unknown.length) say(`Reading ${unknown.length} commits…`);
    for (const c of await G.readCommits(this.root, unknown)) commits[c.sha] = c;

    // A merge commit says which pull request it closed; the commits it brought in belong to that pull request.
    const merges = unknown.map((s) => commits[s]).filter((c) => c && c.parents.length === 2 && c.prs.length);
    for (const m of merges.slice(0, 400)) {
      try {
        const members = (await G.git(["rev-list", "--max-count=100", `${m.parents[0]}..${m.parents[1]}`], this.root)).trim().split("\n").filter(Boolean);
        for (const s of members) if (commits[s] && !commits[s].prs.length) commits[s] = { ...commits[s], prs: [m.prs[0]] };
      } catch { /* a merge whose side is gone */ }
    }

    let prsFetched = 0;
    let githubNote: string | undefined;
    const wantGitHub = o.github ?? (this.opts.github !== "off");
    if (wantGitHub) {
      const forge = await this.forgeClient();
      if (forge) {
        const isGitHub = Boolean(this.remote?.isGitHub);
        const service = isGitHub ? "GitHub" : "GitLab";
        const token = isGitHub ? this.github?.token : this.gitlab?.token;
        const budget = o.githubLimit ?? (token ? 60 : 8);
        const prNums = [...new Set(shas.map((s) => commits[s]).filter(Boolean).flatMap((c) => c.prs))];
        const todo = prNums.filter((n) => !this.store.pr(n)).slice(0, budget);
        if (todo.length) say(`Reading ${todo.length} pull requests from ${service}…`);
        try {
          // A few at a time: one by one, the first run on a busy repository took over a minute.
          let failed = false;
          const reader = async () => {
            for (let n = todo.shift(); n !== undefined && !failed; n = todo.shift()) {
              const pr = await forge.pullRequest(n).catch((e) => { failed = true; throw e; });
              if (pr) { this.store.savePr(pr); prsFetched++; }
            }
          };
          const ends = await Promise.allSettled(Array.from({ length: 6 }, reader));
          for (const e of ends) if (e.status === "rejected") throw e.reason;
        } catch (e) {
          githubNote = e instanceof RateLimited ? `${service} rate limit reached; more pull requests are read after ${e.until}` : (e as Error).message;
        }
        if (!token && !githubNote) githubNote = isGitHub
          ? "No GitHub token found, so only a few public pull requests are read per sync. Set GITHUB_TOKEN or sign in with `gh auth login` for full history."
          : "No GitLab token found, so only a few public merge requests are read per sync. Set GITLAB_TOKEN (or CTRLWHY_GITLAB_TOKEN) for full history.";
      }
    }

    say("Reading decisions…");
    const decisions = this.buildDecisions(commits, shas);
    const fileIndex = this.buildFileIndex(commits, decisions, shas);
    const bySha: Record<string, string> = {};
    const rank = (d: Decision) => (d.origin === "agent" || d.origin === "user" ? 3 : d.origin === "github" ? 2 : 1);
    for (const d of Object.values(decisions)) {
      for (const s of d.commits) {
        const cur = bySha[s] ? decisions[bySha[s]] : undefined;
        if (!cur || rank(d) > rank(cur)) bySha[s] = d.id;
      }
    }
    this.store.lock(() => {
      this.store.saveCommits(commits);
      this.store.saveDecisions(decisions);
      this.store.saveFileIndex(fileIndex);
      this.store.saveBySha(bySha);
    });
    const head = await G.headSha(this.root);
    const branch = await G.currentBranch(this.root);
    const prev = this.state().github;
    this.writeState({
      head: head || undefined, branch, lastSync: new Date().toISOString(), commits: Object.keys(commits).length, decisions: Object.keys(decisions).length,
      github: { lastFetch: prsFetched ? new Date().toISOString() : prev?.lastFetch, prsFetched: (prev?.prsFetched || 0) + prsFetched, note: githubNote },
    });
    this.index = null;
    return { newCommits: unknown.length, commits: Object.keys(commits).length, decisions: Object.keys(decisions).length, prsFetched, githubNote, ms: Date.now() - started };
  }

  private buildDecisions(commits: Record<string, G.CommitMeta>, order: string[]): Record<string, Decision> {
    const web = this.remote?.webBase;
    const kept = Object.fromEntries(Object.entries(this.store.decisions()).filter(([, d]) => d.origin === "agent" || d.origin === "user"));
    const out: Record<string, Decision> = { ...kept };
    const byPr = new Map<number, G.CommitMeta[]>();
    const loose: G.CommitMeta[] = [];
    for (const s of order) {
      const c = commits[s];
      if (!c) continue;
      if (c.prs.length) {
        const list = byPr.get(c.prs[0]) || [];
        list.push(c);
        byPr.set(c.prs[0], list);
      } else loose.push(c);
    }
    for (const [n, list] of byPr) {
      const pr = this.store.pr(n);
      if (pr) { out[`pr:${n}`] = readPullRequest(pr, list, web); continue; }
      // Offline: the merge or squash commit carries the pull request's title and description.
      const head = list.find((c) => /\([#!]\d+\)\s*$/.test(c.subject) || isPrMerge(c)) || list[0];
      const d = readCommit(head, web, list.filter((c) => c !== head));
      if (d) out[d.id] = d;
    }
    for (const c of loose) {
      const d = readCommit(c, web);
      if (d) out[d.id] = d;
    }
    // A revert supersedes what it reverted.
    const bySha = new Map<string, Decision>();
    for (const d of Object.values(out)) for (const s of d.commits) bySha.set(s, d);
    for (const d of Object.values(out)) {
      if (!d.reverts) continue;
      const target = bySha.get(d.reverts) || [...bySha.entries()].find(([s]) => s.startsWith(d.reverts!))?.[1];
      if (target && target !== d) target.revertedBy = d.commits[0];
    }
    return out;
  }

  private buildFileIndex(commits: Record<string, G.CommitMeta>, decisions: Record<string, Decision>, order: string[]): FileIndex {
    const idx: FileIndex = { decisions: {}, coupled: {}, experts: {}, reverts: {} };
    const sorted = Object.values(decisions).sort((a, b) => b.at.localeCompare(a.at));
    for (const d of sorted) {
      for (const f of d.files) {
        const list = (idx.decisions[f] ||= []);
        if (list.length < 40) list.push(d.id);
      }
    }
    const touches = new Map<string, number>();
    const pairs = new Map<string, number>();
    const authors = new Map<string, Map<string, number>>();
    for (const s of order) {
      const c = commits[s];
      if (!c || c.parents.length > 1) continue;
      const files = c.files.map((f) => f.path);
      const carrier = isCarrier(c);
      for (const f of files) {
        touches.set(f, (touches.get(f) || 0) + 1);
        if (carrier) continue; // reformatting or a bot's commit does not make anyone an expert in the file
        const a = authors.get(f) || new Map();
        a.set(c.author, (a.get(c.author) || 0) + 1);
        authors.set(f, a);
      }
      if (c.reverts) for (const f of files) (idx.reverts[f] ||= []).push(c.sha);
      if (files.length < 2 || files.length > 25 || isCarrier(c)) continue;
      for (let i = 0; i < files.length; i++) {
        for (let j = i + 1; j < files.length; j++) {
          const [a, b] = files[i] < files[j] ? [files[i], files[j]] : [files[j], files[i]];
          const k = a + "\n" + b;
          pairs.set(k, (pairs.get(k) || 0) + 1);
        }
      }
    }
    const coupled = new Map<string, Array<[string, number, number]>>();
    for (const [k, together] of pairs) {
      if (together < 3) continue;
      const [a, b] = k.split("\n");
      for (const [x, y] of [[a, b], [b, a]] as const) {
        const total = touches.get(x) || 1;
        if (together / total < 0.3) continue;
        const list = coupled.get(x) || [];
        list.push([y, together, total]);
        coupled.set(x, list);
      }
    }
    for (const [f, list] of coupled) idx.coupled[f] = list.sort((p, q) => q[1] / q[2] - p[1] / p[2] || q[1] - p[1]).slice(0, 5);
    for (const [f, a] of authors) idx.experts[f] = [...a.entries()].sort((p, q) => q[1] - p[1]).slice(0, 3);
    return idx;
  }

  /** Sync only if HEAD moved (cheap to call often; used by watchers and before answering). */
  async refresh(): Promise<boolean> {
    const head = await G.headSha(this.root);
    if (head && head !== this.state().head) { await this.sync({ github: false }); return true; }
    return false;
  }

  // ------------------------------------------------------------------------------------------------ answers

  decision(id: string): Decision | undefined { return this.store.decisions()[id]; }

  decisionForSha(sha: string): Decision | undefined {
    const id = this.store.bySha()[sha];
    return id ? this.store.decisions()[id] : undefined;
  }

  private async commit(sha: string): Promise<G.CommitMeta | undefined> {
    const known = this.store.commits()[sha];
    if (known) return known;
    const [c] = await G.readCommits(this.root, [sha]).catch(() => []);
    return c;
  }

  /** For a commit nobody explained locally, look its pull request or merge request up once and keep it. */
  private async lazyPr(sha: string): Promise<Decision | undefined> {
    const gh = await this.forgeClient();
    if (!gh) return undefined;
    try {
      const c = await this.commit(sha);
      const nums = c?.prs.length ? c.prs : await gh.prsForCommit(sha);
      if (!nums.length) return undefined;
      const n = nums[0];
      let pr: PullRequest | null = this.store.pr(n);
      if (!pr) { pr = await gh.pullRequest(n); if (pr) this.store.savePr(pr); }
      if (!pr) return undefined;
      const all = this.store.commits();
      const members = Object.values(all).filter((x) => x.prs.includes(n));
      if (c && !members.includes(c)) members.push(c);
      const d = readPullRequest(pr, members, this.remote?.webBase);
      this.store.lock(() => {
        const ds = { ...this.store.decisions(), [d.id]: d };
        const by = { ...this.store.bySha() };
        for (const s of d.commits) by[s] = d.id;
        this.store.saveDecisions(ds);
        this.store.saveBySha(by);
      });
      this.index = null;
      return d;
    } catch { return undefined; }
  }

  async why(q: { file?: string; line?: number; endLine?: number; commit?: string; rev?: string }): Promise<WhyAnswer> {
    if (q.commit) {
      const c = await this.commit(q.commit) || (await G.readCommits(this.root, [q.commit]))[0];
      if (!c) throw new Error(`No commit ${q.commit} in this repository`);
      const d = this.decisionForSha(c.sha) || await this.lazyPr(c.sha);
      return { file: "", uncommitted: false, lines: [{ sha: c.sha, lines: [0, 0], subject: c.subject, author: c.author, at: c.at, decision: d, hops: 0 }], related: [], commit: c };
    }
    if (!q.file) throw new Error("Give a file (and optionally a line), or a commit");
    const file = this.rel(q.file);
    if (!q.rev && !fs.existsSync(path.join(this.root, file))) throw new Error(`${file} does not exist in ${this.root}`);
    const out: WhyAnswer = { file, uncommitted: false, lines: [], related: [] };
    if (q.line) {
      const start = Math.max(1, q.line), end = Math.max(start, q.endLine || start);
      out.range = [start, end];
      let blamed: G.BlameLine[] = [];
      try { blamed = await G.blame(this.root, file, start, Math.min(end, start + 400), q.rev); } catch (e) {
        if (/no such path|not tracked|no such ref/i.test((e as Error).message)) { out.uncommitted = true; return out; }
        throw e;
      }
      const groups = new Map<string, G.BlameLine[]>();
      for (const b of blamed) {
        if (/^0+$/.test(b.sha)) { out.uncommitted = true; continue; }
        const list = groups.get(b.sha) || [];
        list.push(b);
        groups.set(b.sha, list);
      }
      for (const [sha0, list] of groups) {
        let sha = sha0, hops = 0, origLine = list[0].origLine, origPath = list[0].origPath;
        let c = await this.commit(sha);
        // Look past commits that only reformatted or moved the code, to the one that decided it.
        while (c && isCarrier(c) && hops < 3 && c.parents.length) {
          try {
            const prev = await G.blame(this.root, origPath, origLine, origLine, `${sha}^`);
            if (!prev.length) break;
            sha = prev[0].sha; origLine = prev[0].origLine; origPath = prev[0].origPath; hops++;
            c = await this.commit(sha);
          } catch { break; }
        }
        if (!c) continue;
        const d = this.decisionForSha(sha) || await this.lazyPr(sha);
        out.lines.push({ sha, lines: [Math.min(...list.map((x) => x.finalLine)), Math.max(...list.map((x) => x.finalLine))], subject: c.subject, author: c.author, at: c.at, decision: d, hops });
      }
      out.lines.sort((a, b) => a.lines[0] - b.lines[0]);
    } else {
      const shas = await G.fileShas(this.root, file, 30);
      for (const sha of shas) {
        const c = await this.commit(sha);
        if (!c || isCarrier(c)) continue;
        const d = this.decisionForSha(sha);
        if (out.lines.some((l) => l.decision && d && l.decision.id === d.id)) continue;
        out.lines.push({ sha, lines: [0, 0], subject: c.subject, author: c.author, at: c.at, decision: d, hops: 0 });
        if (out.lines.length >= 8) break;
      }
    }
    const shown = new Set(out.lines.map((l) => l.decision?.id).filter(Boolean));
    const ds = this.store.decisions();
    out.related = (this.store.fileIndex().decisions[file] || []).map((id) => ds[id]).filter((d) => d && !shown.has(d.id) && (d.why.length || d.constraints.length)).slice(0, 3);
    return out;
  }

  context(q: { files: string[]; task?: string; limit?: number }): ContextAnswer {
    const files = [...new Set(q.files.map((f) => this.rel(f)).filter(Boolean))];
    const idx = this.store.fileIndex();
    const ds = this.store.decisions();
    const keys = Object.keys(idx.decisions);
    const inScope = (p: string) => files.some((f) => p === f || p.startsWith(f.replace(/\/?$/, "/")));
    const scored = new Map<string, number>();
    const relevance = q.task ? new Map(this.search(q.task, 40).filter((h) => h.type === "decision").map((h) => [h.id, h.score])) : new Map<string, number>();
    const now = Date.now();
    for (const k of keys) {
      if (!inScope(k)) continue;
      idx.decisions[k].forEach((id, rank) => {
        const d = ds[id];
        if (!d || (!d.why.length && !d.constraints.length && !d.rejected.length && !d.context?.length && d.kind !== "revert")) return;
        const age = (now - new Date(d.at).getTime()) / (365 * 86_400_000);
        let s = d.score + (d.constraints.length ? 0.4 : 0) + (d.rejected.length ? 0.15 : 0) + (d.revertedBy ? -0.3 : 0) + 0.3 / (1 + age) - rank * 0.01;
        if (relevance.has(id)) s += 0.5 + Math.min(1, relevance.get(id)! / 10);
        if (!d.why.length && !d.constraints.length && !d.rejected.length) s -= 0.4;
        scored.set(id, Math.max(scored.get(id) || -9, s));
      });
    }
    if (q.task) for (const [id, sc] of relevance) if (!scored.has(id) && ds[id] && sc > 3) scored.set(id, 0.2 + Math.min(1, sc / 10));
    const decisions = [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, q.limit || 6).map(([id]) => ds[id]);

    const rules = this.store.rules().filter((r) => r.status === "accepted");
    const ruleHits = rules.filter((r) => (r.paths.length ? files.some((f) => matchesAny(f, r.paths) || r.paths.some((p) => toPosix(p).startsWith(f + "/"))) : true));
    if (q.task) {
      const byTopic = this.search(q.task, 20).filter((h) => h.type === "rule").map((h) => h.rule!).filter((r) => r.status === "accepted");
      for (const r of byTopic) if (!ruleHits.includes(r)) ruleHits.push(r);
    }
    const coupled: ContextAnswer["coupled"] = [];
    const experts: ContextAnswer["experts"] = [];
    for (const f of files.slice(0, 12)) {
      for (const [w, together, total] of (idx.coupled[f] || []).slice(0, 3)) if (!files.includes(w)) coupled.push({ file: f, with: w, together, total });
      if (idx.experts[f]) experts.push({ file: f, people: idx.experts[f] });
    }
    const commits = this.store.commits();
    const seen = new Set<string>();
    const reverts: ContextAnswer["reverts"] = [];
    for (const k of Object.keys(idx.reverts)) {
      if (!inScope(k)) continue;
      for (const s of idx.reverts[k]) {
        if (seen.has(s) || !commits[s]) continue;
        seen.add(s);
        reverts.push({ sha: s, subject: commits[s].subject, at: commits[s].at, files: [k] });
      }
    }
    reverts.sort((a, b) => b.at.localeCompare(a.at));
    return { files, rules: ruleHits.slice(0, 12), decisions, coupled: coupled.slice(0, 8), experts: experts.slice(0, 6), reverts: reverts.slice(0, 4) };
  }

  private buildIndex(): Index {
    const ds = this.store.decisions();
    const rules = this.store.rules();
    const st = this.state();
    const key = `${st.lastSync}|${Object.keys(ds).length}|${rules.length}|${rules.map((r) => r.status[0]).join("")}`;
    if (this.index && this.indexKey === key) return this.index;
    const docs: Doc[] = [];
    const covered = new Set<string>();
    for (const d of Object.values(ds)) {
      d.commits.forEach((s) => covered.add(s));
      docs.push({
        id: d.id, type: "decision", at: d.at,
        fields: [[d.title, 3], [d.why.map((q) => q.text).join(" "), 2], [d.rejected.map((q) => q.text).join(" "), 1.5], [d.constraints.map((q) => q.text).join(" "), 2], [d.files.slice(0, 40).join(" "), 0.6], [d.summary || "", 1], [d.pr ? `pr ${d.pr} #${d.pr}` : "", 1]],
      });
    }
    for (const r of rules) docs.push({ id: r.id, type: "rule", at: r.createdAt, fields: [[r.text, 3], [r.why || "", 1.5], [r.topics.join(" "), 2], [r.paths.join(" "), 1]] });
    for (const c of Object.values(this.store.commits())) {
      if (covered.has(c.sha)) continue;
      docs.push({ id: c.sha, type: "commit", at: c.at, fields: [[c.subject, 2], [c.body.slice(0, 1500), 1], [c.files.slice(0, 30).map((f) => f.path).join(" "), 0.5]] });
    }
    this.index = new Index(docs);
    this.indexKey = key;
    return this.index;
  }

  search(query: string, limit = 10, types?: Array<SearchHit["type"]>): SearchHit[] {
    const idx = this.buildIndex();
    const ds = this.store.decisions();
    const rules = this.store.rules();
    const commits = this.store.commits();
    return idx.search(query, limit, types ? (d) => types.includes(d.type) : undefined).map(({ doc, score }) => ({
      type: doc.type, id: doc.id, score,
      decision: doc.type === "decision" ? ds[doc.id] : undefined,
      rule: doc.type === "rule" ? rules.find((r) => r.id === doc.id) : undefined,
      commit: doc.type === "commit" ? commits[doc.id] : undefined,
    })).filter((h) => h.decision || h.rule || h.commit);
  }

  history(target: string, limit = 15): Decision[] {
    const t = this.rel(target);
    const idx = this.store.fileIndex();
    const ds = this.store.decisions();
    const ids = new Set<string>();
    for (const k of Object.keys(idx.decisions)) if (k === t || k.startsWith(t.replace(/\/?$/, "/"))) idx.decisions[k].forEach((id) => ids.add(id));
    return [...ids].map((id) => ds[id]).filter(Boolean).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }

  recent(limit = 10): Decision[] {
    return Object.values(this.store.decisions()).filter((d) => d.why.length || d.constraints.length || d.rejected.length || d.kind === "revert")
      .sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }

  // ------------------------------------------------------------------------------------------------ reading deeper, with the agent

  /** Everything written about a commit, so an agent can read it closely and record the decision. */
  async explainCommit(ref: string): Promise<{ commit: G.CommitMeta; pr?: PullRequest; stat: string; patch: string; decision?: Decision }> {
    const sha = (await G.git(["rev-parse", "--verify", `${ref}^{commit}`], this.root)).trim();
    const commit = await this.commit(sha) || (await G.readCommits(this.root, [sha]))[0];
    let decision = this.decisionForSha(sha);
    let pr: PullRequest | undefined;
    const n = commit.prs[0] || (decision?.pr ?? undefined);
    if (n) pr = this.store.pr(n) || undefined;
    if (!pr) { const d = await this.lazyPr(sha); if (d) { decision = d; pr = d.pr ? this.store.pr(d.pr) || undefined : undefined; } }
    const { stat, patch } = await G.showCommit(this.root, sha);
    return { commit, pr, stat, patch, decision };
  }

  /** An agent's reading of a commit, accepted only with quotes that really appear in what people wrote. */
  async recordDecision(input: { commit: string; title: string; why?: string[]; rejected?: string[]; constraints?: string[]; summary?: string; by?: "agent" | "user" }): Promise<{ decision: Decision; dropped: string[] }> {
    const { commit, pr } = await this.explainCommit(input.commit);
    const sources: Text[] = [
      { source: "commit", ref: commit.sha, author: commit.author, at: commit.at, url: this.remote ? `${this.remote.webBase}/commit/${commit.sha}` : undefined, text: `${commit.subject}\n\n${commit.body}` },
    ];
    if (pr) {
      sources.push({ source: "pr", ref: `pr#${pr.number}`, author: pr.user, at: pr.createdAt, url: pr.url, text: `${pr.title}\n\n${pr.body}` });
      for (const r of pr.reviews) if (r.body) sources.push({ source: "review", ref: `pr#${pr.number}`, author: r.user, at: r.at, url: r.url, text: r.body });
      for (const c of pr.comments) sources.push({ source: c.review ? "review" : "comment", ref: `pr#${pr.number}`, author: c.user, at: c.at, url: c.url, text: c.body });
      for (const i of pr.issues) sources.push({ source: "issue", ref: `issue#${i.number}`, author: i.user, url: i.url, text: `${i.title}\n\n${i.body}` });
    }
    const dropped: string[] = [];
    const check = (list: string[] = []): Quote[] => {
      const out: Quote[] = [];
      for (const q of list.slice(0, 8)) {
        let found: Quote | null = null;
        for (const s of sources) {
          const span = locate(q, s.text);
          if (span && words(span).length >= 3) { found = { text: span, source: s.source, ref: s.ref, author: s.author, at: s.at, url: s.url }; break; }
        }
        if (found) out.push(found); else dropped.push(q);
      }
      return out;
    };
    const base = this.decisionForSha(commit.sha);
    const fallback = reasons(sources);
    const why = check(input.why);
    const decision: Decision = {
      id: `a:${commit.sha.slice(0, 12)}`,
      title: input.title.trim() || cleanTitle(commit.subject),
      kind: base?.kind || "change",
      why: why.length ? why : fallback.why,
      rejected: check(input.rejected),
      constraints: check(input.constraints),
      decidedBy: base?.decidedBy || { name: commit.author, how: "author" },
      approvedBy: base?.approvedBy,
      at: base?.at || commit.at,
      commits: base?.commits || [commit.sha],
      pr: base?.pr ?? pr?.number,
      issues: base?.issues,
      files: base?.files || commit.files.map((f) => f.path),
      reverts: base?.reverts,
      revertedBy: base?.revertedBy,
      url: base?.url,
      score: Math.min(1, (base?.score || 0.3) + 0.15),
      origin: input.by === "user" ? "user" : "agent",
      summary: input.summary ? input.summary.slice(0, 600) : undefined,
    };
    this.store.lock(() => {
      const ds = { ...this.store.decisions(), [decision.id]: decision };
      const by = { ...this.store.bySha() };
      for (const s of decision.commits) by[s] = decision.id;
      const idx = this.store.fileIndex();
      for (const f of decision.files) {
        const list = (idx.decisions[f] ||= []);
        if (!list.includes(decision.id)) list.unshift(decision.id);
      }
      this.store.saveDecisions(ds);
      this.store.saveBySha(by);
      this.store.saveFileIndex(idx);
    });
    this.index = null;
    return { decision, dropped };
  }
}
