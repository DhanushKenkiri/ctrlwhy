<p align="center"><img src="https://ctrlwhy.web.app/img/mark.png" width="84" alt=""></p>
<h1 align="center">Ctrl+Why</h1>
<p align="center"><b>git blame for API responses.</b></p>
<p align="center">
  <a href="https://www.npmjs.com/package/ctrlwhy"><img src="https://img.shields.io/npm/v/ctrlwhy" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/DhanushKenkiri/ctrlwhy" alt="MIT license"></a>
</p>

![ctrlwhy blame "POST /orders": the JSON answer with the commit, author and age next to every field. The total was 54.56 until a commit by Sam, 16 days ago](docs/img/blame.png)

Record the real requests to your Node app once. From then on you can ask which commit any field of an answer comes from. And
when a change gives a different answer, `ctrlwhy test` fails and names the commit, the line and the reason.

<p align="center">English · <a href="docs/README.zh-CN.md">简体中文</a></p>

No database to start, no Docker, no account, no changes to your code. It runs on your machine, on Windows, Mac and Linux.

## Try it on a small shop

```bash
npx ctrlwhy demo
```

That makes a shop in a temporary folder, with 15 commits and 5 requests that were recorded while it was talking to
Postgres. One commit changed an answer. You don't need Postgres to find it.

The same shop is on GitHub if you'd rather clone it: [ctrlwhy-example](https://github.com/DhanushKenkiri/ctrlwhy-example).

## On your app

```bash
npx ctrlwhy record npm start     # use your app: click around, curl it, run your e2e tests. Then Ctrl+C
npx ctrlwhy test                 # later, with the database switched off
```

`record` keeps every request, and what Postgres, Redis and other APIs told your app while it answered, as one readable JSON
file per request in `.ctrlwhy`. Commit that folder.

![ctrlwhy test: POST /orders answers 54.55 instead of 54.56. It names the commit, the line in money.js, and why it was written the other way](docs/img/demo.gif)

`test` starts your app, sends the same requests, and answers its queries from those files. If nothing changed, that takes
a second or two. If something did, it goes looking:

- **which commit**, by running your app at older commits in a private copy, halving the distance each time
- **which line, down to the word**, by putting pieces of that commit back until the old answer returns
- **why it was that way**, quoted from the commit or pull request that wrote the old line, if anybody wrote it down

It is `git bisect` that already has the test, the database and the good commit.

Was the change meant? `ctrlwhy accept --why "Prices include tax now"` keeps the new answer, and the reason is shown the
next time somebody changes it.

You can also just ask, like `git blame`:

```bash
npx ctrlwhy blame "POST /orders"         # the answer, with the commit next to every field
npx ctrlwhy why "POST /orders" total     # which line made it that total, and why it was another one
```

In VS Code, **Ctrl+Why: Replay recorded requests** marks the line in your editor:

![VS Code: the line in money.js is underlined, and the Problems panel says which answer it changed, since which commit, and why it was the other way](docs/img/replay-in-vscode.png)

## On real projects

