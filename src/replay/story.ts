// Why was it changed, and why was it the way it was? In the words of the people who did it, or not at all.
import { git, type CommitMeta } from "../core/git";
import { Memory } from "../core/memory";
import { readCommit } from "../core/reader";
import type { Decision, Quote } from "../core/types";
import type { Cause } from "./culprit";
import { remarkAt, type Remark } from "./remark";

export interface Told { commit: CommitMeta; title: string; quote?: Quote; words?: string; pr?: number; url?: string }
export interface Story { changed?: Told; before?: Told; comment?: Remark & { file: string } }

const said = (d: Decision | undefined): Quote | undefined => d && (d.why[0] || d.constraints[0] || d.rejected[0]);

function told(c: CommitMeta, d: Decision | undefined, web?: string): Told {
  const own = readCommit(c, web);
  const x = said(d) ? d : own || d;
  return { commit: c, title: d?.title || c.subject, quote: said(x || undefined), words: d?.context?.[0]?.text || opening(c.body), pr: d?.pr ?? c.prs[0], url: d?.url || own?.url };
}

/** The first paragraph of the message, when no sentence in it says "because" or the like. */
function opening(body: string): string | undefined {
  return body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(?:[A-Za-z-]+: |[-*#>|`]|https?:|\(cherry picked|This reverts commit)/.test(p) && /\w+\W+\w+\W+\w+\W+\w+/.test(p));
}

export async function tell(m: Memory, cause: Cause): Promise<Story> {
  const web = m.remote?.webBase;
  const out: Story = {};
  if (cause.commit) {
    const a = await soon(m.why({ commit: cause.commit.sha }));
    out.changed = told(cause.commit, a?.lines[0]?.decision, web);
  }
  for (const h of cause.hunks.filter((x) => x.was.length && x.whole !== "deleted").slice(0, 4)) {
    const old = await git(["show", `${cause.parent}:${h.file}`], m.root).catch(() => ""), r = old && remarkAt(h.file, old, h.wasAt, h.wasAt + h.was.length - 1);
    if (r) { out.comment = { file: h.file, ...r }; break; }
  }
  // The lines that were replaced: who wrote them, and what for?
  let first: Told | undefined;
  for (const h of cause.hunks.filter((x) => x.was.length).slice(0, 4)) {
    const a = await soon(m.why({ file: `${m.root}/${h.file}`, line: h.wasAt, endLine: h.wasAt + h.was.length - 1, rev: cause.parent === "HEAD" ? undefined : cause.parent }));
    for (const l of a?.lines || []) {
      const c = (await m.why({ commit: l.sha }).catch(() => null))?.commit;
      if (!c) continue;
      const t = told(c, l.decision, web);
      if (t.quote || t.words) return { ...out, before: t };
      first ||= t;
    }
  }
  return { ...out, before: first };
}

/** GitHub may be slow or out of reach. The answer doesn't wait for it. */
const soon = <T>(p: Promise<T>): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((ok) => { setTimeout(() => ok(null), 6000).unref(); })]);
