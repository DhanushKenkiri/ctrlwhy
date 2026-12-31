// Often the reason for a line isn't in any commit, but in the comment above it. That comment is quoted as it was when the line
// was still there, word for word.
import { reasons } from "../core/reader";

export interface Remark { line: number; text: string }

const HASH = /\.(?:py|rb|sh|bash|ya?ml|toml|graphql|gql|prisma|env|conf|tf|ex|exs)$|(?:^|\/)(?:Dockerfile|Makefile|\.env[^/]*)$/i, DASHES = /\.(?:sql|lua)$/i;
/** For a tool, a lawyer or nobody. */
const NOT_A_REMARK = /eslint|prettier|biome-|oxlint|tslint|jshint|stylelint|@ts-|istanbul|\bc8 ignore|v8 ignore|webpack\w*:|#__|sourceMappingURL|^\s*#?(?:end)?region\b|copyright|licen[sc]e|^\s*(?:=+|-+|\*+)\s*$/i;
/** Code that somebody switched off. */
const CODE = /[;{}]\s*$|=>|[!=]==?\s|^\s*(?:const|let|var|return|import|export|await|if|for|while|throw)\b.*[(='"]|^\s*[\w.]+\([^)]*\)\s*$/;

const starts = (file: string): RegExp => (HASH.test(file) ? /^\s*#+(?!!)\s?(.*)$/ : DASHES.test(file) ? /^\s*--+\s?(.*)$/ : /^\s*\/\/+\s?(.*)$/);
const indent = (l: string): number => l.match(/^\s*/)![0].length;
const plain = (l: string): string => l.replace(/^\s*(?:\{\s*)?(?:\/\*+|<!--)?/, "").replace(/(?:\*+\/|-->)\s*\}?\s*$/, "").replace(/^\s*\*(?!\*)\s?/, "").trimEnd();

/** The comment that ends right above line `i` (from 0). */
function above(file: string, all: string[], i: number): Remark | null {
  const one = starts(file);
  let to = i - 1;
  while (to >= 0 && /^\s*@\w/.test(all[to])) to--;             // decorators: @Get(":id")
  if (to < 0) return null;
  let from = to, text: string[];
  if (/(?:\*\/\s*\}?|-->)\s*$/.test(all[to])) {
    const open = /-->\s*$/.test(all[to]) ? "<!--" : "/*";
    while (from > 0 && to - from < 60 && !all[from].includes(open)) from--;
    if (!new RegExp(`^\\s*(?:\\{\\s*)?${open === "/*" ? "\\/\\*" : open}`).test(all[from])) return null;
    text = all.slice(from, to + 1).map(plain);
    const tag = text.findIndex((l) => /^\s*@\w/.test(l));       // @param and the like
    if (tag >= 0) text = text.slice(0, tag);
  } else {
    if (!one.test(all[to])) return null;
    while (from > 0 && one.test(all[from - 1])) from--;
    text = all.slice(from, to + 1).map((l) => l.match(one)![1]);
  }
  return remark(from + 1, text);
}

/** The comment at the end of a line of code. */
function beside(file: string, l: string, n: number): Remark | null {
  const m = l.match(HASH.test(file) ? /^(.*\S)\s+#\s+(.+)$/ : DASHES.test(file) ? /^(.*\S)\s+--\s+(.+)$/ : /^(.*\S)\s+(?:\/\/\s*(.+)|\/\*+\s*(.+?)\s*\*\/)\s*$/);
  if (!m || ["'", '"', "`"].some((q) => m[1].split(q).length % 2 === 0)) return null;     // still inside a text
  return remark(n, [m[2] || m[3]]);
}

function remark(line: number, text: string[]): Remark | null {
  const kept = text.filter((l) => !NOT_A_REMARK.test(l) && !CODE.test(l)).join("\n").trim();
  return kept.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").length >= 3 || /[\u3400-\u9fff]{4}/.test(kept) ? { line, text: kept.replace(/\s+/g, " ") } : null;
}

/** The sentence that gives a reason, or asks for something. */
function reason(r: Remark | null): Remark | null {
  if (!r) return null;
  const x = reasons([{ source: "comment", ref: "", text: r.text }]), q = x.why[0] || x.constraints[0] || x.rejected[0];
  return q ? { line: r.line, text: q.text } : null;
}

/**
 * What the comment at these lines says (from 1, both included): on them or right above, whatever it is. Of the function or block
 * they are in, only when it gives a reason: it may be about something else.
 */
export function remarkAt(file: string, content: string, from: number, to: number): Remark | null {
  const all = content.replace(/\r/g, "").split("\n");
  if (from < 1 || from > all.length) return null;
  const near: Remark[] = [], one = starts(file);
  for (let i = from; i <= Math.min(to, all.length); i++) {
    const r = beside(file, all[i - 1], i) || (one.test(all[i - 1]) ? above(file, all, i) : null) || (i === from ? above(file, all, i - 1) : null);
    if (r) near.push(r);
  }
  const best = near.map(reason).find(Boolean);
  if (best || near.length) return best && near.length > 1 ? best : near[0] || null;
  let depth = Math.min(...all.slice(from - 1, to).filter((l) => l.trim()).map(indent));
  for (let i = from - 2, steps = 0; i >= 0 && steps < 80 && depth > 0 && Number.isFinite(depth); i--, steps++) {
    if (!all[i].trim() || indent(all[i]) >= depth || one.test(all[i]) || /^\s*[)\]}]/.test(all[i])) continue;
    depth = indent(all[i]);
    const r = beside(file, all[i], i + 1), found = reason(r) || reason(above(file, all, i));
    if (found) return found;
  }
  return null;
}
