// The page at ctrlwhy.web.app/try, and at any GitHub file address with github.com changed to ctrlwhy.web.app.
import type { Quote } from "../core/types";
import { ask, parseLink, type Answer } from "./ask";
import { Problem } from "./github";
import examples from "../../web/examples.json";

const REPO = "https://github.com/DhanushKenkiri/ctrlwhy";
type Kid = Node | string | false | undefined;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) if (k) e.append(k);
  return e;
}
const $ = (id: string) => document.getElementById(id)!;
const out = (href: string, ...kids: Kid[]) => el("a", { href, target: "_blank", rel: "noopener" }, ...kids);

/** What someone wrote, as they wrote it. Only `code` marks are drawn; everything else stays text. */
function said(text: string): Node[] {
  return text.split(/(`[^`]+`)/).filter(Boolean).map((p) => (/^`.+`$/.test(p) ? el("code", {}, p.slice(1, -1)) : document.createTextNode(p)));
}
const WHERE: Record<string, string> = { commit: "in the commit", pr: "in the pull request", review: "in the review", comment: "in the discussion", issue: "in the issue" };
function quote(q: Quote, sha: string, big = false): HTMLElement {
  const by = [q.author, q.source === "commit" && q.ref !== sha ? "in another commit of the pull request" : WHERE[q.source] || q.source].filter(Boolean).join(", ");
  return el("figure", { class: big ? "q big" : "q" }, el("blockquote", {}, "“", ...said(q.text), "”"), el("figcaption", {}, q.url ? out(q.url, by) : by));
}
const date = (iso: string) => new Date(iso).toLocaleDateString("en", { year: "numeric", month: "long", day: "numeric" });

function code(a: Answer): HTMLElement {
  const indent = Math.min(...a.code.filter((c) => c.text.trim()).map((c) => c.text.match(/^\s*/)![0].length));
  return el("div", { class: "code", tabindex: "0", role: "region", "aria-label": `${a.path}, line ${a.line}` },
    el("div", { class: "file" }, out(`https://github.com/${a.owner}/${a.repo}/blob/${a.ref}/${a.path}#L${a.line}`, `${a.owner}/${a.repo}`), ` ${a.path}`),
    ...a.code.map((c) => el("div", { class: c.n === a.line ? "l on" : "l" }, el("i", {}, String(c.n)), el("span", {}, c.text.slice(Number.isFinite(indent) ? indent : 0) || " "))));
}

function show(a: Answer): void {
  const d = a.decision, lineText = a.code.find((c) => c.n === a.line)?.text.trim() || "";
  document.title = `Why is ${lineText.slice(0, 60) || "this line"} there? · Ctrl+Why`;
  const box = $("answer");
  const first = d?.why[0], title = d?.title || a.commit.subject;
  // Chat in the thread is often about the work and not about the line, so it only counts when it is all there is.
  const also = [...(d?.why.slice(1) || []), ...(d?.constraints || []), ...(d?.rejected || []), ...(first ? [] : d?.context || [])].filter((q) => q.source !== "comment").slice(0, 3);
  const parts: Kid[] = first ? [quote(first, a.commit.sha, true)] : [el("p", { class: "none" }, also.length ? "The change that put it there:" : "Nobody wrote a reason down. All there is is the change that put it there:"), el("p", { class: "title" }, ...said(title))];
  if (also.length) parts.push(el("section", {}, el("h2", {}, "Also written about it"), ...also.map((q) => quote(q, a.commit.sha))));

  const approvers = (d?.approvedBy || []).filter((n) => !/\[bot\]$/.test(n));
  const facts = el("p", { class: "facts" }, first ? el("b", {}, ...said(title)) : "", first ? ". " : "",
    `${a.commit.author}, ${date(a.commit.at)}. `, out(a.commit.url, `Commit ${a.commit.sha.slice(0, 7)}`), ...(d?.pr && d.url ? [", ", out(d.url, `pull request #${d.pr}`)] : []),
    approvers.length ? `, approved by ${approvers.slice(0, 3).join(", ")}` : "", ".",
    a.was ? ` The file was called ${a.was} then.` : "", a.hops ? ` Skipped ${a.hops} commit${a.hops > 1 ? "s" : ""} that only changed formatting.` : "");
  const share = `${location.origin}/${a.owner}/${a.repo}/blob/${a.pin}/${a.path}#L${a.line}`;
  const copy = el("button", { class: "btn g", type: "button" }, "Copy link");
  copy.onclick = async () => { try { await navigator.clipboard.writeText(share); copy.textContent = "Copied"; } catch { prompt("Copy this link", share); } setTimeout(() => (copy.textContent = "Copy link"), 1800); };
  box.replaceChildren(code(a), el("div", { class: "why" }, ...parts, facts, el("div", { class: "act" }, copy, out(REPO, "Star Ctrl+Why on GitHub"))));
  $("more").hidden = false;
}

function fail(e: unknown): void {
  const p = e instanceof Problem ? e : new Problem("network", "Something went wrong while reading that line.");
  if (!(e instanceof Problem)) console.error(e);
  $("answer").replaceChildren(el("div", { class: "why" }, el("p", { class: "title" }, p.message),
    p.kind === "limit" || p.kind === "missing" ? el("p", { class: "none" }, "On your own machine there is no limit, and private repos work too: ", el("code", {}, "npm install -g ctrlwhy")) : ""));
  $("more").hidden = p.kind !== "limit" && p.kind !== "missing";
}

let turn = 0;
async function run(address: string): Promise<void> {
  const mine = ++turn;
  ($("link") as HTMLInputElement).value = address;
  document.body.classList.add("asked");
  try {
    const link = parseLink(address);
    const k = `${link.owner}/${link.repo}/${link.rest.join("/")}#L${link.line}`.toLowerCase();
    const known = (examples as unknown as Record<string, Answer>)[k];
    if (known) return show(known);
    const status = el("p", { class: "wait", role: "status" }, "Opening the file");
    $("answer").replaceChildren(status);
    const started = Date.now();
    const a = await ask(link, { say: (t) => { if (mine === turn) status.textContent = Date.now() - started > 9000 ? `${t}. A long history can take a minute` : t; } });
    if (mine === turn) show(a);
  } catch (e) { if (mine === turn) fail(e); }
}

function open(): void {
  if (/^\/[^/]+\/[^/]+\/(blob|blame)\//.test(location.pathname)) { void run(`https://github.com${location.pathname}${location.search}${location.hash}`); return; }
  const given = new URLSearchParams(location.search).get("u");
  if (given) { void run(given); return; }
  document.body.classList.remove("asked"); $("answer").replaceChildren(); $("more").hidden = true; turn++;
  document.title = "Why is this line here? · Ctrl+Why";
}

$("form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const v = ($("link") as HTMLInputElement).value;
  try {
    const l = parseLink(v);
    history.pushState(null, "", `/${l.owner}/${l.repo}/blob/${l.rest.map(encodeURIComponent).join("/")}#L${l.line}${l.end ? `-L${l.end}` : ""}`);
    open();
  } catch (e) { document.body.classList.add("asked"); fail(e); }
});
($("link") as HTMLInputElement).addEventListener("focus", (e) => (e.target as HTMLInputElement).select());
addEventListener("popstate", open);
open();
