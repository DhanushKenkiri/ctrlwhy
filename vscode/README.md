# Ctrl+Why

**Ctrl+Z undoes. Ctrl+Y redoes. Ctrl+Why tells you why.**

Put the cursor on any line and Ctrl+Why shows the decision behind it. You get the reason in your team's exact words
from commits, pull requests and reviews, what was rejected, and who decided. Before you commit, it flags changes
that undo a decision someone made on purpose. Your coding agent gets the same memory, so it stops bringing back
what your team took out.

New: record your Node app's real requests, and when a change gives one of them a different answer, see the line that did it.

Local, free and [open source](https://github.com/DhanushKenkiri/ctrlwhy). No account, no API key, no telemetry. Your code
and history never leave your machine.

![The decision behind a line: why, what was rejected, and what it asks of later changes, in the words of the person who decided](https://ctrlwhy.web.app/img/why-this-line.jpg)

## What you get

- **The decision behind the current line**, shown at the end of the line. Hover for the reasons. Formatting and
  move commits are skipped, so you see the change that mattered.
- **Why is this here?** Press `Ctrl+Alt+W` or right-click. The Why panel shows:
  - the decision and its pull request;
  - the exact reasons, and the alternatives that were rejected;
  - the rules for the file, the files that usually change with it, and who knows the code.
- **Ask the history.** Ask "why did we drop redis?" and you get decisions with quoted reasons, not guesses.
- **Check my changes.** Before you commit, the Problems panel flags:
  - code or a dependency that a decision removed on purpose, coming back;
  - a broken team rule;
  - what earlier decisions asked later changes to respect.
- **Your coding agent gets the same memory.**
  - Copilot gets it automatically, through MCP.
  - For Cursor, Codex, Windsurf and others, run **Ctrl+Why: Connect your coding agent**.
  - Agents call `context` before editing, `why` when code looks odd, and `check` before committing.
  - Where the agent allows it, Ctrl+Why stops an edit that would undo a decision and gives the agent the reason.
    The agent then asks you before it goes on.
- **Rules learned from mistakes.** Ctrl+Why proposes a rule, with the evidence, when:
  - an agent's command fails and another fixes it;
  - you correct the agent.

  You accept or reject each rule. Agents only see the rules you accept.

## See it working

**Before you commit**, Ctrl+Why flags code that a decision removed on purpose, on the exact line, with the reason:

![A connection pool that was removed on purpose comes back, and Ctrl+Why flags it with the reason from the commit](https://ctrlwhy.web.app/img/check-before-commit.jpg)

**Ask the history** in plain words, and get the decisions with their reasons:

![Asking why the team dropped redis: the decision, quoted, with who decided](https://ctrlwhy.web.app/img/ask-the-history.jpg)

**Replay recorded requests** and the line that changed an answer is marked, with the reason it was the other way:

![POST /orders answers 54.55 instead of 54.56: the Problems panel names the commit, and the line in money.js is marked](https://ctrlwhy.web.app/img/replay-in-vscode.png)

## Find what changed an answer (Node apps)

1. In a terminal, start your app through Ctrl+Why once and use it: `npx ctrlwhy record npm start`. Stop it with Ctrl+C.
   The requests are kept in `.ctrlwhy`, with what your database and other services answered.
2. Later, run **Ctrl+Why: Replay recorded requests**. It starts your app with no database, sends the same requests, and if an
   answer is different it runs older commits in a private copy until it knows which line did it.

Requests are kept as they were, with cookies and form fields, so record against a development database.
[What it works with](https://github.com/DhanushKenkiri/ctrlwhy#what-it-works-with).

## Get started

1. Open a folder that is a git repository. Ctrl+Why reads its history in a few seconds.
2. Recommended: run **Ctrl+Why: Sign in to GitHub** to read pull requests, reviews and linked issues too. Most of
   the reasons live there. Access is read-only, and the token stays in VS Code.
3. Optional: run **Ctrl+Why: Connect your coding agent**.

## Commands

| Command | |
|---|---|
| Ctrl+Why: Why is this line here? | `Ctrl+Alt+W`, also in the editor's right-click menu |
| Ctrl+Why: Ask the history | Search decisions and reasons |
| Ctrl+Why: Check my changes against decisions and rules | Results in the Problems panel |
| Ctrl+Why: Replay recorded requests, and find what changed an answer | Results in the Problems panel |
| Ctrl+Why: Review learned rules | Accept, edit or reject |
| Ctrl+Why: Connect your coding agent | Cursor, Codex, Windsurf, or any agent through AGENTS.md |
| Ctrl+Why: Sign in to GitHub | Read pull requests and reviews |
| Ctrl+Why: Open in the browser | The full app |

## Settings

- `ctrlwhy.currentLine`: show the decision behind the current line (default on).
- `ctrlwhy.github`: read pull requests from GitHub (`auto`), or never (`off`).

## On the command line and in CI

The same tool is a command for your terminal and your pull requests (needs Node.js 18 or newer):

```bash
npm install -g ctrlwhy
ctrlwhy why src/db.ts:42
ctrlwhy check            # before you commit
ctrlwhy ci               # check every pull request in GitHub Actions
ctrlwhy guard install    # a pre-commit check
```

## Privacy

- Everything is stored on your machine, under `~/.ctrlwhy`.
- GitHub is read only, through your VS Code sign-in. GitLab is read only, with the `GITLAB_TOKEN` you set. No token is
  ever written to disk.
- No telemetry.
- If text in a commit or pull request tries to give an agent instructions, it is never passed on.
