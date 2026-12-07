---
id: method-22-the-self-evolving-loop-and-test-expiry
kind: reference
status: open
read_when: "a mistake happened twice and you want it never to happen again, or a test was skipped, temporary, or no longer guards anything"
paths: ["scripts/harness/test-expiry.js", "scripts/harness/findings-check.js", "scripts/harness/carveouts.js", "templates/track/traps.md"]
verify: "node scripts/harness/test-expiry.js --self-test && node scripts/harness/test-expiry.js"
last_verified: 2026-12-07
max_age_days: 90
---

# The self-evolving loop, and tests that expire

"Self-evolving" here is not a model rewriting its own rules. It is a loop with a fixed exit:
every mistake that recurs is promoted from a sentence to a check, and every check that stops
earning its place is retired through a door that leaves a record.

## The failure

- **The same trap, every few sessions.** A hook wrapped in the wrong shell, a figure copied
  from an old doc, a test deleted to get green. Each time it was written down; each time the
  next session did not read that line.
- **Rules that only grow.** A policy file that gains a sentence per incident and loses none,
  until it is too long to be loaded and too vague to be checked.
- **Tests that were never meant to be permanent.** A pin on a workaround, a skipped test "until
  next sprint". A skipped test proves nothing and still sits in the total; a temporary pin
  outlives its reason, and the next agent defends it as if it were a requirement.
- **Deleting a test as the fix.** The fastest way to green is to remove what is red.

## The mechanism

**Promotion: trap → rule → mechanism.**

| Stage | Lives in | Promoted when |
|---|---|---|
| a trap | the track's `traps.md`, with a prefixed id | it is written the first time it costs time |
| a rule | the policy file, labelled `prose` | it recurs across tracks |
| a mechanism | a hook, a gate or a lint rule, with `--self-test` and a test | it recurs once more, or its failure is expensive |

- The policy file's hard rules each name their mechanism; one that names none says "prose".
  That label is the to-do list for the next promotion.
- A promoted rule leaves the prose: the policy line shrinks to the mechanism's name.
- Reviews feed the same loop. A finding class that recurs in reviews (a symptom patch, a test
  that cannot fail) becomes a numbered check in the `review` agent's list.

**Retirement, with a record.** The baseline makes every removal visible ([04](04-gates-and-the-gate-line-protocol.md)):
a vanished check is red until re-baselined in its own `gates:` commit. Waivers are a census that
may fall and never rise (`carveouts.js`). Reference docs carry `last_verified` and
`max_age_days`, and the doc gate warns when their code moved after that day. A finding's proof
that would pass on an empty run is reported as vacuous (`findings-check.js`).

**Tests that expire.** `scripts/harness/test-expiry.js` is the `test-expiry` gate:

```
// @expires 2027-03-01 drop once every client sends the v2 header
test('accepts the v1 header', ...)
```

- An expired marker, a malformed one (no real date, no reason) or an unconditional skip with no
  marker within three lines above it is red. A conditional skip (by platform) needs no date.
- A marker due within 14 days warns. `--list` shows every dated test and its days left.
- Three fixed checks, so deleting an expired test never shrinks the gate's total.
- The way out of red is the sanctioned one: delete the test or re-date it with a new reason, and
  re-baseline with `gates.js --accept --lower test=<why>` in a `gates:` commit a reviewer sees.
  A plain `--accept` refuses a lower total, so the drop is always named.

## Why a mechanism and not a rule

- A trap file is read by the session that opens it; a hook runs for every session. Promotion is
  the point at which a lesson stops depending on someone reading it.
- "Remember to remove that pin" has no date and no owner. A marker has both, and the gate turns
  the date into a failure on the day it passes.

## The cost and the limits

- **Promotion is a judgement, and prose.** Nothing detects that a trap recurred; the lead does,
  when writing the handoff. The harness supplies the target shapes, not the trigger.
- **A mechanism is code to maintain.** Promote what recurs or what is expensive, not every line.
- **Expiry reads markers, not meaning.** A temporary test with no marker is invisible to it.
- **The skip detection is a pattern match.** It knows `node:test`, Jest/Mocha-style, pytest and
  unittest spellings; a skip inside a string on its line is ignored by a quote count, which an
  escaped quote can fool.
