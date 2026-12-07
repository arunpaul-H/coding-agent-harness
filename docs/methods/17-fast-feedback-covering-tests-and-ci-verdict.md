---
id: method-17-fast-feedback-covering-tests-and-ci-verdict
kind: reference
status: open
read_when: "a machine is too small for the full suite, or asking how to run only the tests a diff touches, or how to close a phase on CI's verdict"
paths: ["scripts/harness/covering-tests.js", "scripts/harness/ci-verdict.js", "harness.config.json"]
verify: "node scripts/harness/covering-tests.js --self-test && node scripts/harness/ci-verdict.js --self-test"
last_verified: 2026-12-07
max_age_days: 90
---

# Fast feedback: run what the diff touches, fetch what CI already knows

## The failure

- **A hand-built test list.** Someone names the tests for their change from memory. It misses a
  test that reaches the changed file only through a helper, and it is wrong in a way nobody sees.
- **A list that slips to empty.** One bad substitution leaves no file names, and `node --test` with
  no path runs the whole suite. The reverse exists too: a wrapper that runs nothing and exits 0.
  The two look alike from the outside, and one of them reads as a pass.
- **A suite that does not fit the machine.** It is skipped, or a green is claimed from a partial
  run. Neither is a verdict ([04](04-gates-and-the-gate-line-protocol.md)).
- **A verdict CI already made, never fetched.** CI runs the same gate runner against the same
  baseline on every push. The phase close ([09](09-the-phase-lifecycle.md)) still wanted a local
  run, because the file it reads had to describe HEAD.
- **A fetched verdict that lies.** One about another commit, one taken over a dirty tree, or one leg
  of a red matrix copied into place is a false answer to the close.
- **A push that outruns its verdict.** A push from the branch that deploys reaches production
  before CI has said anything.

## The mechanism

Two scripts in `scripts/harness/`, both configured from `harness.config.json`, neither a gate.

**`covering-tests.js`** prints the tests a diff touches, one per line, for
`list=$(node scripts/harness/covering-tests.js) || exit 1; node --test $list`. `--why` names the
rule behind each file, `--json` is the same for a program, `--base <ref>` and `--files a,b` pick the
input. With neither it diffs the working tree against the merge-base with the source branch.

| Rule | A test is listed when |
|---|---|
| `changed-test` | it matches `coveringTests.testGlob` and the diff touched it |
| `names-module` | it names a changed file (path, path without extension, basename, parent and basename), or the folder of one when that folder holds an index file |
| `reads-fixture` | it names a changed non-test file under the test tree; a helper that names it is followed to its tests, but only when no test names it directly |
| `pin` | it is in `coveringTests.pins`, which are listed on every run |
| `names-table` | `coveringTests.migrations` is set, a changed file under its `dir` mentions a table by `tablePattern`, and the test names that table |

**`ci-verdict.js`** reads CI's run for HEAD with `gh`, downloads the artifact named by `ci.artifact`
and writes it to the one path `close-phase.js` reads. A name with `*` fetches every leg of a matrix.
It prints the `close-phase.js` line to run next, with `ci.allowSkip` as its `--allow-skip`.
`--push` pushes first; `--wait` watches a running job.

- **It refuses to print a list it doubts.** Every refusal (bad argument, unreadable config, a base
  git cannot resolve, a diff with nothing in it, an empty list, any unexpected error) exits 2 with
  nothing on stdout.
- **Every search is `git grep -F`.** No pattern is ever built from a path, so a path with a dot or a
  bracket in it cannot match more than itself.
- **A basename many files share names none of them.** `index.js` in the list would pull most of
  the suite, so only its folder-qualified spellings count.
- **It decides nothing about green.** `ci-verdict.js` refuses a verdict about another commit, one
  not recorded as clean, one with no usable time, and a non-green run with more than one leg, then
  hands the file to the close, which runs its own preconditions.
- **Pull-request runs are passed over.** They check out a merge commit, so their file can never
  equal HEAD; the newest push or dispatched run is the one read.
- **`--push` is refused from the source branch** (`project.sourceBranch`, else detected as
  [13](13-one-harness-on-every-branch.md) does) and from a detached HEAD.
- **No `gh`, no guess.** A machine without it gets exit 2 and the sentence that says so, before
  any other command runs.
- **Where the config differs.** `coveringTests: { testGlob, pins, migrations }` and
  `ci: { workflow, artifact, allowSkip, absent }`; both sections are optional and closed, so a
  misspelled key is a stop ([14](14-the-config-seam-and-the-installer.md)).

## Why a mechanism and not a rule

- "Run the tests for what you changed" depends on knowing which they are, which is the thing that
  goes wrong. A search over the tree that finds them the same way every time is not judgement.
- "Check the list is not empty" has no moment at which anyone checks. The refusal is in the one
  place that sees the list before the shell does.
- "Do not push the default branch" is a rule about a branch name, and a name is something a script
  can read. The refusal costs nothing when it is right and one command when it is wrong.
- A verdict copied by hand is an assertion. A verdict written by a script that has compared its
  commit, its tree and its time to HEAD is evidence the close can grade.

## The cost and the limits

- **It is a text search, not a call graph, and the list can be short.** A test that reaches a
  module through a name built at run time, a config key or a generated path is not found. The
  rules below also leave tests out on purpose: a basename many files share names none of them, a
  loader is followed only when no test names the file itself, and a folder counts only with an
  index file. Each trades a longer list for a usable one; CI still runs everything.
- **A deleted file's references survive only in the base.** With `--files` there is no base, so a
  deleted migration's tables are unknown and the script says so.
- **`tablePattern` is yours to get right.** It is a regular expression whose first group is the
  table. Anchor it to the line start or a commented-out statement counts.
- **Fixtures beside the code** make the module and fixture rules overlap. That only adds needles.
- **The test glob has three wildcards** (`*`, `?`, `**/`), not braces or classes.
- **`ci.allowSkip` is a copy** of what the workflow declares. Nothing compares the two, so a change
  to one is a change to both.
- **`ci.absent` is a copy too.** It rides on the close line as `--absent`, and nothing checks
  that the runner really lacks those gates' dependency.
- **It needs a pushed commit and a finished run.** A fetched verdict is only as fresh as CI; `--wait`
  costs the run's duration, billed to the runner.
- **A verdict is not a review.** A green run says the gates passed, not that the change is right.
