# Changelog

## 0.7.0

- **Replay recorded requests.** Record your Node app's real requests with `npx ctrlwhy record npm start`. After a change, run
  **Ctrl+Why: Replay recorded requests**: it needs no database, and marks the line that changed an answer, with the commit and
  the reason it was the other way.
- **Packages that came back.** The check warns when you are about to remove a package that was removed before and had to be
  put back.
- The check also notices when a dependency someone took out of a `pubspec.yaml`, `Package.swift`, `mix.exs`,
  `Pipfile`, `environment.yml`, `libs.versions.toml` or `Directory.Packages.props` comes back.
- Reasons written in French are found too, and more of the reasons written in English.

## 0.5.0 (2026-12-24)

- **GitLab.** Merge requests, their discussions, approvals and closed issues are read like pull requests. Set
  `GITLAB_TOKEN` (and `GITLAB_HOST` for your own server). Public projects work without a token, minus the discussions.
- Reasons written in Spanish are found too.
- The check notices when a dependency someone took out of `pom.xml` or `build.gradle` comes back.

Thanks to [@llnzfr](https://github.com/llnzfr) and [@Rynia](https://github.com/Rynia).

## 0.4.1 (2026-12-24)

- On npm: `npm install -g ctrlwhy`, or `npm install ctrlwhy` to build on it.

## 0.4.0 (2026-12-23)

- **Open source**, under the MIT license: [github.com/DhanushKenkiri/ctrlwhy](https://github.com/DhanushKenkiri/ctrlwhy).
- The check finds every removed dependency that comes back, however the commit that removed it was worded.
- "Asks of later changes" is stricter: sentences that only describe a change no longer show up as instructions.
- A warning about a file your agent has just written lands on the right line, not on line 1.

## 0.3.1 (2026-12-19)

- Agents you connect keep working after the extension updates: they run a copy of Ctrl+Why in `~/.ctrlwhy/bin` that
  each version refreshes. Agents connected by an earlier version are moved over automatically.
- The command line installs with `npm install -g https://ctrlwhy.web.app/ctrlwhy.tgz`.

## 0.3.0 (2026-12-18)

- New name: Ctrl+Why. Your settings, the memory already read and your agent connections carry over.
- **Ctrl+Why: Connect your coding agent** sets up Cursor, Codex, Windsurf, or any agent through AGENTS.md, from
  inside VS Code. Copilot already gets the memory without it.
- After an update, an agent connected from an earlier version is pointed at the new one, so its checks keep working.
- `ctrlwhy connect` without an agent lists the agents instead of picking one.

## 0.2.0 (2026-12-10)

- Your coding agent asks before it undoes a decision: when an edit would bring back code a decision removed, or break
  a team rule, Ctrl+Why stops that edit once and gives the agent the reason, quoted. If you confirm, the edit goes
  through.
- The Problems panel puts each finding on the exact line, even when the code comes back in another formatting style.
- For teams: `ctrlwhy check --base origin/main --format github` checks a pull request, `ctrlwhy ci` adds the GitHub
  workflow, and `ctrlwhy guard install` adds a pre-commit check.
- Learning from piped commands: `npm test 2>&1 | tail` hides a failure; Ctrl+Why now reads the output. A learned rule names
  the command that did the job, never a search the agent ran on the way.
- The hint at the end of a line names who decided and fits the editor instead of running off screen.
- The hover on a line lays out the decision clearly: why, what was rejected, and what it asks of later changes, each
  quoted on its own.
- "Who knows this code" no longer counts formatting commits or bots.
- After you run Ctrl+Why: Check once, the Problems panel stays current: findings clear when you undo a change, save, or
  switch branches.
- The panel no longer shows "null" where a decision has no pull request, and its Rules tab lists every rule.
- Accepting, retiring or editing a rule in the panel changes only that: before, it erased the rule's text, scope and
  reason, and the Rules tab stopped loading.
- A rule proposed at the end of an agent session appears at once: the status bar counts it and the Rules tab
  lists it, with commands and file names shown as code.

## 0.1.0 (2026-12-07)

First release.

- `why`: any line traces through `git blame`, looking past formatting and move commits, to the decision behind it.
  You get the reasons in the authors' exact words, the alternatives rejected, who decided, and the pull request.
- Pull requests, reviews, comments and linked issues are read from GitHub, read-only, with your own token.
  Merged branches are grouped into their pull request even offline.
- `context`: a briefing before editing, covering rules, decisions, constraints, reverts, coupled files and experts.
- `check`: warns when a change brings back removed code or a removed dependency, or breaks a team rule.
- Learning from coding-agent sessions:
  - failed commands and the ones that fixed them;
  - your corrections;
  - accepted rules are tracked for repeats.
- Coding agents: an MCP server, hooks for seven events, and a skill, set up with `ctrlwhy connect`.
  Cursor, Codex, Windsurf and VS Code (Copilot) are also supported.
- `ctrlwhy ui`: a local app, served on 127.0.0.1 behind a one-time token.
- VS Code extension: a panel, the decision behind the current line, checks in the Problems panel, and an MCP server
  for Copilot.
