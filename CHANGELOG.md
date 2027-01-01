# Changelog

## Next

- **HTTP/2, and `fetch` on Node 26.** Since Node 26, `fetch` speaks HTTP/2 with every service that can. 0.7.0 doesn't hear that, so
  a request that fetches something over https can't be replayed there. Now it is recorded, whether it goes through `fetch`, undici,
  axios, got, the HTTP/2 handler of the AWS SDK or `node:http2`. A recording made on Node 24 also works on Node 26, and the other way round.
- **gRPC.** Calls with `@grpc/grpc-js` are recorded and replayed: with one answer or a stream of them, with errors, metadata and
  deadlines, and subscriptions that stay open. The messages are readable in the file, with the numbers of their fields. Your app
  can also be the gRPC or HTTP/2 service itself. Not yet: calls to another service that talk in both directions.
- **libSQL.** Apps with `@libsql/client` or `libsql` and a database file, also through Drizzle, are recorded and replayed. Before,
  nothing was recorded and nothing was said, and the test opened the real file while it said "no database". If your app uses it,
  record once more. A Turso database over the network was not tried yet.
- `record` says so when your app uses a database it can't hear, such as DuckDB, LevelDB or LMDB. It was silent about them. It also
  says so when nothing could be recorded at all.
- **A busy computer no longer fails a test.** Apps that turn requests away under load, with `@fastify/under-pressure`, `toobusy-js`
  or `overload-protection`, answered 503 in a replay on a slow machine. With `toobusy-js` a pause between two recorded requests was
  enough for that.
- `ctrlwhy record … | head` no longer ends in an error, without a recording.
- An app that takes too long to open a port is reported as that. It said "stopped by itself", because Ctrl+Why had stopped it. A
  computer that went to sleep during a test doesn't use up the time, and an app that was killed from outside is reported with the
  signal.
- An app that only listens on `::1` can be tested. `listen(3000, "localhost")` does that on some computers.
- `statusText` of a recorded service is what it was. It was "OK" in every replay, also for a 404.
- **Monorepos.** `ctrlwhy record npm start -w api` works, and so do `pnpm --filter`, `yarn workspace`, `turbo run … --filter` and
  a script at the top that passes it on. The recording goes into the app's own folder. If the app uses other packages of the
  repository as built files, those are built again for every commit. Before, a change in such a package went unnoticed: the
  old commit was tried with today's build of it.
- **`next dev`** can be recorded and tested, also while your own `next dev` is running: the test then gets a copy of your folder.
- **The comment above the line** is quoted when it says why the line was that way. It used to say "Nobody wrote down a reason"
  with the reason right there.
- **Fixed: changes that passed as random.** A word next to something random (`summer-Offer24` → `winter-Offer25`, `card__x7Kd9Q__big`
  → `card__x7Kd9Q__small`), a version (`jquery-3.6.0.min.js` → `jquery-3.7.1.min.js`) and a date in a path could count as made up,
  and the test passed. They count as changes now. If a test fails after the update because of this, look at it: it may have been
  different for a while.
- Scripts and style sheets that a build tool named after their contents are recognised under their new name, so a changed script
  no longer changes every page.
- An answer that contains the folder the app runs in no longer keeps the commit from being found.
- Builds run without starting npm for every step, which saves up to a few seconds per commit. And pnpm no longer installs
  anything while an old commit is tried.
