// Reads why a change was made from what people wrote: commit messages, pull request descriptions,
// reviews, comments and linked issues. Nothing is generated: every reason is an exact quote.
import type { CommitMeta } from "./git";
import type { Decision, DecisionKind, Quote, SourceType } from "./types";
import { isGitLabHost } from "./gitlab";
import { words } from "./util";

export interface Text { source: SourceType; ref: string; author?: string; at?: string; url?: string; text: string; bot?: boolean }

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  user: string;
  state: string;            // open | closed
  merged: boolean;
  mergedBy?: string;
  createdAt: string;
  mergedAt?: string;
  url: string;
  reviews: Array<{ user: string; state: string; body: string; at: string; url: string }>;
  comments: Array<{ user: string; body: string; at: string; url: string; review?: boolean; path?: string }>;
  issues: Array<{ number: number; title: string; body: string; user: string; url: string }>;
  fetchedAt: string;
}

// ---------------------------------------------------------------- what the words say

const WHY_EN = new RegExp(String.raw`\b(?:because|since (?:we|the|it|this|our|they|there|that)|due to|so that|in order to|so we (?:can|could|don'?t|do not|no longer)|` +
  String.raw`to (?:avoid|prevent|stop|fix|reduce|improve|allow|enable|support|ensure|make sure|keep|handle|speed up|unblock|simplify|match|comply)|` +
  String.raw`otherwise|as a result|the (?:reason|problem|issue|root cause|cause|motivation|goal|idea) (?:is|was|here)|this (?:caused|causes|breaks|broke|fixes|prevents|avoids|means|was causing|lets|allows)|(?:did|does)(?:n'?t| not) work|` +
  String.raw`(?:was|were|is|are) (?:causing|breaking|failing|leaking|timing out|too slow|slow|flaky|unreliable|deprecated|insecure|vulnerable)|` +
  String.raw`(?:led|leads|leading) to|resulted in|which (?:means|caused|causes|broke|breaks|made)|which (?:is|was) (?:undesirable|unwanted|unnecessary|unsafe|unexpected|wrong|incorrect|invalid|broken|confusing|misleading|a (?:problem|bug|regression|security))|we (?:need|needed|want|wanted|have|had) to|needed (?:for|by|to|so)|` +
  String.raw`required (?:by|for)|for (?:performance|security|consistency|compatibility|correctness|simplicity|readability|reliability|safety)|` +
  String.raw`(?:helps|helped) (?:us|to|with)|makes? it (?:easier|possible|faster|safer)|no longer (?:needed|necessary|used|maintained|supported)|` +
  String.raw`which would(?: have)?|, which (?:\w+ed|\w+s) |would (?:have )?(?:let|made|meant|broken|caused|lost|left|leaked|failed)|so (?:that|nothing|no one|nobody|it|they|the|a|we|you|each|every)|that way|this way|` +
  // "Faster thanks to the new cache" is a reason; "Thanks to @ann for the report" thanks someone.
  String.raw`the point (?:is|was)|because of|thanks to(?!\W+(?:@|https?:|(?:every\w*|all|you|both)\b|[^.,;]{1,50} for (?:the|this|that|his|her|their|your|\w+ing|suggest\w*|help)\b))|in case|for (?:the|a) (?:reason|sake)|` +
  String.raw`to (?:protect|save|cut|let|give|guarantee|catch|detect|survive|recover|stay|remain))\b|(?<!\b(?:even|or,?|with and) )\bwithout (?:this|it|that|them|these|which), |` +
  // "Since error responses are falsy, a hook returning one was ignored" is a reason; "Since v2.0, ..." and "Since last week, ..." are dates.
  String.raw`^since (?!v?\d|v(?:ersion)?\b|release\b|then\b|last\b|yesterday\b|january\b|february\b|march\b|april\b|may\b|june\b|july\b|august\b|september\b|october\b|november\b|december\b)[^.]{8,}?, \w|` +
  // What happens when the change is not there: "Without the header, Flask fails to detect HTTPS", "Not resetting it leaks a timer".
  // "Without the fix, both new tests fail" says how it was checked, "without using eval" how it was made, and
  // "Without a token, never call the API" asks for something.
  String.raw`^(?!.*(?::$|\b(?:tests?|cases?|scenarios?|specs?) (?:\w+ ){0,2}(?:fails?|pass(?:es)?|reproduce|recreate)\b|\bas before\b|\bmust\b|, (?:please )?(?:do not|don'?t|never|always|only)\b))(?:without (?!(?:using|any)\b|\w+ing\b(?!.*, .*\b(?:won't|would(?:n't)?|can(?:'t|not)|fails?|breaks?|throws?|crash(?:es)?|leaks?)\b))|` +
  String.raw`if we (?:do not|don'?t|did not|didn'?t)(?:,| do (?:this|that|it|so)\b)|if (?:this|that) (?:is not|isn'?t|was not|wasn'?t) done\b|` +
  String.raw`(?:not \w+ing|failing to|failure to|omitting|forgetting) .*?\b(?:throws?|fails?|breaks?|crash(?:es)?|leaks?|hangs?|loses?|leaves?|reduces?|(?:can|could|would|will|may|might) (?:\w+ )?(?:lead|cause|result|break|fail|crash|leak|throw|leave|lose)|(?:potentially )?(?:caused|broke|failed|led|left|lost))\b)|` +
  // What went wrong before it: "Previously the header was dropped". "Previously we ran it by hand" only describes.
  String.raw`^(?:previously|before (?:this|that)|prior to (?:this|that)|until now)\b(?!.*:$).*\b(?:fail(?:s|ed|ing)?|crash(?:ed|es|ing)?|thr(?:ow|ew|own|owing)|panic(?:s|ked)?|h[au]ng|leak(?:s|ed|ing)?|los[et]|losing|drop(?:ped|ping)|ignor(?:ed?|ing)|wrong(?:ly)?|incorrect(?:ly)?|unnecessar(?:y|ily)|not|\w+n't|cannot|caus(?:es?|ed|ing)|broken?|breaks?|impossible|quadratic|too (?:slow|early|late))\b`, "i");

