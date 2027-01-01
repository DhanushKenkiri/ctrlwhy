# How it works

And where it can be wrong.

## Recording

`ctrlwhy record npm start` starts your command with one extra file loaded into Node (`NODE_OPTIONS=--require`). That file

- listens to the requests that reach your HTTP server and to the answers it gives,
- reads along on every connection your app opens, and understands the PostgreSQL, MySQL, MongoDB, Redis, HTTP and gRPC
  protocols well enough to write down each question and its answer,
- does the same inside Prisma's query engine and SQLite, which don't use a connection,
- knows which question belongs to which request, also when many run at once (Node's `AsyncLocalStorage`). What a request goes on
  with after its answer, such as counting or sending a notice, still belongs to it.

Nothing is changed on the way. If it can't read something, it says so and stays out of the way.

Right after recording, everything is replayed on the same code, again if something new was learned. What differs then differs by itself:

- a short code such as `qzKqqr` is noted as made up,
- a value that is new every time and can't be recognised elsewhere is left out of later comparisons, and so is how long
  something took (`"took": 12`), because two runs can agree on that by luck,
- a request that doesn't repeat is marked, with the reason, so it never fails later for no reason.

Then it is replayed once more as if there was no `.env` and nothing set in your shell, because a fresh checkout has neither. The settings
that came from there are in `app.json`. Of what the shell has set, that is only what your code mentions. Numbers, switches and addresses
that are in the recording anyway are kept. Everything else gets a stand-in of the same shape: `sk_live_51Hf…` becomes `sk_test_Rs80…`, and `postgres://ann:pass@db/shop` becomes `postgres://stand:in@db/shop`. That works because no
database checks the password, and a token your app signs during the test is read by the same test. When a request does need the
real value, such as a token that was signed before you recorded, `record` finds out which setting that is, and `test` asks for it. The name
of a file that is in git, such as `./certs/ca.pem`, is kept. If git doesn't have the file, `record` says that CI will need it.
Where a `.env` is there, or a variable is set, that is what counts.

## Replaying

`ctrlwhy test` starts your app the same way. Now nothing it opens goes anywhere: the same file answers in the database's own
protocol, from the recording. So your driver, your ORM and your connection pool are the real ones.

- **The clock** says it is the moment of the recording, so tokens and "created today" still hold. It never goes back between two requests, even when
  your app is slower now than it was then.
- **Ports** become free ones, so your running app is not in the way. Next.js allows only one `next dev` per folder. If yours is
  running, the test gets a private copy of the folder as it is now, with your changes.
- **Requests go one after the other**, in the order they were recorded.

## The same, or not?

A value may differ if it has the shape of something random (a UUID, a ULID, a long hex or base64 text, a hash) or was seen to
be made up, **and** neither the request nor a database gave it to your app. The first time such a pair is seen it is
remembered: from then on, this id stands for that one, everywhere, in both directions. Two places that held the same id must
again hold the same id.

A word is not random. When `summer-Offer24` becomes `winter-Offer25`, or only the end of `card__x7Kd9Q__big` is another one, that
is a change. The other way round, a script or style sheet that a build tool named after its contents (`index-DiwrgTda.js`) is
the same file under its new name. Otherwise every change to a script would change every page.

Times may be as far apart as the request took. Text and JSON inside cookies, tokens and strings is opened and compared the same
way.

For what your app asks:

| | |
|---|---|
| It writes something else, or no longer writes | changed |
| It asks the same question with another value (`WHERE id = 8` instead of `7`) | changed |
| It asks in other words, and the answer is the same with the recorded rows | reported, but passes. `--strict` makes it fail |
| It asks something the recording has no answer for | fails, and says so |
| It opens or closes a transaction that wasn't there | reported, but passes: the answer to `BEGIN` is always the same |
| It adds an `INSERT` and reads nothing back (Postgres) | changed, and the rest of the answer is still compared |

The third one is a real limit: with recorded rows, nobody can know that your new query returns the same ones.

An answer that changed is asked for once more before anybody is blamed. If it is as recorded the second time, it depends on
something that comes and goes, such as how fast your computer was. `test` tells you, and doesn't count it.

An app that shuts itself down after an error is started again without that request, so the others are still tested.

## Which commit?

The recording was right when it was committed. That is the good end; your folder is the bad one. The commits between them are
tried in a private copy (a `git worktree` in the temporary folder, or inside `.git` for Next.js), halving the distance each
time. Along the main branch, a merged pull request counts as one step.

Two things make this quick: there is no database to start or to fill, and only requests up to the one that changed are sent.
On our test apps one try takes between 0.3 and 3 seconds.

- Commits that only touch files a server doesn't read (docs, tests, pictures) are tried last.
- A commit that doesn't start is stepped over. If that leaves several, all of them are named.
- If your app has to be built, every try is built first. That is slower. In a monorepo that includes the packages it uses, if
  git doesn't have their built files. A package that is built but has no `build` script is named when you record.
- Some builds put the name of the folder into the answer: Next.js numbers its modules that way. Then the commit of the recording
  doesn't give exactly the recorded answer in the copy, and what it does give there is taken as the old answer.
- What was found is tried a second time, with the change and without it. If the same code doesn't answer the same way twice, no
  commit is blamed.
- The reason for the old line comes from the commit or pull request that wrote it, and from the comment that stood above it,
  beside it or on its function. A comment further up is only quoted when it gives a reason.
- If the old code gives the new answer too, it isn't the code. Then you see what else moved: packages, Node, untracked files.

## The commit next to every field

`ctrlwhy blame "POST /orders"` does the search for each field of the answer on its own. The fields share the runs, so ten fields
cost little more than one. A `<` in front of a commit means that it was like that before too, but older commits can't tell: they don't
start with the packages you have now, or they ask the database something that was not recorded. Of a long list, the first five
items are looked at.

Like `git bisect`, it doesn't try every commit. A value that changed and changed back between two tries is not noticed.

## Which line?

The commit is taken apart into its changes, and pieces are put back until the old answer returns with as few as possible
([delta debugging](https://en.wikipedia.org/wiki/Delta_debugging)). If your app printed an error with a stack trace, the change on that line is
tried first. When a whole block was rewritten, the block itself is taken apart into words: with only `round` back in
place of `floor`, it is 54.56 again.

If no piece brings it back, the commit is still named, and the "Checked by running it" line is missing.

## Why was it that way?

`git blame` on the old lines, then the commit message, the pull request and its reviews are read for sentences that give a
reason. They are quoted, never rewritten. If nobody wrote a reason down, it says so. No AI model is involved.

## What it costs

Recording holds a copy of what passes by in memory until the request is done. Replaying reads the files. Recorded answers
over 1 MB are kept as a fingerprint only.

## The files

```
.ctrlwhy/
  app.json                      how to start the app, and what it was connected to
  boot.json                     what it asked while starting
  requests/002-POST-orders.json one request: what came in, what was asked, what went out
```

They are meant to be read in a pull request, and to be edited: change a row a database returned, and see what your app does.