- "Port 3000 is already taken" is said as such. It used to be "The app stopped before it was ready".
- **Python.** `ctrlwhy packages` also lists the packages a project took out of a `requirements.txt` and later put back.
  Thanks to [@stefanraito](https://github.com/stefanraito) (#39).
- **Chinese.** Reasons, rejected options and instructions written in Chinese are found: "因为", "而不是", "不要" and more.
  Thanks to [@llnzfr](https://github.com/llnzfr) (#40).
- **German.** The same for German: "weil", "statt", "bitte nicht … ändern" and more.
  Thanks to [@goooseby](https://github.com/goooseby) (#41).
- **JUnit XML.** `ctrlwhy test --format junit > results.xml` writes one test case per recorded request, for Jenkins, GitLab,
  Buildkite and anything else that reads it. Thanks to [@4onv](https://github.com/4onv) (#47).
- **SQLite, fixed.** `columns()` of better-sqlite3 and `node:sqlite` came back empty in a replay, which also broke Prisma 7
  with SQLite. It is recorded now: if your app uses it, record once more. A request that calls `db.serialize()` says that it
  can't be replayed, instead of passing with an empty copy. And an error of better-sqlite3 without a code, such as "Too few
  parameter values were provided", keeps its own message. Found by [@sergio12S](https://github.com/sergio12S) (#46).
- **Nothing is left out in silence.** When every replay gives the same answer, but not the recorded one, `record` names the
  field and both values. It used to count as "different on every run". A request with nothing left to compare says that it
  can't be replayed, instead of passing.
- **Settings from your shell.** What you give your app as `DATABASE_URL=… npm start`, through Docker or a secrets tool is kept
  the way `.env` is, if your code mentions it: with a stand-in for every password and key. So those apps replay in CI too.
- A setting that names a file of your project (`DB_CA=./certs/ca.pem`) is kept as it is. If git doesn't have that file, `record`
  says so. It used to ask for the name as a secret.
- When the build fails, `test --json` and `--format junit` say so in the report. There was no report then.
- A request that fails once while the app starts ("503, under pressure") is tried again before `record` gives up on it, and
  an app with several servers can be tested on other ports than the ones it was recorded on.

## 0.7.0 (2026-12-29)

**Record your app's real requests, and find the commit that changed an answer.**

- `ctrlwhy record npm start` keeps every request to your Node app, with what its databases and other services answered, as one
  readable JSON file per request.
- `ctrlwhy test` sends them again with no database. When an answer changes, it finds the commit, the line and the reason it was
  the other way, by running your app at older commits in a private copy.
- `ctrlwhy accept --why "…"` keeps new answers that were meant, with the reason.
- `ctrlwhy blame "POST /orders"` prints the answer with the commit, author and age next to every field.
- `ctrlwhy why "POST /orders" total` says which line made it that, and why it was something else before.
- It works in CI without a database, and without your `.env`: secrets are replaced by stand-ins, and `record` checks that this is enough.
- `ctrlwhy demo` shows it on a small shop, with nothing to set up.
- In VS Code, **Ctrl+Why: Replay recorded requests** marks the line that changed an answer.
- PostgreSQL, MySQL, MariaDB, MongoDB, Redis, SQLite, Prisma, TypeORM, Sequelize, Drizzle, Knex and HTTP services. Node 18 and later, on Windows, Mac and Linux.

Everything Ctrl+Why did before works as it did. It is now described in [docs/history.md](docs/history.md).

Also new:

- **Rust.** `ctrlwhy packages` also lists the crates a project took out of a `Cargo.toml` and later put back, with the
  reason: build, dev, workspace and target dependencies too. Thanks to [@AnkitPorwal04](https://github.com/AnkitPorwal04) (#38).
- **French.** Reasons, rejected options and instructions written in French are found: "parce que", "pour éviter",
  "au lieu de", "ne pas". Thanks to [@stefanraito](https://github.com/stefanraito) (#37).
- **Dart, Swift, Elixir, Gradle version catalogs and NuGet central versions.** `check` notices when a package someone took
  out of `pubspec.yaml`, `Package.swift`, `mix.exs`, `libs.versions.toml` or `Directory.Packages.props` comes back.
  Thanks to [@rajumuke-dev](https://github.com/rajumuke-dev) (#24, #25, #26, #27, #28).
- **Conda.** The same for `environment.yml`: channels, pip options and local folders are left out.
  Thanks to [@2300031984](https://github.com/2300031984) (#35).
- **Pipenv.** The same for a `Pipfile`: sources, scripts and Python settings are left out.
  Thanks to [@stefanraito](https://github.com/stefanraito) (#36).
- **A coding agent that puts a package back is stopped in these files too.** An agent's edit shows only the lines it adds.
  In a `Pipfile`, an `environment.yml` or a `pom.xml` such a line says nothing without the section around it, so the agent
  went ahead. The file is now read as the edit will leave it.
- **Fewer false warnings.** GitHub lists the titles of the commits it squashed in the message of a merged pull request.
  "Don't load default CAs yet" was shown as something later changes must respect. In 18 popular projects, 96 of 307 such
  instructions were wrong; they are gone. Words that a sentence only quotes, like the name of a test, no longer count either.
- **Fewer wrong "Rejected" entries.** The same titles ("copy instead of rename") were listed as options someone turned down.
  In 8 popular projects that was 100 of 319 entries. Five of them give a reason and are now shown as one; the rest are gone.
- **More reasons found.** "Without this change, importing click dies with a KeyError", "Not resetting the hook could lose
  updates" and "Previously, the error was ignored" say why a change was made, and they were passed over. In 24 popular
  projects that adds 147 reasons, and 82 commits that seemed to have none now have one.
- A sentence is no longer cut in two at "e.g." or "i.e.".
- **[ctrlwhy.web.app/try](https://ctrlwhy.web.app/try)** also reads the commit next to it: when a line's own commit gives no
  reason, but another commit of the same pull request changed the same file and does, that reason is shown.
- "Thanks to @ann for the report" is no longer shown as the reason for a line. "Faster thanks to the shared pool" still is.
- When you run Ctrl+Why from a clone in a folder of another name, connecting Claude Code twice no longer adds its hooks
  twice, and `disconnect` removes them.

## 0.6.0 (2026-12-25)

- **Packages that came back.** `ctrlwhy packages` lists the npm packages your project removed and later had to put back,
  with the reason. `check` now warns when you are about to remove one of them again. It comes from
  [the history of 320 popular JavaScript projects](https://ctrlwhy.web.app/came-back).
- **[ctrlwhy.web.app/try](https://ctrlwhy.web.app/try)**: paste a link to any line on GitHub and see why it is there, with nothing to install.
- What the author wrote in the commit now comes before the discussion in the pull request, and a commit title that gives a
  reason counts.
- "... which is undesirable" and the like are read as reasons.
- The first run is much faster with a GitHub token: 20 seconds on Express instead of 81. Pull requests are read six at a time.
- A repository opened through a link (every `/tmp` path on a Mac, a linked project folder) gets its briefings and warnings
  again in a coding agent. Before, nothing was said.
- **Maven.** Two packages with the same name from different groups are no longer mixed up.
  Thanks to [@jayantkjais](https://github.com/jayantkjais) (#23).
- **NuGet.** `check` notices when a package someone took out of a `.csproj` comes back.
  Thanks to [@AnkitPorwal04](https://github.com/AnkitPorwal04) (#17).

## 0.5.0 (2026-12-24)

- **GitLab.** Merge requests, their discussions, approvals and closed issues are read like pull requests, on gitlab.com
  and on your own server. Thanks to [@llnzfr](https://github.com/llnzfr) (#8).
- **Reasons written in Spanish** are found too. Thanks to [@llnzfr](https://github.com/llnzfr) (#7).
- **Maven and Gradle.** `check` notices when a dependency someone took out of `pom.xml` or `build.gradle` comes back.
  Thanks to [@Rynia](https://github.com/Rynia) (#5), with ideas from [@llnzfr](https://github.com/llnzfr) (#6).
- A sentence that opens with "Since ..." now counts as a reason, unless it is a date or a version ("Since v2.0, ...").

## 0.4.1 (2026-12-24)

- On npm: `npm install -g ctrlwhy`, or `npm install ctrlwhy` to build on it.

## 0.4.0 (2026-12-23)

- **Open source**, under the MIT license.
- **A Node API you can build on.** `open()`, `check()` and `tools()`, with types. `tools()` hands the same questions the
  MCP server answers to any function-calling agent. See [docs/api.md](docs/api.md).
- **A GitHub Action:** `uses: DhanushKenkiri/ctrlwhy@v0`.
- **`check` finds every removed dependency that comes back.** It now asks git when the package left the file, instead of
  relying on how the commit was worded.
- **"Asks of later changes" is stricter.** Sentences that only describe a change ("removed unnecessary require") no longer
  show up as instructions.
- `CTRLWHY_GITHUB=off` now also applies to the command line. Before, it still read a few public pull requests.
- In VS Code, a warning about a file an agent has just written lands on the right line, not on line 1.

## 0.3.1 (2026-12-19)

- **Install without the npm registry:** `npm install -g https://ctrlwhy.web.app/ctrlwhy.tgz`. The GitHub workflow from `ctrlwhy ci`, the
  AGENTS.md instructions and the skill use the same line.
- **Agents keep working after an update.** An agent connected from VS Code runs a copy of Ctrl+Why in
  `~/.ctrlwhy/bin`, which each version of the extension refreshes. Before, it ran the copy inside the extension's
  folder, which the next update removed. Agents connected by an earlier version are moved over automatically.
- A project's `.mcp.json` written without the `claude` command runs this copy of Ctrl+Why instead of `npx`.

## 0.3.0 (2026-12-18)

- **New name: Ctrl+Why.** The package is `ctrlwhy` and the command is `ctrlwhy`. The memory an earlier version read
  (in `~/.aveth`) is kept and used, `AVETH_*` settings still work, and `ctrlwhy connect` replaces what the earlier
  version set up for an agent instead of adding a second copy.
- `ctrlwhy connect` without an agent lists the agents instead of picking one.
- `ctrlwhy ci` writes a workflow that installs the tool from npm.

## 0.2.0 (2026-12-10)

For teams.

- **Your coding agent asks before it undoes a decision.** When an edit would bring back code or a dependency that a
  decision removed, or break an accepted team rule, the edit is stopped once and the agent is given the reason,
  quoted. The agent then explains it and asks you. If you confirm, the same edit goes through.
- **A check on every pull request.**
  - `ctrlwhy check --base origin/main` checks a whole branch against the repository's decisions and rules.
  - `--format github` puts each finding on the changed line as a GitHub annotation, with a job summary.
  - `ctrlwhy ci` adds the GitHub workflow in one step.
- **A pre-commit check.** `ctrlwhy guard install` stops a commit that brings back code or a dependency that a
  decision removed. `git commit --no-verify` still gets through.
- **The guard sees through formatting.** Removed code that comes back with different spacing, quotes or semicolons
  is still caught.
- **Findings show your code as you wrote it**, and the VS Code Problems panel puts each one on the exact line.
- **No Node warning** from `ctrlwhy connect` on Node 24.
- **The VS Code panel and hints read cleanly.** The end-of-line hint names who decided and fits the editor; the panel
  no longer prints "null" for a decision without a pull request.
- **Problems stay current in VS Code.** After the first check, findings update when files change: undo a change and
  its warning goes away.
- **Accepting a rule keeps it whole.** Accept, Retire and Edit in the VS Code panel and in `ctrlwhy ui` change only
  what you changed. Before, they erased the rule's text, scope and reason, so agents were given an empty rule and the
  Rules tab stopped loading.
- Agents' briefs and `ctrlwhy export` no longer show internal rule ids.
- **A rule your agent proposes shows up at once in VS Code**, as a count in the status bar and in the Rules tab,
  without reloading the window. Commands and file names in a rule are shown as code.
- `ctrlwhy --version` and `ctrlwhy -v` print the version.
- **Experts are people.** "Who knows this code" no longer counts formatting commits or bots.
- **Learning from how agents really run commands.** `npm test 2>&1 | tail -n 40` reports success even when
  `npm test` failed, so the output is now read. Commands are compared without their pipes and redirects, and a
  command that only looked around (listing scripts, searching for test files) is never taken for the one that worked.
- **Fewer prompts.** `ctrlwhy connect` allows the read-only tools, so the agent does not ask for each one.
  `remember` and `record_decision` still ask.
- **Debugging.** `CTRLWHY_HOOK_DEBUG=1` logs what the agent sends to the hooks.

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
- An MCP server, hooks and a skill, set up with `ctrlwhy connect`. Cursor, Codex, Windsurf and VS Code (Copilot)
  are supported.
- `ctrlwhy ui`: a local app, served on 127.0.0.1 behind a one-time token.
- VS Code extension: a panel, the decision behind the current line, checks in the Problems panel, and an MCP server
  for Copilot.