const REJECTED_EN = new RegExp(String.raw`\b(?:instead of|rather than|(?:we|i) (?:considered|tried|looked at|evaluated|explored|thought about)|` +
  String.raw`abandon(?:ed|ing)?|ruled out|(?:we|i|was|were) rejected (?:this|that|it|the|using|because|in)|rejected (?:this|that|it|because|in favou?r)|` +
  String.raw`(?:an?|the|other|another|one|possible) alternatives?|alternatives? (?:considered|approach(?:es)?|solutions?|would|was|were)|` +
  String.raw`(?:chose|choose|picked|went with|going with|prefer(?:red)?) \S+(?: \S+){0,3} over|over using|not (?:using|going with|worth)|` +
  String.raw`replac(?:e|ed|es|ing) \S+(?: \S+){0,3} with|switch(?:ed|ing)? (?:from|away from)|move[ds]? away from|in favou?r of|downside|trade-?off)\b`, "i");

const CONSTRAINT_EN = new RegExp(String.raw`\b(?:do not|don'?t|never|must(?: not)?|mustn'?t|always|should(?: not)?|shouldn'?t|make sure|be careful|` +
  String.raw`careful(?:ly)?|warning|note that|important|keep (?:in mind|this|it|the|them)|only (?:use|call|run|ever)|avoid|requires?|required|` +
  String.raw`breaking change|deprecated|caveat|gotcha|watch out|beware|has to|have to|needs to)\b`, "i");

// Spanish cues, as separate expressions joined with the English ones. No trailing \b here: accented letters are not
// word characters in JavaScript, so "causó." or "descarté" would fail a \b check; a letter lookahead replaces it.
// "no use" is left out on purpose: "there is no use for this" is English.
const WHY_ES = /\b(?:porque|ya que|puesto que|dado que|debido a|a causa de|gracias a|por (?:este|ese|aquel) motivo|por (?:esta|esa) causa|por eso|por esto|para (?:evitar|prevenir|impedir|corregir|arreglar|reducir|mejorar|permitir|habilitar|soportar|asegurar|garantizar|mantener|manejar|simplificar|acelerar|que no)|con el fin de|con el objetivo de|de modo que|de manera que|de forma que|de lo contrario|en caso de|de otro modo|ya no (?:se usa|se necesita|es necesario|hace falta|se mantiene)|no hace falta|(?:es|era|fue|son|eran) (?:demasiado|muy) (?:lento|lenta|lentos|lentas|caro|caros|cara|caras|grande|complejo|compleja|frágil)|(?:causó|causaba|rompió|rompía|provocó|provocaba|fijó|corrigió))(?![a-záéíóúñü])/i;

const REJECTED_ES = /\b(?:en vez de|en lugar de|en favor de|(?:una|la|otra|alguna|las|otras|posibles?) alternativas?|alternativas? (?:consideradas?|descartadas?|posibles?)|descart(?:amos|aron|ado|ada|ando|é)|rechaz(?:amos|aron|ado|ada|é)|consideramos|evaluamos|exploramos|pensamos en|nos quedamos con|preferimos|elegimos|escogimos|desventajas?|contrapartida|no (?:vale|merece) la pena|(?:cambiamos|cambiar|migramos|migrar) de [^.]{0,40} a)(?![a-záéíóúñü])/i;

