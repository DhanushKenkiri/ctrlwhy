// Claude Code hooks. Claude Code runs `ctrlwhy hook <Event>` and passes the event as JSON on stdin. A hook never fails
// the agent: anything unexpected ends quietly with exit code 0. It stops one thing only: the first edit in a session
// that would bring back code a decision removed, or break a team rule. The agent is given the reason, in the team's
// own words, and asked to check with the user; if it tries the same edit again, it goes through.
import * as fs from "node:fs";
import * as path from "node:path";
import { checkEdit, linesAddedByEdit, textAfterEdit } from "../core/guard";
import { hiddenFailure, isCorrection, learnFromSession, normalizeCommand, record } from "../core/learn";
import { Memory } from "../core/memory";
import { renderDecision, renderRule } from "../core/render";
import { runDetached } from "../self";
import { clip, envVar, prRef, toPosix } from "../core/util";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    if (process.stdin.isTTY) { resolve(""); return; }
    // A safety net in case stdin never closes. Cleared and unref'd, so it never keeps the process alive.
    const timer = setTimeout(() => resolve(data), 3000);
    timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => { clearTimeout(timer); resolve(data); });
  });
}

function out(event: string, extra: { additionalContext?: string; systemMessage?: string; deny?: string }): void {
  const o: Json = {};
  if (extra.additionalContext) o.hookSpecificOutput = { hookEventName: event, additionalContext: extra.additionalContext };
  if (extra.deny) o.hookSpecificOutput = { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: extra.deny };
  if (extra.systemMessage) o.systemMessage = extra.systemMessage;
  if (Object.keys(o).length) process.stdout.write(JSON.stringify(o));
}

/** Why an edit was stopped, for the agent: the conflict, the decision's own words, and what to do next. */
function stopReason(f: import("../core/guard").Finding): string {
  const d = f.decision;
  const parts = [`Ctrl+Why stopped this edit to ${f.file}. ${f.message}${/[.!?]["”']?$/.test(f.message) ? "" : "."}`];
  if (d) {
    parts.push(`Decided by ${d.decidedBy.name} on ${d.at.slice(0, 10)}${d.pr ? ` in ${prRef(d)}` : ""}.`);
    const asks = d.constraints[0];
    if (asks && !f.message.includes(asks.text.slice(0, 40))) parts.push(`It asks: "${clip(asks.text, 220)}"`);
    const no = d.rejected[0];
    if (no) parts.push(`Turned down at the time: "${clip(no.text, 200)}"`);
  }
  parts.push("Tell the user about this decision and ask before going ahead. If they confirm, make the same edit again: Ctrl+Why will not stop it a second time in this session.");
  return parts.join("\n");
}

function filePathOf(input: Json): string | undefined {
  const t = input.tool_input || {};
  return t.file_path || t.notebook_path || t.path;
}

/** What to tell the agent at the start of a session: the team's rules, in a few lines. */
function sessionBrief(m: Memory): string {
  const rules = m.store.rules().filter((r) => r.status === "accepted");
  const s = m.state();
  const lines = [`Ctrl+Why memory for this repository: ${s.decisions} decisions with their reasons, from ${s.commits} commits${s.github?.prsFetched ? ` and ${s.github.prsFetched} pull requests` : ""}.`];
  if (rules.length) {
    lines.push("Team rules (accepted by the developer):");
    for (const r of rules.slice(0, 15)) lines.push(renderRule(r, false, false));
  }
  lines.push("Before editing a file, Ctrl+Why will brief you on decisions that shaped it. Use the ctrlwhy MCP tools (context, why, search, check) or the `ctrlwhy` CLI to ask why code is the way it is.");
  return lines.join("\n");
}

/** What to tell the agent before it edits a file it has not touched yet in this session. */
function fileBrief(m: Memory, rel: string): string {
  const c = m.context({ files: [rel], limit: 3 });
  const parts: string[] = [];
  const rules = c.rules.filter((r) => r.paths.length);
  if (rules.length) parts.push("Team rules for this file:\n" + rules.map((r) => renderRule(r, false, false)).join("\n"));
  const ds = c.decisions.filter((d) => d.why.length || d.constraints.length || d.revertedBy).slice(0, 2);
  if (ds.length) parts.push("Decisions that shaped it:\n" + ds.map((d) => renderDecision(d, { compact: true })).join("\n\n"));
  if (c.reverts.length) parts.push(`Changes here were reverted before: ${c.reverts.slice(0, 2).map((r) => `"${r.subject}"`).join(", ")}.`);
  if (c.coupled.length) parts.push(`Usually changes with: ${c.coupled.slice(0, 3).map((x) => `${x.with} (${x.together}/${x.total})`).join(", ")}.`);
  if (!parts.length) return "";
  return clip(`Ctrl+Why, before you edit ${rel}:\n` + parts.join("\n\n"), 2400);
}

/** The text a shell tool printed, whatever shape Claude Code reports it in. */
function shellOutput(input: Json): string {
  const r = input.tool_response;
  if (!r) return "";
  if (typeof r === "string") return r;
  return [r.stdout, r.stderr, r.output, r.content, r.error].filter((x) => typeof x === "string").join("\n");
}

