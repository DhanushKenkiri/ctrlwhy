<p align="center"><img src="https://ctrlwhy.web.app/img/mark.png" width="84" alt=""></p>
<h1 align="center">Ctrl+Why</h1>
<p align="center"><b>Ctrl+Z undoes. Ctrl+Y redoes. Ctrl+Why tells you why.</b></p>
<p align="center">
  <a href="https://www.npmjs.com/package/ctrlwhy"><img src="https://img.shields.io/npm/v/ctrlwhy" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/DhanushKenkiri/ctrlwhy" alt="MIT license"></a>
</p>
<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=AvethAI.aveth-code">VS Code extension</a> ·
  <a href="#command-line">Command line</a> ·
  <a href="#your-coding-agent">Coding agents</a> ·
  <a href="docs/api.md">Node API</a> ·
  <a href="#pull-requests">GitHub Action</a>
</p>
<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

Every codebase has a line that looks wrong and is there for a reason. Someone deletes it, or an AI agent "cleans it
up", and the old bug is back.

Ctrl+Why reads your git history and pull requests, on GitHub or GitLab, and shows the decision behind any line: why it was made, what was
rejected and who decided, in the exact words they wrote. Before you commit, it warns you if the change undoes one.

![Hovering a line in VS Code shows the decision behind it, why it was made and what was rejected](https://ctrlwhy.web.app/img/why-this-line.jpg)

It runs on your machine. No account, no API key, no telemetry, no AI model involved.

## Try it now, nothing to install

On any line on GitHub, change `github.com` to `ctrlwhy.web.app` in the address:

[![A line in the requests library just says r.content. Changing github.com to ctrlwhy.web.app in the address shows why it is there](https://ctrlwhy.web.app/img/try.gif)](https://ctrlwhy.web.app/psf/requests/blob/main/src/requests/auth.py#L300)

Or paste a link at [ctrlwhy.web.app/try](https://ctrlwhy.web.app/try). It runs in your browser and reads GitHub directly. For private repos,
and a warning before you undo something, use it on your machine.

## On your repo

**VS Code:** install [Ctrl+Why](https://marketplace.visualstudio.com/items?itemName=AvethAI.aveth-code), open a git
repo and press `Ctrl+Alt+W` on any line.

### Command line

```bash
npm install -g ctrlwhy     # Node.js 18+

cd your-repo
ctrlwhy why src/db.ts:4                # why is this line here?
ctrlwhy search "why did we drop redis" # ask the history
ctrlwhy check                          # does my change undo a decision?
```

Here it is on a line in Express that looks like it does nothing. `delete opts.maxAge`, really?

```text
$ git clone -b v5.3.0 https://github.com/expressjs/express && cd express
$ ctrlwhy why lib/response.js:719

Line 719: 82fc12a, Jon Church, 2 years ago
Ignore `expires` and `maxAge` in `res.clearCookie()` (change · PR #5792 · 2024-08-02)
Decided by Jon Church (author). https://github.com/expressjs/express/pull/5792
Why:
> "… the goal of this PR is … to prevent users from overwriting these values by accident when clearing cookies" (Jon Church, commit)
Rejected:
> "explicitly delete maxAge instead of setting as undefined" (Jon Church, commit)
```

More like it: [seven lines you'd delete, and the reason you shouldn't](https://ctrlwhy.web.app/lines), from Gin,
requests, Express, Koa, jQuery and Preact.

And if you add back a package they removed:

```text
$ ctrlwhy check
⚠ package.json:36 (`path-is-absolute`): Adds back path-is-absolute, which "replace 'path-is-absolute' dep with
  node:path isAbsolute method" removed. https://github.com/expressjs/express/pull/5830
```

(Shortened to fit. The first run on Express takes about 15 seconds, after that it is instant.)

The other way round too. In Preact, `prop-types` looks unused, so you remove it:

```text
$ ctrlwhy check
⚠ package.json (`prop-types`): Removes prop-types, which was removed before and put back after 1 day. Why it came back:
  "This wasn't caught by our CI because a `devDependency` pulled in `prop-types` too."
  https://github.com/preactjs/preact/pull/1467
```

`npx https://ctrlwhy.web.app/ctrlwhy-0.6.0.tgz packages` lists every npm package your project removed and later put back.
The next version also reads Rust crates in `Cargo.toml` and named Python packages in `requirements.txt`.
It compares Python names across changes to versions, extras and spelling, without following includes or installing packages.
In 320 popular JavaScript projects,
[1 in 11 removed packages came back](https://ctrlwhy.web.app/came-back).

Nothing to install for a public repo: type its name at [ctrlwhy.web.app/came-back](https://ctrlwhy.web.app/came-back).

Most reasons live in pull requests. On GitHub, set `GITHUB_TOKEN` or run `gh auth login`. On GitLab, set `GITLAB_TOKEN`
(and `GITLAB_HOST` for your own server). Then run `ctrlwhy sync --github`.

### Your coding agent

```bash
ctrlwhy connect cursor     # or codex, windsurf, vscode (Copilot), agents (AGENTS.md)
```

The agent asks why before it edits a file, and checks its change before it commits.

Only want the MCP server? Nothing to install first:

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=ctrlwhy&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImN0cmx3aHkiLCJtY3AiXX0=)

```json
{ "mcpServers": { "ctrlwhy": { "command": "npx", "args": ["-y", "ctrlwhy", "mcp"] } } }
```

### Pull requests

```yaml
# .github/workflows/ctrlwhy.yml
on: pull_request
permissions: { contents: read, pull-requests: read }
jobs:
  ctrlwhy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: DhanushKenkiri/ctrlwhy@v0
```

If a pull request brings back something your team removed on purpose, the reason shows up on that line. Add
`with: { strict: true }` to fail the check. For a pre-commit hook, run `ctrlwhy guard install`.

![Code that was removed on purpose comes back, and Ctrl+Why flags the exact line with the reason](https://ctrlwhy.web.app/img/check-before-commit.jpg)

## Use it in your own tool

Install it with `npm install ctrlwhy`. It has types and no runtime dependencies.

```js
import { open, check, tools } from "ctrlwhy";

const repo = await open("/path/to/repo");

const { lines } = await repo.why({ file: "src/db.ts", line: 4 });
lines[0].decision?.why[0]?.text;         // the reason, word for word

const { findings } = await check(repo, { base: "origin/main" });   // for a review bot
const memory = tools(repo);                                        // for your own agent
```

`tools(repo)` gives you a name, a description, a JSON Schema and a `run()` for each question an agent can ask, so it
drops into any function-calling loop. See the [API](docs/api.md) and the [examples](examples).

## How it works

1. `git blame` finds the commit behind a line, looking past formatting and move commits.
2. The commit message, its pull request, reviews and linked issues are read for sentences that give a reason, reject
   an option, or ask something of later changes. This is plain parsing, not a language model.
3. Those sentences are kept word for word with a link to where they were written. If nobody wrote a reason down, it
   says so. It never makes one up.
4. `check` compares your diff with what earlier decisions removed.

That also means it is only as good as your history. On a repo where every commit says "fix", there is not much to
find.

Everything is stored in `~/.ctrlwhy`. GitHub and GitLab are read only, with your own token, which is never written to disk.

## All commands

| Command | What it does |
|---|---|
| `why <file>[:line]` / `why <commit>` | The decision behind code |
| `context <files...>` | What to know before editing: rules, decisions, reverts, files that change together, who knows them |
| `search "<question>"` | Search decisions, rules and history |
| `history <path>` | Decisions that touched a file or folder |
| `check [--staged] [--base <ref>]` | Check changes against decisions and rules |
| `rules` / `rules review` / `rules add "…"` | Team rules, learned from agent sessions or added by you |
| `share` | Commit accepted rules and key decisions as `.ctrlwhy/memory.md` |
| `connect <agent>` | Connect a coding agent (no agent: list them) |
| `ci`, `guard install` | Check every pull request, or every commit |
| `ui` | The app in your browser (localhost only) |
| `sync`, `status`, `doctor`, `reset` | Housekeeping |

Every command takes `--json`.

## Contributing

Issues and pull requests are welcome. The most useful thing you can send is a line in a public repo where Ctrl+Why
missed the reason or picked the wrong one. [CONTRIBUTING.md](CONTRIBUTING.md) has the setup.

Thanks to [@llnzfr](https://github.com/llnzfr) for GitLab and Spanish, [@Rynia](https://github.com/Rynia) for Maven
and Gradle, [@AnkitPorwal04](https://github.com/AnkitPorwal04) for NuGet and Rust,
[@jayantkjais](https://github.com/jayantkjais) for telling Maven packages apart,
[@rajumuke-dev](https://github.com/rajumuke-dev) for Dart, Swift, Elixir, Gradle catalogs and central NuGet versions,
[@2300031984](https://github.com/2300031984) for Conda and [@stefanraito](https://github.com/stefanraito) for Pipenv and French.

If it stopped you from deleting the wrong line, a star helps the next person find it.

## License

[MIT](LICENSE)