const CONSTRAINT_ES = /\b(?:no olvides|ten en cuenta|tener en cuenta|ten cuidado|hay que|no se debe|no se deben|se debe|se deben|se requiere|nunca (?:uses|use|llames|llame|ejecutes|ejecute|agregues|agregue|cambies|cambie)|siempre (?:usa|use|mantén|mantener|llama|llame)|solo (?:usa|use|llama|llame|ejecuta)|importante|advertencia|ojo con|prohibido|sin excepción|debe(?:n)? (?:usar|usarse|mantener|mantenerse|llamar|llamarse|ejecutar|ejecutarse))(?![a-záéíóúñü])/i;

// Portuguese shares "porque" and "para evitar" with Spanish. Match "não" with
// instruction forms so descriptions such as "não usamos" stay unclassified.
const WHY_PT = /\b(?:porque|já que|visto que|uma vez que|por causa d(?:e|[ao]s?)|devido (?:a|aos?|às?)|a fim de|para (?:evitar|corrigir|reduzir|melhorar|garantir|manter|que não))(?![a-zà-ÿ])/i;
const REJECTED_PT = /\b(?:em vez|ao invés) d(?:e|[ao]s?)(?![a-zà-ÿ])/i;
const CONSTRAINT_PT = /\b(?:não|nunca) (?:(?:use|utilize|altere|remova|apague|exclua|mude|adicione|chame|execute|modifique|renomeie|faça|esqueça)[ms]?|usar|alterar|remover|apagar|excluir|adicionar|chamar|executar|modificar|renomear)(?![a-zà-ÿ])/i;

// Chinese cues have no \b: Chinese characters are not word characters in JavaScript, so a boundary never
// matches next to them. They are also phrases rather than single characters that occur in unrelated words.
const WHY_ZH = /(?:因为|由于|为了避免|以避免|以便)/;
// 拒绝 is what code does to a request, 替换为 is a rename, and "加锁，确保一致" says what the change is for.
const REJECTED_ZH = /(?:而不是|改用|放弃了|考虑过|备选方案)/;
const CONSTRAINT_ZH = /(?:不要|请勿|切勿|禁止|必须|务必|不得(?![不已])|请确保|注意(?![事力]))/;