`git blame` can say who last touched a line. It can't say why an answer has the field it has, because that takes running it.
[node-express-boilerplate](https://github.com/hagopj13/node-express-boilerplate) answers a sign-up with this, and one field has another
history than the rest:

```text
$ npx ctrlwhy blame "POST /v1/auth/register"

<e72ce4e  Mahdi Rashidi    6 years ago       "role": "user",
 412f3fe  Hagop Jamkojian  6 years ago       "isEmailVerified": false,
<e72ce4e  Mahdi Rashidi    6 years ago       "name": "Ann",

$ npx ctrlwhy why "POST /v1/auth/register" user.isEmailVerified

POST /v1/auth/register changed in 412f3fe Correct typo

  src/models/user.model.js:43
  - isEmailVarified: {
  + isEmailVerified: {

31 commits searched in 14 runs, 10.1 s.
```

(Shortened. `<` means that it was like that before this commit too, but older ones don't start with the packages installed now.)

[Kutt](https://github.com/thedevs-network/kutt) is a URL shortener on Express, Postgres and Redis. In v3.2.9, creating a link
[stopped working](https://github.com/thedevs-network/kutt/issues/1090), and v3.2.10 fixed it the same day. We recorded 15 requests on
v3.2.7, switched off both databases, and ran `ctrlwhy test` on v3.2.9:

```text
✗ POST /api/v2/links
    201  →  500   {"error":"An error occurred."}
    TypeError: Cannot read properties of undefined (reading 'banned')
      at bannedDomain  server/handlers/validators.handler.js:529

15 requests: 12 the same, 3 changed   2.4 s, no database

POST /api/v2/links and 2 more changed in ee50220 better check if domain or link should be grabbed from cache

  server/handlers/validators.handler.js:524
  - async function bannedDomain(domain) {
  -   const isBanned = await query.domain.find({
  …
  server/handlers/validators.handler.js:529
  - if (isBanned) {
  + if (domain.banned) {

  ✓ With only these changes undone, it is 201 again. Checked by running it.

9 commits searched in 10 runs, 15.4 s. Your folder was not touched.
```

(Shortened to fit.) On v3.2.10 the same 15 requests pass.

[NodeBB](https://github.com/NodeBB/NodeBB) is a forum that keeps everything in Postgres, sessions and page counts too. We signed in,
wrote topics, replied, tagged, pinned and searched: 16 requests, about 1,400 database calls. With Postgres switched off, all 16
give the same answers in under 4 seconds. The one thing it leaves out is how long the search took, and it says so.

## What makes this work

**It knows what your app made up.** Ids, tokens and times are different on every run. The usual way out is a list of fields to
ignore, and an ignored field hides real bugs. Ctrl+Why lets a value differ only if your app made it up itself, and only
consistently: the id you insert must be the id you return. An id that came from the database must still be the same one.

**It notices what your app asks, not only what it answers.** If `POST /orders` still says "ok" but no longer saves the order,
or looks up the wrong customer, the test fails.

**It turns the clock back**, so a login token recorded in March still works in June.

**It proves it.** The commit and the line are not guessed from the diff. It ran your app without that line, and the old
answer came back. Then it did both again, to be sure that it wasn't chance.

## What it works with

Tested by recording real apps, switching off their databases, and replaying:

| | |
|---|---|
| **Databases** | PostgreSQL, MySQL, MariaDB, MongoDB (also `mongodb+srv`), Redis, SQLite. With TLS or without |
| **Drivers** | pg, postgres.js, mysql2, mariadb, mongodb, mongoose, ioredis, redis, better-sqlite3, sqlite3, node:sqlite, and from 0.7.1 @libsql/client with a file |
| **ORMs** | Prisma 4, 6 and 7, TypeORM, Sequelize, Drizzle, Knex |
| **Frameworks** | Express, Fastify, NestJS, Next.js (`next start`, and from 0.7.1 `next dev`), Hono, Koa |
| **Monorepos** | npm, pnpm and yarn workspaces, and Turborepo (from 0.7.1) |
| **Other services** | HTTP APIs through fetch, undici, axios, got or node:http, and DNS. From 0.7.1 also over HTTP/2, and gRPC with `@grpc/grpc-js` |
| **Your own app** | HTTP/1.1, and from 0.7.1 HTTP/2 and gRPC services |
| **Node** | 18 and later. JavaScript or TypeScript, ESM or CommonJS. On Node 26, `fetch` needs 0.7.1: it uses HTTP/2 there |

Not yet: WebSockets, Kafka, and gRPC calls to another service that talk in both directions. If your app uses one of them, `record`
says so instead of failing later. [Tell us what you need](https://github.com/DhanushKenkiri/ctrlwhy/issues).

## In CI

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
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx ctrlwhy test --format github
```

No database service in the workflow, and usually no secrets: `record` keeps the settings from your `.env`, and from 0.7.1
those from your shell, with a stand-in for every password and key, and checks that the requests replay with them. If one needs the real value, it tells you which. The line that
changed an answer is marked on the pull request, with the reason it was that way.

For Jenkins, GitLab or Buildkite, save the JUnit report with `npx ctrlwhy test --format junit > results.xml` (from 0.7.1).
Each selected request gets its own test case. A failure includes the difference and, when found, the commit and line
that caused it. The exit code stays the same as for `ctrlwhy test`.

## How it compares

| | Ctrl+Why | [Keploy](https://github.com/keploy/keploy) | [nock](https://github.com/nock/nock), [Polly.js](https://github.com/Netflix/pollyjs) | Snapshot tests |
|---|---|---|---|---|
| Records requests and database answers | yes | yes | HTTP only | no |
| When an answer changes, on your machine | commit, line and reason | a diff | a failed test | a diff |
| How it listens | inside Node | at the network layer, with eBPF | inside your tests | you write the tests |
| Languages | **Node only** | **any** | JavaScript | most |

If your app isn't Node, use Keploy. It does much more than this and does it for every language. We only do one thing: tell you
what changed an answer.

## Good to know

- **What is in the files.** Requests to your app are kept as they were, with cookies and form fields, and so are the rows your
  database returned. Record against a development database. Passwords and keys from `.env` or your shell and the headers sent to other
  services are never written down, and keys in their URLs and bodies are replaced.
- **Old commits run with today's `node_modules`.** If the app doesn't start at a commit, that commit is skipped, and if the
  answer could be in several skipped ones, all of them are named.
- **It can't always blame a commit.** When the old code gives the new answer too, it says so, and shows what else moved:
  packages, the Node version, files that git doesn't track.
- **In a monorepo,** start the app the way you always do, such as `ctrlwhy record npm start -w api` or
  `pnpm --filter api start`. The recording goes into the folder of that app. Shared packages that are used as built files are
  built again for every commit, so a change in one of them is found too. From 0.7.1.
- **Comments count.** When no commit says why a line was the way it was, the comment above it often does. It is quoted as it
  was before the change. From 0.7.1.
- **Your folder is left alone.** Older commits run in a private copy that is deleted afterwards.
- **No telemetry.** The only thing it reads from the internet is your own pull requests, for the reason, if you have a GitHub
  or GitLab token. `--no-github` turns that off.

[How it works](docs/how-it-works.md) has the details, and all the ways it can be wrong.

## It started with a line of code

Ctrl+Why began as an answer to "why is this line here?", and still is one. For a line of code, in your terminal, in
[VS Code](https://marketplace.visualstudio.com/items?itemName=AvethAI.aveth-code), or for your coding agent:

```bash
ctrlwhy why src/db.ts:4          # the decision behind a line, in the words people wrote
ctrlwhy check                    # does my change undo something the team decided?
ctrlwhy connect cursor           # the same for your coding agent
```

[More about that](docs/history.md), and the [Node API](docs/api.md).

## Contributing

The most useful thing you can send is an app where `ctrlwhy record` or `ctrlwhy test` gets it wrong. [CONTRIBUTING.md](CONTRIBUTING.md)
has the setup.

Thanks to [@llnzfr](https://github.com/llnzfr) for GitLab, Spanish and Chinese, [@Rynia](https://github.com/Rynia) for Maven
and Gradle, [@AnkitPorwal04](https://github.com/AnkitPorwal04) for NuGet and Rust,
[@jayantkjais](https://github.com/jayantkjais) for telling Maven packages apart,
[@rajumuke-dev](https://github.com/rajumuke-dev) for Dart, Swift, Elixir, Gradle catalogs and central NuGet versions,
[@2300031984](https://github.com/2300031984) for Conda, [@goooseby](https://github.com/goooseby) for German
and [@stefanraito](https://github.com/stefanraito) for Pipenv, French and Python requirements.

## License

[MIT](LICENSE)