export async function runHook(event: string): Promise<void> {
  let input: Json = {};
  let raw = "";
  try { raw = await readStdin(); input = JSON.parse(raw || "{}"); } catch { return; }
  if (envVar("HOOK_DEBUG")) {
    try { fs.appendFileSync(path.join(envVar("HOME") || ".", "hook-debug.jsonl"), JSON.stringify({ event, input }) + "\n"); } catch { /* best effort */ }
  }
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let m: Memory;
  try { m = await Memory.open(cwd, { github: "off" }); } catch { return; } // not a git repository: nothing to do
  const session = String(input.session_id || "unknown");
  const now = new Date().toISOString();
  const tool = String(input.tool_name || "");
  const rel = (f: string) => m.rel(f);

  switch (event) {
    case "SessionStart": {
      record(m.store, session, { t: now, type: "start", text: input.source ? String(input.source) : undefined });
      const s = m.state();
      // Keep history current without slowing the start: read new commits in the background.
      if (!s.lastSync || (s.head && fs.existsSync(path.join(m.root, ".git")) && await headMoved(m))) runDetached(["sync", "--quiet"], m.root);
      out("SessionStart", { additionalContext: s.lastSync ? sessionBrief(m) : "Ctrl+Why is reading this repository's history for the first time; its memory will be ready shortly." });
      return;
    }
    case "UserPromptSubmit": {
      const prompt = String(input.prompt || "");
      if (isCorrection(prompt)) record(m.store, session, { t: now, type: "prompt", text: prompt });
      return;
    }
    case "PreToolUse": {
      if (EDIT_TOOLS.has(tool)) {
        const f = filePathOf(input);
        if (!f) return;
        const r = toPosix(rel(f));
        const done = m.store.briefed(session);
        // An edit that undoes a decision or breaks a team rule is stopped once, with the reason.
        let current: string | null = null;
        try { current = fs.readFileSync(path.isAbsolute(f) ? f : path.join(m.root, f), "utf8"); } catch { /* a new file */ }
        const after = textAfterEdit(tool, input.tool_input || {}, current);
        const edit = after === null ? undefined : { before: (current ?? "").split(/\r?\n/), after: after.split("\n") };
        const conflict = await checkEdit(m, r, linesAddedByEdit(tool, input.tool_input || {}, current), edit).catch(() => null);
        if (conflict) {
          const key = `stop:${conflict.rule?.id || conflict.decision?.id || conflict.message.slice(0, 80)}`;
          if (!done.has(key)) {
            m.store.markBriefed(session, [key, r]);
            out("PreToolUse", { deny: stopReason(conflict) });
            return;
          }
        }
        if (done.has(r)) return;
        m.store.markBriefed(session, [r]);
        const brief = fileBrief(m, r);
        if (brief) out("PreToolUse", { additionalContext: brief });
        return;
      }
      if (SHELL_TOOLS.has(tool)) {
        const cmd = normalizeCommand(String(input.tool_input?.command || ""));
        const rule = m.store.rules().find((x) => x.status === "accepted" && x.signature?.command && x.signature.command === cmd);
        if (rule) out("PreToolUse", { additionalContext: `Ctrl+Why team rule: ${rule.text}` });
      }
      return;
    }
    case "PostToolUse": {
      if (EDIT_TOOLS.has(tool)) {
        const f = filePathOf(input);
        if (f) record(m.store, session, { t: now, type: "edit", tool, file: toPosix(rel(f)) });
      } else if (SHELL_TOOLS.has(tool)) {
        const cmd = String(input.tool_input?.command || "");
        // `npm test | tail -n 40` exits 0 even when npm test failed: read the output for that.
        const hidden = hiddenFailure(cmd, shellOutput(input));
        if (hidden) {
          record(m.store, session, { t: now, type: "failure", tool, command: cmd, error: hidden });
          const rule = m.store.rules().find((x) => x.status === "accepted" && x.signature?.command && x.signature.command === normalizeCommand(cmd));
          if (rule) out("PostToolUse", { additionalContext: `Ctrl+Why team rule: ${rule.text}` });
        } else record(m.store, session, { t: now, type: "command", tool, command: cmd });
        if (/\bgit\s+(?:commit|merge|rebase|cherry-pick|revert|pull|am)\b/.test(cmd)) runDetached(["sync", "--quiet"], m.root);
      }
      return;
    }
    case "PostToolUseFailure": {
      if (SHELL_TOOLS.has(tool)) {
        const cmd = String(input.tool_input?.command || "");
        const error = String(input.error || input.tool_response?.stderr || input.tool_response || "");
        record(m.store, session, { t: now, type: "failure", tool, command: cmd, error });
        const rule = m.store.rules().find((x) => x.status === "accepted" && x.signature?.command && x.signature.command === normalizeCommand(cmd));
        if (rule) out("PostToolUseFailure", { additionalContext: `Ctrl+Why team rule: ${rule.text}` });
      }
      return;
    }
    case "Stop":
    case "SubagentStop": {
      const learned = learnFromSession(m.store, session, rel);
      if (learned.length) {
        out(event, { systemMessage: `Ctrl+Why noticed ${learned.length} thing${learned.length > 1 ? "s" : ""} worth remembering from this session. Review with \`ctrlwhy rules review\` or in the Ctrl+Why panel.` });
      }
      return;
    }
    case "SessionEnd": {
      record(m.store, session, { t: now, type: "end", text: input.reason ? String(input.reason) : undefined });
      learnFromSession(m.store, session, rel);
      return;
    }
    default:
      return;
  }
}

async function headMoved(m: Memory): Promise<boolean> {
  try {
    const head = fs.readFileSync(path.join(m.root, ".git", "HEAD"), "utf8").trim();
    const ref = head.startsWith("ref: ") ? head.slice(5) : null;
    const sha = ref ? fs.readFileSync(path.join(m.root, ".git", ref), "utf8").trim() : head;
    return Boolean(sha) && sha !== m.state().head;
  } catch { return false; }
}