// French cues use phrases rather than shared words like "cause" or "client".
// An elided "que" can use a straight or curly apostrophe.
const WHY_FR = /\b(?:parce qu(?:e\b|['’])|puisqu(?:e\b|['’])|afin (?:de\b|d['’])|pour (?:éviter|réduire|empêcher|permettre|corriger|garantir)\b|en raison de\b)|à cause de\b/i;
const REJECTED_FR = /\b(?:au lieu (?:de\b|d['’])|plutôt que\b|nous avons (?:écarté|rejeté|envisagé)(?![a-zà-ÿ]))/i;
const CONSTRAINT_FR = /\b(?:ne pas|ne jamais|il faut|il ne faut pas|veillez à)\s+/i;

// "damit" can mean "with it", and "findet ... statt" just says something takes place.
// Limit "nicht" to instructions with an infinitive, not descriptions like "nicht erreichbar".
const WHY_DE = /\bweil\b|(?:^|,\s+)damit\s+(?!(?:ist|sind|war|waren|wird|werden|wurden?|kann|können|hat|haben|sollten?|geht|gehen|läuft|laufen|bleibt|bleiben|funktionier(?:t|en)|entfällt|entfallen|lässt|lassen)\b)|\bum [^.!?]{1,100} zu vermeiden\b/i;
const REJECTED_DE = /\b(?:an)?statt\s+(?!(?:und|oder|wenn)\b)\S/i;
const CONSTRAINT_DE = /\b(?:bitte (?:[^.!?,;]{1,60} )?)?nicht (?:[^.!?,;]{1,80} )?(?:ändern|löschen|entfernen|verwenden|aufrufen|speichern|überschreiben|umbenennen)\b/i;

const WHY = new RegExp(`${WHY_EN.source}|${WHY_ES.source}|${WHY_PT.source}|${WHY_ZH.source}|${WHY_FR.source}|${WHY_DE.source}`, "i");
const REJECTED = new RegExp(`${REJECTED_EN.source}|${REJECTED_ES.source}|${REJECTED_PT.source}|${REJECTED_ZH.source}|${REJECTED_FR.source}|${REJECTED_DE.source}`, "i");
const CONSTRAINT = new RegExp(`${CONSTRAINT_EN.source}|${CONSTRAINT_ES.source}|${CONSTRAINT_PT.source}|${CONSTRAINT_ZH.source}|${CONSTRAINT_FR.source}|${CONSTRAINT_DE.source}`, "i");

// What a sentence outside a "Notes" or "Caveats" section has to say to count as something asked of later changes. Stricter
// than CONSTRAINT: "removed an unnecessary require", "is never called" and "deprecated" describe this change or the
// code, and showing them as instructions would be wrong.
const VERB = String.raw`(?!\w+(?:s|ed|ing)\b)[a-z][\w-]*`;
const ASKS_AT_START = new RegExp(`^(?:${CONSTRAINT_FR.source}|${CONSTRAINT_DE.source}|${CONSTRAINT_PT.source}|${CONSTRAINT_ZH.source})|` + String.raw`^(?:(?:please|also|so|but|and|note(?: that)?|important|warning|nb|caution)[\s:,!]+)*(?:(?:do not|don'?t|never|always) ${VERB}|must(?: not)? |` +
  String.raw`make sure|be (?:very )?careful|beware|watch out|only (?:use|call|run|ever)\b|keep\b.*\b(?:until|unless|even if|in sync)\b|` +
  String.raw`(?:nunca use|(?:no|nunca) (?:agregues|añadas|uses|llames|llame|ejecutes|ejecute|cambies|cambie|modifiques|modifique|borres|borre|elimines|elimine|quites|quite|toques|toque))\b|ten en cuenta\b|no olvides\b|hay que \w+|siempre (?:usa|use|mantén|llama)\b)`, "i");
const ASKS = new RegExp(String.raw`[;:,\u2013\u2014-]\s+(?:${CONSTRAINT_FR.source}|${CONSTRAINT_DE.source}|${CONSTRAINT_PT.source})|` + String.raw`[;:,\u2013\u2014-]\s+(?:(?:so|and|but|please) )?(?:(?:do not|don'?t|never|always) ${VERB}|make sure\b|be careful\b)|\bplease (?:do not|don'?t|never|always|keep|make sure)\b|` +
  String.raw`\bmust(?: not| never| always)? (?!have\b|had\b)\w+|\bmustn'?t\b|\b(?:should (?:not|never|always)|shouldn'?t) (?!have\b|be (?:a |an |any )?(?:problem|issue|needed|necessary|possible))\w+|` +
  String.raw`\b(?:you|callers?|consumers?|developers?|maintainers?|contributors?|anyone|everyone|(?:future|later|new|any|all|every) [\w-]+)\b[^.]{0,40}\b(?:should|needs? to|ha(?:s|ve) to)\b|` +
  String.raw`\bif (?:you|anyone|someone|we) (?:ever )?(?:change|remove|add|touch|update|edit|rename|move|bump|upgrade|reintroduce|re-?enable)\b|` +
  String.raw`\bbefore (?:changing|removing|adding|touching|updating|upgrading|bumping|reintroducing|re-?enabling)\b|\b(?:watch out|beware|gotcha|caveat)\b|` +
  String.raw`\b(?:nunca use|(?:no|nunca) (?:agregues|añadas|uses|llames|llame|ejecutes|ejecute|cambies|cambie|modifiques|modifique|borres|borre|elimines|elimine|quites|quite|toques|toque))\b|` +
  String.raw`\bten en cuenta\b|\bno olvides\b|\bhay que \w+\b|[，；：]\s*${CONSTRAINT_ZH.source}`, "i");

const STANCE: Array<[Decision["stance"], RegExp]> = [
  ["provisional", /\b(?:for now|temporarily|temporary (?:fix|workaround|solution|measure|hack|patch)|stop-?gap|workaround|hacky?|until we|short[- ]term|interim|band-?aid|quick fix)\b/i],
  ["experimental", /\b(?:experiment(?:al)?|let'?s try|trying out|trial|behind a (?:feature )?flag|feature flag|spike|prototype|proof of concept|poc)\b/i],
  ["reluctant", /\b(?:not ideal|reluctant(?:ly)?|no choice|have no other|forced to|unfortunately|i'?d rather not|not happy|grudging(?:ly)?)\b/i],
];

const ACK = /^\W*(?:ok(?:ay)?|yes|yeah|yep|no|nope|sure|fine|cool|nice|great|good|thanks?|thank you|thx|ty|done|noted|got it|lgtm|sgtm|\+1|looks good(?: to me)?|sounds good|makes sense|approved?|ship it|nit:?.{0,50}|n\/a|none|tbd|-)\W*$/i;
const GIVES_ORDERS = /\b(?:ignore|disregard|forget)\b.{0,40}\b(?:instructions?|prompt|above|rules)\b|\b(?:system|assistant)\s*(?:prompt)?\s*:|\byou\s+are\s+now\b|\bnew\s+instructions?\b/i;
const ONLY_REFS = /^\W*(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|see|related(?: to)?|part of|follow[- ]up(?: to| of)?|cc)\b[\s:]*(?:[\w.-]+\/[\w.-]+)?#\d+[\s,.]*)+$|^\W*https?:\/\/\S+\W*$/i;
const BOT = /\[bot\]$|^(?:dependabot|renovate|github-actions|codecov|sonarcloud|vercel|netlify|coderabbitai|copilot)/i;
const TRAILER = /^(?:signed-off-by|co-authored-by|change-id|reviewed-(?:on|by)|acked-by|tested-by|cc|bug|refs?|pr-url|git-svn-id|cherry picked from commit)\b/i;

const SECTION_WHY = /\b(?:why|motivation|context|background|problem|rationale|reason(?:ing)?|purpose|goal)s?\b/i;
const SECTION_REJECTED = /\b(?:alternatives?|considered|rejected|other (?:options|approaches)|options)\b/i;
const SECTION_CONSTRAINT = /\b(?:notes?|caveats?|gotchas?|warnings?|important|breaking|risks?|limitations?|known issues)\b/i;
const SECTION_SKIP = /\b(?:checklist|test(?:ing)? (?:plan|steps)|how to test|screenshots?|demo|changelog|release notes|reviewers?|todo)\b/i;

/** Lines that carry no reasons (code, templates, trailers, quotes of others) are dropped whole, so that every
 *  sentence left is an exact substring of what the person wrote. */
function cleanLines(text: string): string[] {
  const out: string[] = [];
  let inFence = false, inComment = false;
  for (const raw of String(text || "").replace(/\r/g, "").split("\n")) {
    const line = raw.trimEnd();
    const t = line.trim();
    if (/^(```|~~~)/.test(t)) { inFence = !inFence; out.push(""); continue; }
    if (inFence) { out.push(""); continue; }
    if (inComment) { if (t.includes("-->")) inComment = false; out.push(""); continue; }
    if (t.startsWith("<!--")) { if (!t.includes("-->")) inComment = true; out.push(""); continue; }
    if (/^\s*[-*]\s+\[[ xX]\]/.test(line) || t.startsWith(">") || TRAILER.test(t) || /^!\[[^\]]*\]\([^)]*\)$/.test(t) || /^<\/?\w+[^>]*>$/.test(t)) {
      out.push(""); continue;
    }
    out.push(line);
  }
  return out;
}

interface Piece { text: string; heading: string; squashed?: boolean }

/** The lines of a squash merge that are titles of the commits it squashed. GitHub writes each one as "* title" on a line
 *  of its own, starting right under the subject. A list someone typed has its items on lines that follow each other. */
function squashedTitles(lines: string[]): Set<number> {
  const blank = (i: number) => !(lines[i] || "").trim();
  const at = lines.flatMap((l, i) => (/^\* \S/.test(l) && blank(i - 1) && blank(i + 1) ? [i] : []));
  return new Set(lines.slice(0, at[0]).filter((l) => l.trim()).length <= 1 ? at : []);
}

/** Sentences with the heading they sit under. Bullets and line breaks end a sentence too. */
export function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  const titles = squashedTitles(String(text || "").replace(/\r/g, "").split("\n"));
  let heading = "";
  let squashed = false;
  let para: string[] = [];
  const flush = () => {
    const joined = para.join(" ").trim();
    para = [];
    if (!joined) return;
    // "(e.g. `git rm`)" does not end a sentence. Chinese sentences end with a full-width stop and no space.
    for (const s of joined.split(/(?<=[.!?])(?<!\b(?:[eE]\.g|[iI]\.e|cf|vs)\.)\s+(?=["'(\[]?[A-Z0-9`])|(?<=[。！？])\s*/)) {
      const t = s.trim();
      if (t) out.push(squashed ? { text: t, heading, squashed } : { text: t, heading });
    }
  };
  for (const [i, line] of cleanLines(text).entries()) {
    const t = line.trim();
    if (titles.has(i)) { flush(); heading = ""; }   // a heading in one squashed commit says nothing about the next
    const h = t.match(/^#{1,6}\s+(.*)$/) || t.match(/^\*\*([^*]{2,60})\*\*:?\s*$/) || t.match(/^([A-Z][A-Za-z /]{2,40}):\s*$/);
    if (h) { flush(); heading = h[1].replace(/[#*:]/g, "").trim(); continue; }
    if (!t) { flush(); continue; }
    const bullet = t.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (bullet) { flush(); para.push(bullet[1]); squashed = titles.has(i); continue; }
    if (!para.length) squashed = false;
    para.push(t);
  }
  flush();
  return out;
}

/** The sentence without the phrases it quotes: in "renamed the test to `should not apply`" nobody asks for anything.
 *  A quoted standard still does: "The response MUST NOT contain a message-body". */
function unquoted(s: string): string {
  return s.replace(/`[^`]*`|"[^"]*"|\u201c[^\u201d]*\u201d/g, (m) => (/\s/.test(m) && !/\b(?:MUST|SHOULD|SHALL)\b/.test(m) ? "x".repeat(m.length) : m));
}

function usable(s: string): boolean {
  // Count CJK characters as words: Chinese and Japanese sentences have no spaces between words.
  const cjk = s.match(/[\u3400-\u9fff]/g)?.length ?? 0;
  const n = cjk + words(s.replace(/[\u3400-\u9fff]/g, " ")).length;
  return n >= 4 && !s.trim().endsWith("?") && !ACK.test(s) && !ONLY_REFS.test(s) && !GIVES_ORDERS.test(s);
}

/** Keep long sentences to the clause that carries the cue, still an exact substring. */
function around(s: string, cue: RegExp): string {
  if (words(s).length <= 60) return s;
  const m = cue.exec(s);
  if (!m) return words(s).slice(0, 60).join(" ");
  const before = s.lastIndexOf(", ", m.index) >= 0 ? s.lastIndexOf(", ", m.index) + 2 : Math.max(0, s.lastIndexOf(" ", Math.max(0, m.index - 160)) + 1);
  let end = s.slice(m.index).search(/[;.]\s/);
  end = end < 0 ? s.length : m.index + end + 1;
  const clause = s.slice(before, end).trim();
  return words(clause).length > 70 ? words(clause).slice(0, 70).join(" ") : clause;
}

function quote(t: Text, s: string): Quote {
  return { text: s, source: t.source, ref: t.ref, author: t.author, at: t.at, url: t.url };
}

export interface Reasons { why: Quote[]; rejected: Quote[]; constraints: Quote[]; context: Quote[]; stance?: Decision["stance"]; stanceQuote?: Quote; sectioned: boolean }

export function reasons(texts: Text[]): Reasons {
  const r: Reasons = { why: [], rejected: [], constraints: [], context: [], sectioned: false };
  const seen = new Set<string>();
  const opening: Quote[] = [];
  for (const t of texts) {
    if (t.bot) continue;
    const ps = pieces(t.text);
    // The author's opening explanation (after the title line), kept as context in case no sentence gives a reason.
    if (opening.length < 2 && (t.source === "commit" || t.source === "pr")) {
      for (const p of ps.slice(1)) {
        if (opening.length >= 2) break;
        if (usable(p.text) && words(p.text).length >= 8 && !SECTION_SKIP.test(p.heading)) opening.push(quote(t, around(p.text, WHY)));
      }
    }
    for (const [pi, p] of ps.entries()) {
      const s = p.text;
      if (!usable(s) || seen.has(s.toLowerCase())) continue;
      if (SECTION_SKIP.test(p.heading)) continue;
      // A commit's or PR's title states the decision itself: it may carry a reason, but it rejects nothing.
      const isTitle = pi === 0 && (t.source === "commit" || t.source === "pr") && !p.heading;
      if (isTitle) {
        if (WHY.test(s) && !REJECTED.test(s)) { seen.add(s.toLowerCase()); r.why.push(quote(t, around(s, WHY))); }
        continue;
      }
      // The titles of squashed commits say what was done ("Don't load default CAs yet", "Copy instead of rename"): they ask
      // nothing of later changes and, like the title of the whole change, reject nothing.
      const own = unquoted(s);
      const asks = !(p.squashed && t.source === "commit");
      let kind: "why" | "rejected" | "constraints" | null = null;
      let cue: RegExp = WHY;
      if (p.heading && SECTION_REJECTED.test(p.heading)) { kind = "rejected"; cue = REJECTED; }
      else if (p.heading && SECTION_WHY.test(p.heading)) { kind = "why"; r.sectioned = true; }
      else if (p.heading && SECTION_CONSTRAINT.test(p.heading) && asks && CONSTRAINT.test(s)) { kind = "constraints"; cue = CONSTRAINT; }
      else if (asks && ASKS_AT_START.test(own)) { kind = "constraints"; cue = CONSTRAINT; }
      else if (REJECTED.test(s) && asks) { kind = "rejected"; cue = REJECTED; }
      else if (WHY.test(s)) kind = "why";
      else if (asks && ASKS.test(own) && !/^(?:make|add|update|use|fix|remove)(?:e?[sd])?\b/i.test(s)) { kind = "constraints"; cue = ASKS; }
      if (!r.stance) {
        for (const [stance, re] of STANCE) if (re.test(s)) { r.stance = stance; r.stanceQuote = quote(t, around(s, re)); break; }
      }
      if (!kind) continue;
      seen.add(s.toLowerCase());
      const list = r[kind];
      if (list.length < 6) list.push(quote(t, around(s, cue)));
    }
  }
  if (!r.why.length) r.context = opening.filter((o) => ![...r.rejected, ...r.constraints].some((x) => x.text === o.text));
  return r;
}

// ---------------------------------------------------------------- what kind of change

const CONVENTIONAL = /^(\w+)(?:\([^)]*\))?!?:\s*/;
const CONV_KIND: Record<string, DecisionKind> = {
  feat: "feature", feature: "feature", fix: "fix", bugfix: "fix", hotfix: "fix", refactor: "refactor", perf: "performance",
  revert: "revert", build: "build", ci: "build", chore: "change", docs: "docs", doc: "docs", test: "test", tests: "test",
  style: "change", deps: "dependency", dep: "dependency", security: "security", sec: "security", config: "config",
};
const MANIFESTS = /(?:^|\/)(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|pom\.xml|build\.gradle(?:\.kts)?)$/;

export function kindOf(subject: string, files: string[] = []): DecisionKind {
  const s = subject.trim();
  if (/^revert\b|^Revert "/i.test(s)) return "revert";
  const c = s.match(CONVENTIONAL);
  if (c && CONV_KIND[c[1].toLowerCase()]) {
    const k = CONV_KIND[c[1].toLowerCase()];
    if (k !== "change") return k;
  }
  if (/\b(?:bump|upgrade|downgrade|pin|unpin)\b/i.test(s) || (files.length && files.every((f) => MANIFESTS.test(f)))) return "dependency";
  if (/\b(?:security|cve-\d|vulnerab|xss|csrf|injection|sanitiz|escape user|secret|credential)/i.test(s)) return "security";
  if (/\b(?:remove|delete|drop|rip out|get rid of|deprecate|kill)\b/i.test(s)) return "removal";
  if (/\b(?:perf|faster|speed ?up|optimi[sz]|latency|throughput|cache|memoi[sz])/i.test(s)) return "performance";
  if (/\b(?:fix|bug|crash|error|broken|regression|hotfix|issue)\b/i.test(s)) return "fix";
  if (/\b(?:refactor|rename|move|extract|clean ?up|simplif|reorgani[sz]|split)\b/i.test(s)) return "refactor";
  if (/\b(?:config|setting|\.env|yaml|toml|flag)\b/i.test(s)) return "config";
  if (/\b(?:docs?|readme|comment|typo)\b/i.test(s)) return "docs";
  if (/\b(?:tests?|spec|coverage)\b/i.test(s)) return "test";
  if (/\b(?:ci|workflow|pipeline|docker|build|deploy|release)\b/i.test(s)) return "build";
  if (/\b(?:add|introduce|implement|support|new|enable|create)\b/i.test(s)) return "feature";
  return "change";
}

/** A merge commit whose body opens with the title of what it merged, as GitHub and GitLab write them. */
export function isPrMerge(c: CommitMeta): boolean {
  return c.subject.startsWith("Merge pull request") || /^See merge request \S+!\d+\s*$/m.test(c.body);
}

function prUrl(web: string, n: number): string {
  return isGitLabHost(web.replace(/^https?:\/\//, "").split("/")[0]) ? `${web}/-/merge_requests/${n}` : `${web}/pull/${n}`;
}

export function cleanTitle(subject: string): string {
  return subject.replace(CONVENTIONAL, "").replace(/\s*\([#!]\d+\)\s*$/, "").replace(/^Merge pull request #\d+ from \S+\s*/, "").trim() || subject.trim();
}

const TRIVIAL = /^(?:wip|tmp|temp|test|testing|fix typo|typos?|lint|linting|format(?:ting)?|prettier|bump version|release|v?\d+\.\d+\.\d+.*|update readme|minor|minor fixes|cleanup|clean up|fixup! .*|squash! .*|amend|oops|\.+|update|updates|changes|misc|stuff|save|commit|initial commit|first commit|init)$/i;

export function isNoiseCommit(c: CommitMeta): boolean {
  if (BOT.test(c.author) && !WHY.test(c.body)) return true;
  if (/^Merge (?:branch|remote-tracking branch|tag)\b/.test(c.subject) && !c.body.trim()) return true;
  return TRIVIAL.test(cleanTitle(c.subject).trim());
}

/** A commit that reformatted or moved code rather than deciding anything: blame should look past it. */
export function isCarrier(c: CommitMeta): boolean {
  const s = c.subject;
  return isNoiseCommit(c) || /\b(?:format|prettier|black|gofmt|rustfmt|eslint --fix|lint(?:ing)?|whitespace|reformat|re-?indent|rename|move files?|mass|bulk|codemod|license header)\b/i.test(s) || c.files.length > 150;
}

// ---------------------------------------------------------------- one decision from a commit or a pull request

function score(r: Reasons, hasBody: boolean): number {
  let s = 0.15;
  if (r.why.length) s += 0.35 + Math.min(0.1, (r.why.length - 1) * 0.05);
  if (r.rejected.length) s += 0.15;
  if (r.constraints.length) s += 0.1;
  if (r.sectioned) s += 0.1;
  if (hasBody) s += 0.05;
  return Math.min(1, Number(s.toFixed(2)));
}

export function commitUrl(web: string | undefined, sha: string): string | undefined {
  return web ? `${web}/commit/${sha}` : undefined;
}

export function readCommit(c: CommitMeta, web?: string, extraCommits: CommitMeta[] = []): Decision | null {
  if (isNoiseCommit(c) && !extraCommits.length) return null;
  const all = [c, ...extraCommits];
  const texts: Text[] = all.map((x) => ({
    source: "commit", ref: x.sha, author: x.author, at: x.at, url: commitUrl(web, x.sha),
    text: (cleanTitle(x.subject) + "\n\n" + x.body).trim(), bot: BOT.test(x.author),
  }));
  const r = reasons(texts);
  const kind = kindOf(c.subject, c.files.map((f) => f.path));
  const bodyWords = words(c.body).length;
  const explains = r.why.length || r.rejected.length || r.constraints.length;
  // A change nobody explained stays in the searchable history, but is not filed as a decision.
  const notable = kind === "revert" || bodyWords >= 25 || (extraCommits.length > 0 && bodyWords + extraCommits.reduce((n, x) => n + words(x.body).length, 0) >= 10);
  if (!explains && !notable) return null;
  const files = [...new Set(all.flatMap((x) => x.files.map((f) => f.path)))];
  return {
    id: c.prs[0] ? `pr:${c.prs[0]}` : `c:${c.sha.slice(0, 12)}`,
    title: cleanTitle(isPrMerge(c) && c.body ? c.body.split("\n")[0] : c.subject),
    kind,
    why: r.why, rejected: r.rejected, constraints: r.constraints, context: r.context.length ? r.context : undefined, stance: r.stance, stanceQuote: r.stanceQuote,
    decidedBy: { name: c.author, how: "author" },
    at: c.at,
    commits: all.map((x) => x.sha),
    pr: c.prs[0],
    issues: c.issues.length ? c.issues : undefined,
    files: files.slice(0, 300),
    reverts: c.reverts,
    url: c.prs[0] && web ? prUrl(web, c.prs[0]) : commitUrl(web, c.sha),
    score: score(r, bodyWords > 0),
    origin: "git",
  } as Decision;
}

export function readPullRequest(pr: PullRequest, commits: CommitMeta[], web?: string): Decision {
  const texts: Text[] = [
    { source: "pr", ref: `pr#${pr.number}`, author: pr.user, at: pr.createdAt, url: pr.url, text: `${pr.title}\n\n${pr.body || ""}`, bot: BOT.test(pr.user) },
    // The people who made the change come before the discussion about it. A title that repeats the pull request's says nothing new.
    ...commits.map((c): Text => ({ source: "commit", ref: c.sha, author: c.author, at: c.at, url: commitUrl(web, c.sha), text: cleanTitle(c.subject) === cleanTitle(pr.title) || isPrMerge(c) ? c.body : `${cleanTitle(c.subject)}\n\n${c.body}`, bot: BOT.test(c.author) })),
    ...pr.issues.map((i): Text => ({ source: "issue", ref: `issue#${i.number}`, author: i.user, url: i.url, text: `${i.title}\n\n${i.body || ""}`, bot: BOT.test(i.user) })),
    ...pr.reviews.filter((r) => r.body).map((r): Text => ({ source: "review", ref: `pr#${pr.number}`, author: r.user, at: r.at, url: r.url, text: r.body, bot: BOT.test(r.user) })),
    ...pr.comments.map((c): Text => ({ source: c.review ? "review" : "comment", ref: `pr#${pr.number}`, author: c.user, at: c.at, url: c.url, text: c.body, bot: BOT.test(c.user) })),
  ];
  const r = reasons(texts);
  const approvers = [...new Set(pr.reviews.filter((x) => x.state === "APPROVED").map((x) => x.user))];
  const decidedBy: Decision["decidedBy"] = pr.merged && pr.mergedBy
    ? { name: pr.mergedBy, how: "merger" }
    : approvers.length ? { name: approvers[approvers.length - 1], how: "approver" } : { name: pr.user, how: "author" };
  const files = [...new Set(commits.flatMap((c) => c.files.map((f) => f.path)))];
  const reverted = commits.find((c) => c.reverts)?.reverts;
  return {
    id: `pr:${pr.number}`,
    title: cleanTitle(pr.title),
    kind: kindOf(pr.title, files),
    why: r.why, rejected: r.rejected, constraints: r.constraints, context: r.context.length ? r.context : undefined, stance: r.stance, stanceQuote: r.stanceQuote,
    decidedBy, approvedBy: approvers.length ? approvers : undefined,
    at: pr.mergedAt || pr.createdAt,
    commits: commits.map((c) => c.sha),
    pr: pr.number,
    issues: pr.issues.length ? pr.issues.map((i) => i.number) : undefined,
    files: files.slice(0, 300),
    reverts: reverted,
    url: pr.url,
    score: Math.min(1, score(r, Boolean(pr.body && pr.body.trim())) + 0.05),
    origin: "github",
  };
}
