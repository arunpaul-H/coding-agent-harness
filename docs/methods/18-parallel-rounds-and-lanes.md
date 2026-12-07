---
id: method-18-parallel-rounds-and-lanes
kind: reference
status: open
read_when: "running several agents at once on one repo: planning a round, briefing a lane, merging lanes into one PR, or cleaning up after"
paths: ["scripts/harness/worktree.js", "docs/reference/branches/**", "docs/reference/routing/**"]
verify: "node scripts/harness/worktree.js --self-test"
last_verified: 2026-12-07
max_age_days: 90
---

# Parallel rounds: one lead, a few lanes, one PR

## The failure

- **Two agents in one folder.** One stages the other's half-finished file, or reverts it with a
  checkout. Neither knows; the commit is a blend nobody wrote.
- **A lane built on a base nobody named.** An isolated worktree agent is cut from the remote's
  default branch, not the lead's local one. Its red-then-green was real, on a tree the lead does
  not have, and the merge quietly undoes work.
- **A shared install.** A worktree that links the main checkout's `node_modules` builds with a
  stale toolchain; removing that worktree later follows the link and deletes real files.
- **A lane that edits the shared plan.** Three lanes, three edits to the same ledger row, three
  conflicts at merge, and one lane's "done" overwrites another's "blocked".
- **A push per lane.** Every push starts a billed CI run; a burst of pushes is a burst of runs,
  and a cancelled run still bills.
- **A wave started at the tail of a long lead chat.** The lead is planning with the context of
  the last round in its window, and plans the last round again.

## The mechanism

A **round** is one plan, a few **lanes** and one bundle. The lead plans; lanes build; the lead
merges and ships.

| Step | Who | Does |
|---|---|---|
| Size | lead | each item S (under ~50 lines, 1-3 files: the lead does it, no lane) or M (a lane) |
| Brief | lead | one prompt per lane: OUTCOME, READ-SET, RETURN, BOUNDS, the base sha to CHECK |
| Cut | lead | `harness worktree new <lane> --doing "<outcome>"` per lane, from that sha |
| Build | lane | own folder, own branch, own install; commits, never pushes; never edits the ledger or handoff |
| Return | lane | the RETURN fields, plus the sha it actually worked on and ledger text for the lead |
| Merge | lead | each lane branch into one bundle branch; re-runs the changed tests itself |
| Review | lead | one adversarial review of the bundle diff ([20](20-review-before-ci-and-the-ci-budget.md)) |
| Ship | lead | ONE push, ONE PR carrying code and docs |
| Clean | lead | `harness worktree land` then `prune`; a lane folder goes only when clean and merged |

- **At most three lanes.** Beyond that the lead's merge and review become the bottleneck, and
  the token bill grows faster than the output ([19](19-the-token-budget-of-a-round.md)).
- **The base sha is a fact to check, not an assumption.** The brief names it; the lane's first
  act is `git log -1` and its RETURN reports what it found.
- **Lanes own files, not topics.** Two lanes never touch one file. Shared config sections are
  named per lane ("only the `docs` section of the config"), and a key a lane needs but may not
  add is reported under CONFIG for the lead to add.
- **Each worktree installs for itself.** A real install per folder, never a link or junction.
  Where a build tool version matters, a guard compares the installed version with the lockfile
  before building.
- **Stage explicit paths only.** Another session may share a tree; `add -A` takes its work too.
- **Prove a pin bites, then undo, safely.** Commit the real work first, force the red, restore
  with `git show HEAD:<path> > <path>`. A `checkout -- <path>` wipes uncommitted fixes.
- **Kill only the processes you started**, by PID. A pattern kill hits another lane's test run.
- **A fresh chat per wave.** At a round's close the lead pushes, records the state in the track,
  deletes finished lanes, prints ONE ready-to-paste prompt for the next round, and the next
  round starts in a new session from that prompt. A side session past a few hundred messages is
  cleared and re-briefed before it gets new work.

## Why a mechanism and not a rule

- "Don't step on each other" is unenforceable between two agents that cannot see each other.
  A folder per agent makes the collision impossible instead of discouraged; `worktree list`
  names the files two branches both changed before the merge, not after.
- The base sha, the install and the staging are each one command whose result is checkable,
  so the brief asks for the result, not a promise.
- One PR per round turns CI from a per-lane cost into a per-round one.

## The cost and the limits

- **Prose, mostly.** The worktree commands are mechanism; the lane cap, the brief shape, the
  no-ledger-edits rule and the fresh-chat rule are prose the lead keeps. The spawn guard checks
  the four brief blocks exist, not that they are true.
- **Merging is the lead's work.** Conflicts in shared config are expected and resolved by hand.
- **A lane that finishes early waits.** The round ships when the slowest lane is merged.
- **Not for one-file work.** An S item through a lane costs a brief, a review and a merge to
  save nothing.
