---
id: method-20-review-before-ci-and-the-ci-budget
kind: reference
status: open
read_when: "about to push: whether to review first, how often to push, what to do with a red CI run, or what 'done' means for something a person will use"
paths: [".claude/agents/review.md", ".github/workflows/**", "docs/reference/branches/**"]
verify: "node scripts/harness/guards/docs-lint.cjs"
last_verified: 2026-12-07
max_age_days: 90
---

# Review before CI, and CI as a budget

## The failure

- **Green lanes with real faults.** In a private repo on this harness, every lane that came back
  green on build, lint, tests and its own look still carried several real faults when an
  adversarial review read the diff: a live path never exercised, a permission check on the
  wrong side, a test weakened until it passed.
- **CI as the first reader.** A push starts a run that costs minutes. A red run is read, a fix
  is pushed, another run starts. Three rounds of that is three runs for one review's worth of
  findings.
- **A red re-run, unread.** "Probably flaky" is a guess that costs a full run to test.
- **A local green that is not CI's green.** `npm test` passed; CI also runs lint, the doc
  linter, a clean rebuild with no diff and a secret scan, and the local platform skipped tests
  CI does not skip.
- **Done that nobody used.** A feature landed behind a flag that was never turned on, every
  gate green, and the first person to use it found it broken.

## The mechanism

**Review, then CI, then merge.**

1. **One adversarial review of the whole diff** before the push, with the `review` agent and
   several lenses: live-path correctness, data and permission fences, regressions and weakened
   tests, copy a person will read. Each finding gets one refuter; only what survives goes back
   to the author. `LENS: structure` adds the cheaper structural pass when wanted. The lead never
   dismisses a money, auth or personal-data finding without reading the code it names.
2. **The local pre-push set**: the covering tests ([17](17-fast-feedback-covering-tests-and-ci-verdict.md)),
   the linters, the doc linter and index check, a rebuild that leaves no diff, the secret scan.
   Know what your platform skips that CI does not.
3. **One push per PR.** Commit often; push once. One PR per round, code and docs together.
   Never push a burst; a cancelled run still bills.
4. **A red run is read, not retried.** Reproduce it locally on the cheapest path, fix, push
   once. A re-run is for a failure whose log says infrastructure, and the log is read first.
5. **Bring the verdict home.** On a small machine the full suite runs in CI only;
   `ci-verdict.js` fetches CI's gate verdict for HEAD so a phase can close on it.
6. **Merge on green.** A required review check, then CI, then auto-merge. Nothing is pushed to
   the default branch directly.

**Done means used.** For a change a person will see or click, the plan carries one acceptance
sentence a human or a driven browser performs ("open the export, pick last month, the file has
the refunds"). The implement agent returns `LOOKED: used | gate-only | blocked(<reason>)`, and
`gate-only` on a user-facing change is not done. A flag added in a change is turned on and
exercised in the same change.

## Why a mechanism and not a rule

- "Review carefully" is what every lane believed it had done. A separate reader with a fixed
  checklist and a required VERDICT field finds what the author's own pass cannot.
- A required check in the branch ruleset is the only version of "review before merge" that a
  tired session cannot skip.
- `LOOKED` is a field the lead reads; a missing or `gate-only` value is visible in the return,
  not buried in the diff.

## The cost and the limits

- **The push cadence is prose.** Nothing here counts pushes; the ruleset and the review check
  live in the hosting service, outside this repo.
- **A review costs a strong-model pass.** It pays for itself only on diffs of more than a few
  hundred lines; a one-line fix goes straight to CI.
- **A reviewer can be wrong.** The refuter exists because a confident false finding costs a
  round too.
