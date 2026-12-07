---
id: method-19-the-token-budget-of-a-round
kind: reference
status: open
read_when: "deciding how many agents a task deserves, which model each gets, or why a fan-out came back saying it found nothing"
paths: ["docs/reference/routing/**", "scripts/harness/guards/spawn-guard.cjs", "scripts/harness/context-budget.json"]
verify: "node scripts/harness/guards/spawn-guard.cjs --self-test && node scripts/harness/measure-context.js --check"
last_verified: 2026-12-07
max_age_days: 90
---

# The token budget of a round

The context budget ([08](08-the-context-budget.md)) caps what every turn loads. This page caps
what a round spends: agents, models and the evidence they are handed.

## The failure

All measured once in a private production repo on this harness; one observation each, not a
benchmark.

- **A wide round for a narrow change.** A round of about `30` agents spent about `3.5M` tokens
  for a few hundred changed lines. Most of it was agents re-reading the same files.
- **A fan-out review.** A `164`-agent review cost about `11M` tokens. A rerun of the same
  question with `5` agents and one synthesis cost about `367k`, and found the same faults.
- **A status sweep.** "Where are we?" answered by `19` agents reading track docs cost about
  `1.3M` tokens. A script that parses the authority doc now answers it for nothing.
- **The injected file times N.** The file a tool injects into every subagent is paid once per
  agent. Moving lead-only orchestration out of it saved about `95k` tokens on a `50`-agent run.
- **A dead agent read as "nothing found".** A fan-out filtered its results with
  `filter(Boolean)`. Two agents crashed, returned null, and their share of the search became
  "clean". A downstream step handed a null then manufactured evidence to fill the gap.

## The mechanism

**Size first, then spend.**

| Item | Done by | Review |
|---|---|---|
| S: under ~50 lines, 1-3 files | the lead, no agent | the lead re-reads its diff |
| M: a self-contained change | one lane ([18](18-parallel-rounds-and-lanes.md)) | the round's one review |
| A broad read-only question | one search agent per search class, conclusions only | the lead triages |
| A round | at most 3 lanes and about 8 agents in all, reviews included | ONE adversarial review |

- **Spend the strong model on judgement, not on reading.** The lead classifies, plans, reviews
  and merges. Reading and mechanical edits go to a cheaper tier, named as a tier alias, never
  a dated model id. Never fan out the lead model.
- **Pre-trim the evidence.** Hand each agent the small file or the line range it needs, not
  "the repo". A READ-SET is a budget, and the spawn guard refuses a brief without one.
- **Count what came back.** Every fan-out reports `asked`, `returned`, `nulls`. A null is
  retried once with a sentinel, then reported as NO COVERAGE for that slice, never folded into
  "found nothing". A return missing its RETURN fields is `NO-STRUCTURED-RETURN`: failed, and
  respawned fresh rather than parsed for whatever it did say.
- **Waves of three** for heavy fan-outs, so one bad wave is visible before the next spends.
- **Estimate before launching.** Agents times typical tokens per agent, said in one line. A
  number nobody estimated is a number nobody notices.
- **Do not chase LOW findings.** A review's LOW items are recorded as LEFT with a reason and
  the round ships; chasing them costs a second round for nothing a user would see.
- **The always-on file stays small; the lead-only file holds orchestration.** The file every
  subagent gets keeps only what every agent needs: the override rule, how to find things, the
  hard rules. Routing, model tiers and this page are opened by the lead alone.
- **The override rule wins.** Every cap here is a default. When one would make the answer
  worse, do the fuller thing and say in one line which cap was set aside.

## Why a mechanism and not a rule

- The spawn guard turns "give the agent a READ-SET" into a refusal; the context gate turns
  "keep the always-on file small" into a failing ceiling. Both were rules first, and both were
  broken by the session that most needed them.
- The null count is a line of code in the fan-out, not a reminder: a reminder does not run
  when an agent crashes.

## The cost and the limits

- **The round caps are prose.** Nothing counts agents per round; the lead does.
- **Measured once.** The figures above are single observations from one repo and one model
  generation. They say the order of magnitude, not a rate to plan against.
- **Seat economics, not money.** The harness counts what a subscription seat runs out of
  (context and quota). It records no cost in currency.
