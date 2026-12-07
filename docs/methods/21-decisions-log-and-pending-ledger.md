---
id: method-21-decisions-log-and-pending-ledger
kind: reference
status: open
read_when: "recording a decision that later work must obey, keeping a list of owed work across sessions, or finding which of two docs that disagree is right"
paths: ["templates/track/**", "scripts/harness/findings-check.js", "scripts/harness/guards/docs-lint.cjs"]
verify: "node scripts/harness/findings-check.js --self-test && node scripts/harness/guards/docs-lint.cjs"
last_verified: 2026-12-07
max_age_days: 90
---

# The decisions log and the pending ledger

A track's handoff says what the next session does ([03](03-tracks-handoffs-and-cross-session-memory.md)).
Two longer-lived records sit beside it: what was decided, and what is still owed.

## The failure

- **Two docs, two answers.** A plan from last month and a research file from this week
  disagree. An agent picks the one it read first and builds on a decision that was reversed.
- **A decision with no "instead of".** "Exports run nightly" is recorded; that it replaced
  "export on request", and why, is not. The next reviewer re-opens it.
- **Owed work in chat.** "We still need to rotate that key" was said in a session that ended.
- **A ledger renumbered.** Items moved, ids shifted, and three docs now cite the wrong row.
- **A spawned agent editing the ledger.** Two lanes each marked the same row; the merge kept one.
- **A dropped item nobody can account for.** It vanished in a tidy-up with no evidence it was
  done.

## The mechanism

**The decisions log**, one per programme (`docs/tracks/<review>/decisions.md`):

| # | Ruling | Supersedes | Source |
|---|---|---|---|
| D-12 | exports run nightly from a queue, never inside a request | D-4 (export on request) | research/2027-01-14-export-load.md |

- Three sections: **Adopted**, **Contested** (the old ruling stays in force until settled) and
  **Owed** (decided in principle, waiting on someone).
- **This file wins.** A doc that disagrees with a row is wrong, and is fixed or archived. The
  always-on policy file points at the log, so every session knows where rulings live.
- **It splits at its line cap into numbered sequels** (`decisions-2.md` from D-57 on), and the
  pointer names the ranges. The index row says which range each file holds, in one line.
- Rejected alternatives are recorded beside the ruling, never in a new file.

**The pending ledger**, one index plus one file per owner:

- **Whoever finishes an item edits its row in the same change.** "Done" is a diff, with its
  evidence beside it (a commit, a `path:line`, a command).
- **Ids are stable.** Never renumbered; a closed item keeps its id with a strike and a receipt.
- **Titles are verbatim**, so other docs can grep them.
- **A spawned agent never edits the ledger.** It returns leftovers as text; the lead writes them.
- **Unsure means open.** An item is dropped only with the evidence that it is done or moot.
- **An owner file at its line cap splits by sub-owner**, not by date.
- Findings with a reproducible proof belong in `findings-check.js`'s table instead, where the
  proof is re-run ([10](10-evidence-and-reporting.md)).

**The memory index** (a tool's per-machine auto-memory) follows the same rule: one line per
memory, a pointer and a hook, never the content. `docs-lint.cjs --memory-check` runs at session
start and says when a line stopped being a pointer.

## Why a mechanism and not a rule

- The doc linter resolves every cited path, and the index lists each log's range, so "check the
  decisions log" is a grep, not an act of memory.
- A ledger edit in the same change is visible in review; a promise to update it later is not.
- The memory check runs where the memory lives, on the machine that pays for its size.

## The cost and the limits

- **Mostly prose.** Supersession, stable ids and "unsure means open" are kept by the lead; no
  script checks that a superseded ruling is no longer cited.
- **A log is only as current as its last edit.** It wins over other docs, so a stale row is
  worse than none: close or contest it, never leave it.
- **One more file to keep.** Worth it once a programme spans more than a handful of sessions.
