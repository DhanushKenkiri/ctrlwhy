# Node API

```bash
npm install ctrlwhy
```

Node.js 18 or newer, and `git` on the PATH. Works with `import` and `require`. Types are included. There are no
runtime dependencies.

What is on this page stays stable within a major version (before 1.0, within a minor version). Other exports are used
by the CLI and the extension and can change.

## `open(dir?, options?)`

Opens the git repository that holds `dir` (default: the current folder) and reads what is new in its history. The
first time takes a few seconds; later calls read only new commits.

```js
import { open } from "ctrlwhy";
const repo = await open("/path/to/repo");
```

| Option | Default | |
|---|---|---|
| `github` | `"auto"` | Read pull requests when the remote is on GitHub, or merge requests when it is on GitLab. `"off"` stays off the network. |
| `limit` | `5000` | How many commits back to read |
| `all` | `false` | Read every branch, not only the current one |
| `onProgress` | | Called with a line of text while reading |

A token is taken from `GITHUB_TOKEN`, `GH_TOKEN` or the `gh` command. On GitLab (gitlab.com or a self-hosted host with
`gitlab` in its name) merge requests, their discussions, approvals and closed issues are read with
`CTRLWHY_GITLAB_TOKEN`, `GITLAB_TOKEN` or `GL_TOKEN`. That token only goes to gitlab.com, unless `GITLAB_HOST` names
your own server. Without a token, only a few public pull requests are read each
time. It throws if `dir` is not in a git repository. What it reads is stored in `~/.ctrlwhy`, or in
`CTRLWHY_HOME` if you set it.

## `repo.why({ file, line, endLine })` or `repo.why({ commit })`

The decision behind a line, a range, a whole file or a commit.

```js
const answer = await repo.why({ file: "src/db.ts", line: 4 });
for (const { sha, author, decision } of answer.lines) {
  decision?.title;                 // "Use a single database connection per worker instead of a pool"
  decision?.why[0]?.text;          // the reason, word for word
  decision?.rejected;              // what was turned down, and why
  decision?.constraints;           // what it asks of later changes
  decision?.decidedBy.name;
  decision?.url;                   // the pull request, merge request or commit, when it is on a forge
}
```

`decision` is missing when nobody wrote a reason down. `answer.uncommitted` is true when the line is not committed yet.

## `repo.context({ files, task?, limit? })`

What to know before changing some files: `decisions`, accepted team `rules`, `reverts`, `coupled` (files that usually
change with them) and `experts`. Not async.

## `repo.search(query, limit?)`

Decisions, rules and commits that answer a question, best first. Not async.

```js
for (const hit of repo.search("why did we drop redis", 5)) console.log(hit.type, hit.decision?.title);
```

## `repo.history(path, limit?)`

The decisions that touched a file or folder, newest first. Not async.

## `check(repo, options?)`

Does a change undo a decision?

```js
import { check } from "ctrlwhy";
const { findings } = await check(repo, { base: "origin/main" });
```

| Option | Checks |
|---|---|
| none | uncommitted changes |
| `{ staged: true }` | staged changes |
| `{ base: "origin/main" }` | the branch against its base |
| `{ diff }` | a unified diff you pass in |

Each finding has `level`, `file`, `lineNo`, `line`, `message`, and the `decision` or `rule` behind it. The level is
`"block"` for a broken team rule, `"warn"` when removed code or a removed dependency comes back or a package is removed that had to come back before, and `"info"` for
a note: something an earlier decision asked of changes to this file, or a dependency that was removed without a reason.

## `explainedComebacks(repo, { file? })`

The npm packages, Cargo crates and Python packages that were removed from a package.json, Cargo.toml or requirements.txt and later put back, newest first. Each has `file`, `name`, `here`
(is it there now) and `steps`: `what` (`"removed"` or `"back"`), `sha`, `at`, `author`, `subject` and the `decision`
behind it, if one was found. A Cargo.toml that writes its whole dependency list as one inline table is skipped, and a requirements.txt is read without following `-r` lines.

```js
import { explainedComebacks } from "ctrlwhy";
for (const c of await explainedComebacks(repo)) console.log(c.name, c.steps.map((s) => s.what + " " + s.at));
```

## `tools(repo, { write? })`

The questions an agent can ask, ready for a function-calling loop. Read-only by default. `{ write: true }` adds
`remember` and `record_decision`.

```js
import { open, tools } from "ctrlwhy";
const memory = tools(await open());

// Send these with your request:
memory.map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } }));

// When the model calls one:
const text = await memory.find((t) => t.name === call.name).run(call.arguments);
```

`parameters` is a JSON Schema. `run()` returns Markdown and never throws on bad arguments. It says what was wrong, so
the model can try again.

If your agent already speaks MCP, use `ctrlwhy mcp` instead.

## As text

`renderWhy(answer)`, `renderContext(answer)`, `renderSearch(query, hits)`, `renderDecision(decision)` and
`renderCheck(report)` return the same text the command line prints. `renderGitHub(report)` returns GitHub Actions
annotations.
