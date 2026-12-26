// The programmatic API: `import { open } from "ctrlwhy"`. What docs/api.md describes is kept stable; the rest is
// exported for the tools built on it and can change between minor versions.
import { Memory, type OpenOptions, type SyncOptions } from "./core/memory";

/**
 * Opens the git repository that holds `dir` and reads what is new in its history. The first read of a repository
 * takes a few seconds; after that only new commits are read.
 *
 * Pull requests are read too when the remote is on GitHub and a token is found (GITHUB_TOKEN, GH_TOKEN or `gh`),
 * and merge requests when it is on GitLab (GITLAB_TOKEN, GL_TOKEN or CTRLWHY_GITLAB_TOKEN).
 * Pass `{ github: "off" }` to stay off the network.
 */
export async function open(dir: string = process.cwd(), opts: OpenOptions & Pick<SyncOptions, "limit" | "all" | "onProgress"> = {}): Promise<Memory> {
  const { limit, all, onProgress, ...rest } = opts;
  const memory = await Memory.open(dir, rest);
  await memory.sync({ limit, all, onProgress });
  return memory;
}

export { Memory } from "./core/memory";
export type { ContextAnswer, OpenOptions, SearchHit, SyncOptions, SyncReport, WhyAnswer, WhyLine } from "./core/memory";
export { tools, TOOLS, callTool } from "./core/tools";
export type { AgentTool, ToolDefinition } from "./core/tools";
export { check, checkEdit, linesAddedByEdit, textAfterEdit, renderCheck, renderGitHub } from "./core/guard";
export type { CheckOptions, CheckReport, Finding } from "./core/guard";
export { comebacks, explainedComebacks, renderComebacks } from "./core/packages";
export type { Comeback, PackageStep } from "./core/packages";
export { reasons, pieces, readCommit, readPullRequest, kindOf, isCarrier, isNoiseCommit } from "./core/reader";
export { upsertRule, setRule, deleteRule, learnFromSession, record, isCorrection, intentOf, isLookAround, normalizeCommand, hiddenFailure } from "./core/learn";
export { renderContext, renderDecision, renderWhy, renderSearch, renderHistory, renderRule } from "./core/render";
export { locate, globToRegExp, matchesAny, VERSION } from "./core/util";
export { parseRemote, parseDiff } from "./core/git";
export { GitLab, findGitLabToken, isGitLabHost } from "./core/gitlab";
export { Store } from "./core/store";
export * as connect from "./connect";
export type { Decision, DecisionKind, Quote, Rule, Evidence, SessionEvent, SessionSummary, SourceType } from "./core/types";
