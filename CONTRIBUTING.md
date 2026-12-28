# Contributing

Thanks for helping. Small pull requests are easiest to review.

## The most useful report

An app where `ctrlwhy record` or `ctrlwhy test` gets it wrong: a request that is different every time, a driver it doesn't
understand, a commit it blames wrongly. A public repo, or the smallest app that shows it, usually turns into a test and a fix.
Look through the recording before you attach it: it holds what your database returned.

Or a line in a public repo where Ctrl+Why missed the reason, or showed the wrong one. Open an issue with the repo, the
file and line, and the sentence it should have found. That usually turns into a test and a fix.

## Setup

```bash
git clone https://github.com/DhanushKenkiri/ctrlwhy
cd ctrlwhy
npm install
npm run build
npm test                      # builds small git repos in a temp folder; your own ~/.ctrlwhy is not touched
node dist/cli.js demo
```

To try the extension, run `npm run build` and then `code --extensionDevelopmentPath="$PWD/vscode" <some repo>`.
`npm run test:vscode` runs the tests inside a separate VS Code.

`node demo/make-demo-repo.mjs /tmp/shop-api` makes a repo with a good history to play with.

## Where things are

| | |
|---|---|
| `src/replay/hook.ts` | Runs inside the app: listens while recording, answers while replaying |
| `src/replay/wire/` | One file per protocol: Postgres, MySQL, MongoDB, Redis, HTTP. A new database starts here. |
| `src/replay/same.ts` | Are these two answers the same? Ids, tokens and times |
| `src/replay/culprit.ts` | Which commit, which line, which word |
| `src/core/reader.ts` | Finds the sentences that give a reason. Most accuracy fixes go here. |
| `src/core/git.ts`, `github.ts`, `gitlab.ts` | Read the history |
| `src/core/memory.ts` | Answers why, context, search and history |
| `src/core/guard.ts` | `check` |
| `src/core/tools.ts`, `src/mcp/server.ts` | What agents can ask |
| `src/cli.ts`, `src/ui`, `src/vscode` | Command line, browser app, extension |
| `src/lib.ts` | The Node API |

## Four rules

1. **Quotes are exact.** Never rewrite, shorten or generate a reason. If none was written, say so.
2. **Nothing is blamed without proof.** A commit or a line is only named as checked when putting it back brought the old answer back.
3. **No runtime dependencies**, and nothing leaves the machine except reads from GitHub and GitLab.
4. **A fix comes with a test** that fails without it.
