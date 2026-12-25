# The packages that came back

How the numbers on [ctrlwhy.web.app/came-back](https://ctrlwhy.web.app/came-back) were made. You need git and Python 3.

```bash
python collect.py data facebook/docusaurus axios/axios   # any projects on GitHub
python moves.py data
python analyse.py data result.json
```

- `collect.py` reads every version of the top package.json on the main branch.
- `moves.py` finds packages that only moved to another package.json of the same project.
- `analyse.py` counts what was removed, what came back, and what was removed again.

The projects were the 200 most-starred JavaScript and the 200 most-starred TypeScript ones on 25 December 2026. 351 have
a package.json at the top. 31 of those are over 1.5 GB and were left out.

|  |  |
|---|---|
| Projects | 320 |
| Versions of package.json | 148,799 |
| Packages removed at some point | 13,991 |
| Packages that came back | 1,235 (8.8%) |
| Projects where it happened | 193 (60%) |
| Comebacks, counting repeats | 1,313 |
| Comebacks that were removed again later | 628 (48%) |

Checks: `ctrlwhy packages`, which is a separate program, finds the same comebacks in all 320 projects. Of 60 picked at
random, 58 match the files GitHub serves. The other two could not be checked that way, because one commit is gone from
GitHub and one version of the file is not valid JSON.

Every comeback, with links to both commits: [came-back.json](https://ctrlwhy.web.app/came-back.json).
