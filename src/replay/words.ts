// A rewritten block hides the one word that matters. This cuts a changed block into the smallest edits between the old
// text and the new one, so each can be undone alone.
import type { Hunk } from "./culprit";

export interface Edit { was: [number, number]; now: [number, number] }   // positions in the old and the new words
export interface Cut { was: string[]; now: string[]; edits: Edit[] }

const words = (s: string): string[] => s.match(/[A-Za-z_$][\w$]*|\d[\w.]*|\s+|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|=>|[=!]==?|&&|\|\||\?\?|\?\.|\.\.\.|[<>]=|\+\+|--|[+\-*/]=|[^\s\w]/g) || [];
const blank = (w: string): boolean => /^\s+$/.test(w);

/** The longest run of words both have in common, ignoring how they are spaced. */
export function cut(h: Hunk): Cut | null {
  const was = words(h.was.join("\n")), now = words(h.now.join("\n"));
  const a = was.map((w, i) => i).filter((i) => !blank(was[i])), b = now.map((w, i) => i).filter((i) => !blank(now[i]));
  if (!a.length || !b.length || a.length * b.length > 4_000_000) return null;
  const n = a.length, m = b.length;
  const t = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    t[i * (m + 1) + j] = was[a[i]] === now[b[j]] ? t[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(t[(i + 1) * (m + 1) + j], t[i * (m + 1) + j + 1]);
  }
  const edits: Edit[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && was[a[i]] === now[b[j]]) { i++; j++; continue; }
    const i0 = i, j0 = j;
    while (i < n || j < m) {
      if (i < n && j < m && was[a[i]] === now[b[j]]) break;
      if (j >= m || (i < n && t[(i + 1) * (m + 1) + j] >= t[i * (m + 1) + j + 1])) i++; else j++;
    }
    const span = (list: number[], from: number, to: number, all: string[]): [number, number] => (from < to ? [list[from], list[to - 1] + 1] : from < list.length ? [list[from], list[from]] : [all.length, all.length]);
    edits.push({ was: span(a, i0, i, was), now: span(b, j0, j, now) });
  }
  return edits.length > 1 && edits.length <= 60 ? { was, now, edits } : null;
}

/** The block as it is now, with only these edits undone. */
export function undo(h: Hunk, c: Cut, edits: Edit[]): Hunk {
  let out = "", at = 0;
  for (const e of c.edits) {
    if (!edits.includes(e)) continue;
    out += c.now.slice(at, e.now[0]).join("") + c.was.slice(...e.was).join("");
    at = e.now[1];
  }
  out += c.now.slice(at).join("");
  return { ...h, was: out.split("\n") };
}

/** Swapped words first, short ones before long ones: `round` for `floor` is likelier than a missing bracket. */
export function likely(c: Cut): Edit[] {
  const size = (e: Edit): number => (e.was[1] - e.was[0]) + (e.now[1] - e.now[0]);
  const swap = (e: Edit): boolean => e.was[1] > e.was[0] && e.now[1] > e.now[0] && /[\w"'<>=!&|+\-*/]/.test(c.was.slice(...e.was).join("") + c.now.slice(...e.now).join(""));
  return [...c.edits].sort((x, y) => Number(swap(y)) - Number(swap(x)) || size(x) - size(y));
}

/** Only the lines these edits are on, and the words themselves when it is a single swap. */
export function shown(h: Hunk, c: Cut, edits: Edit[]): Hunk {
  const lineOf = (all: string[], i: number): number => all.slice(0, i).join("").split("\n").length - 1;
  const lines = (all: string[], spans: Array<[number, number]>, text: string[]): [number, string[]] => {
    const real = spans.filter(([x, y]) => y > x);
    if (!real.length) return [spans.length ? lineOf(all, spans[0][0]) : 0, []];
    const from = Math.min(...real.map(([x]) => lineOf(all, x))), to = Math.max(...real.map(([, y]) => lineOf(all, y)));
    return [from, text.slice(from, to + 1)];
  };
  const [w0, was] = lines(c.was, edits.map((e) => e.was), h.was), [n0, now] = lines(c.now, edits.map((e) => e.now), h.now);
  const e = edits[0], x = c.was.slice(...e.was).join(""), y = c.now.slice(...e.now).join("");
  return { ...h, wasAt: h.wasAt + w0, at: h.at + n0, was, now, words: edits.length === 1 && !(x + y).includes("\n") && (x + y).length < 80 ? [x, y] : undefined };
}
