# Agent Harness

[![CI](https://github.com/arunpaul-H/coding-agent-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/arunpaul-H/coding-agent-harness/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)

**The operating layer for building software with coding agents: guardrails that deny before
the damage, gates that catch a vanished test, docs an agent can route through in one grep, and a
loop that turns every repeated mistake into a check.**

Agents are fast and forgetful. They follow your rules until the session they don't: a failing
test deleted to get green, last week's test count quoted as today's, a credential file read into
the transcript, half-finished work called done, three agents editing one file. A rule in a prompt
cannot fail, so nothing tells you.

This repo is the set of scripts, hooks, agent briefs, skills and doc conventions that held up
across a large production monorepo built mostly by agents, generalised so you can copy it into
yours. Every rule that matters is a check with an exit code; every rule that is still only
written down is labelled `prose`, so you know which is which.

```
GATES RED — 2 violation(s) against scripts\harness\gates.baseline.json:
  x test: pass 1 < baseline 2
  x test: 1 checks in the total, baseline had 2 — a check DISAPPEARED (pass-by-absence)
```

That is what deleting a test looks like here. An ordinary suite stays green.

Node 20 or newer, built-ins only, zero dependencies, no service, no model calls. This repo is
graded by the harness it ships.

## What it does for your development

| You want | What the harness gives you | Where |
|---|---|---|
| **Agents that cannot do the dangerous thing** | PreToolUse hooks that deny before the action runs: secret reads, dirty commits, hand-flipped status, spawns without a contract | [Guardrails](#1-guardrails-hooks-that-deny-before-the-damage) |
| **Tests you can trust an agent with** | A gate suite graded against a committed baseline, so a deleted or skipped test is red; only-what-changed test runs; tests that expire | [Testing](#2-testing-gates-a-baseline-and-tests-that-expire) |
| **Docs an agent finds in one step** | A generated index with one *read when* line per doc, a doc contract with line caps, lossless splitting, frozen research | [Docs](#3-docs-and-the-index-one-grep-to-the-right-file) |
| **Fewer tokens per task** | A byte ceiling on always-loaded files, a lead-only routing doc, READ-SETs, model tiers, round caps with measured costs | [Token economy](#4-token-economy-pay-for-work-not-for-reading) |
| **Many agents without collisions** | Tracks and handoffs that survive a session, research → plan → implement, a worktree per agent, rounds of lanes merged into one PR | [Agentic workflow](#5-agentic-workflow-from-one-session-to-a-round-of-lanes) |
| **A harness that gets better as you use it** | Traps promoted to rules promoted to mechanisms; freshness warnings on docs; ratchets that only tighten; skills pinned by hash | [Self-evolving](#6-the-self-evolving-loop) |

## Try it before you copy anything

```bash
git clone https://github.com/arunpaul-H/coding-agent-harness.git
cd coding-agent-harness
node bin/harness.js selftest    # every guard's decisions, driven with literals
node bin/harness.js doctor      # every piece: OK / MISSING / DRIFTED, each with its fix
```

No `npm install`: there is nothing to install.

## Not a developer? Start here

You tell an AI what to build; the harness checks its work. Open your project in Claude Code, ask
it to copy this harness in (it shows you the file list first), then type `/guide`. It walks you
through the rest in plain English: what green, red and skipped mean, and how to turn a goal into
a request that can be checked. Green means every check ran and none failed or went missing; it
does not mean the idea is good or the product is secure.

## How a session runs with it

```mermaid
flowchart LR
    S[Session starts] -->|hooks: skill drift, branch drift, memory index| H[Read the track's handoff.md]
    H --> I[grep docs/INDEX.md for the task]
    I --> P[Plan: plan.md + one handoff block]
    P --> L[Implement: solo, or lanes in worktrees]
    L -->|every tool call| G{{Guards}}
    G -->|deny| L
    L --> T[Covering tests, then gates --check]
    T -->|red| L
    T --> R[One adversarial review]
    R --> C[One push; CI verdict brought home]
    C --> X[close-phase.js writes the receipt and the next handoff]
```

Each arrow is a script, a hook or a file with a fixed shape. The model is free inside the boxes
and fenced at the edges.

## 1. Guardrails: hooks that deny before the damage

One dispatcher (`scripts/harness/hook.js`) runs every guard on each tool call its matcher
covers, for the main agent and every subagent alike.

| Guard | Denies | Escape hatch |
|---|---|---|
| `env-guard.cjs` | reading, grepping or printing a guarded env or key file, by any tool, MCP included | a dated carve-out row in the config, re-announced at every session start |
| `commit-hygiene.cjs` | a commit or push while the tree holds strays, secrets, ignore gaps or root clutter; a baseline change outside a `gates:` commit | `--clear "<reason>"`, hashed to the tree state, dead on any change |
| `phase-guard.cjs` | a hand-flipped `status:`, a typed receipt, a bare move into the archive, a gate figure typed into a doc | `<!-- figure-ok: why -->`, reason required |
| `spawn-guard.cjs` | a subagent spawned without OUTCOME, READ-SET, RETURN and BOUNDS | none: write the brief |
| `skill-verify.cjs` | (session start) a skill or pinned plugin that changed with no review | `--update` after you read the diff |
| agent-call ledger | nothing: it records every call (tool, input hash, actor, time) in a hash chain, denied ones too | opt-in, `ledger.enabled` |

The guards match patterns. They stop accidents and drift, not a determined attacker, and the
docs say exactly where each one stops. Under coding agents the harness does not wire, the same
rules run as gates in CI and as opt-in git hooks.

## 2. Testing: gates, a baseline, and tests that expire

- **Gates.** Each check in `harness.config.json` is any shell command that ends with
  `GATE <name> pass=<n> fail=<n> skipped=<n>`, so any language can be gated; without that line
  the exit code is graded as one check.
- **A committed baseline.** `gates.js --check` compares every total with
  `scripts/harness/gates.baseline.json`. Fewer passes is red, a smaller total is red (a check
  disappeared), an undeclared skip is red. Raising the baseline is `--accept`, in its own commit
  whose subject starts `gates:`; lowering one needs the gate named with a reason.
- **Run only what the change touches.** `covering-tests.js` derives the tests that cover a diff
  (changed tests, tests that name a changed module or read a changed fixture, configured pins)
  and refuses with an empty output rather than a list it is unsure of.
- **Bring CI's verdict home.** On a small machine the full suite runs in CI; `ci-verdict.js`
  fetches CI's gate result for HEAD so a phase can close on it.
- **Tests that expire.** A temporary test or a skip carries `@expires YYYY-MM-DD <why>`. The
  `test-expiry` gate reds on an expired marker, a malformed one or an undated skip, and deleting
  the expired test never shrinks its total. Removal goes through `--accept --lower test=<why>`
  in a reviewed `gates:` commit.
- **Proofs that cannot pass vacuously.** A recorded finding keeps its proof command;
  `findings-check.js` re-runs it and calls out a proof that would pass on an empty run.
- **Red before green.** The `implement` agent shows the failing check before the fix, names the
  cause first, and stops after two failed fixes instead of patching a third time.

## 3. Docs and the index: one grep to the right file

Most agent repos give the model a folder of markdown and hope. Here every live doc carries
frontmatter, and `docs/INDEX.md` is generated from it: one row per doc, and the row's
**read when** cell says *when* to open the doc, not what is in it.

```
| [method-12-commit-hygiene](methods/12-commit-hygiene.md) | a commit or push was denied by the hygiene gate, or a finding needs waiving | open |
```

- **The agent greps the index for the words of its task, opens the one matching row, and reads
  nothing else.** The always-on policy says so; the index is never read whole.
- **Generated and drift-checked.** `docs-index.js --check` fails when the index differs from the
  docs. Nobody edits it by hand.
- **The index stays an index.** A `read_when` over the configured length fails the doc gate,
  and an index over its byte budget warns. A read-when that grows into a changelog turns a grep
  into a wall of text, and the routing stops working.
- **The doc contract** (`docs-lint.cjs`): frontmatter fields and enums, unique ids, line caps,
  links and `path:line` citations that resolve (case-exact, so a Windows-only pass cannot hide a
  Linux break), no unresolved conflict markers, one handoff block per track, no gate figure in
  prose.
- **Lossless chunking.** A doc over its cap is a doc doing two jobs: `split-doc.js` splits it into
  a folder of numbered sections with a README that lists them, and loses no line.
- **Frozen evidence.** Research files are dated, frozen on commit, and say what was measured
  and how. Plans cite them; nothing edits them.
- **Docs that notice they are stale.** A reference doc lists the code paths it describes; when
  commits touch those paths after its `last_verified` day, the doc gate warns.
- **Reference docs on request only.** `harness reference new <name> --read-when ... --paths ...`
  writes one, for what the code cannot say. Nothing generates docs from code.

## 4. Token economy: pay for work, not for reading

- **A ceiling on always-loaded context.** `measure-context.js --check` grades the bytes of every
  file a session or a subagent loads by default against a hand-written budget. A file with no
  ceiling fails.
- **The policy file every agent gets is small; the routing doc only the lead opens.** A file a
  tool injects into every subagent is paid once per agent, so orchestration lives in the
  lead-only doc. `CLAUDE.md` is a one-line pointer to `AGENTS.md`, enforced.
- **READ-SETs.** Every spawn names the exact files it may read. Hoist a shared read once and paste
  the distilled lines into every brief.
- **Model tiers, not model ids.** The lead does judgement (plan, review, merge); a strong tier
  implements inside a READ-SET; a cheap tier only searches and transforms. Never fan out the lead.
- **Round caps, with the evidence behind them.** S items done solo, at most three lanes, about
  eight agents per round, one review. The measured costs that set those numbers are in
  [docs/methods/19](docs/methods/19-the-token-budget-of-a-round.md).
- **Count what came back.** A fan-out that filters out dead agents reports failure as "found
  nothing". Nulls are counted and retried, and a reply without its RETURN fields is failed.
- **The override rule.** Every economy is a default. When one would make the answer worse, the
  agent does the fuller thing and says in one line which rule it set aside.

## 5. Agentic workflow: from one session to a round of lanes

- **Tracks.** Open work lives in `docs/tracks/<id>/`: README (decisions and invariants), plan
  (phases, each with an exit command and a first commit), traps, research, and exactly one
  `handoff.md` written for a session with no memory of this one. `handoff-lint.js` checks it.
- **Research → plan → implement → review**, each with its own agent brief and skill
  (`.claude/agents/`, `.claude/skills/`): research writes one frozen file; the lead plans;
  implement does one task and runs the gate; review is read-only, ranked, capped and returns a
  VERDICT.
- **A phase closes through a script.** `close-phase.js` checks current evidence, writes the
  receipt and archives; a hand-typed "done" is denied.
- **A folder per agent.** `harness worktree new | list | land | prune` gives each agent its own
  worktree and branch, names the files two branches both changed, and never merges for you.
- **Rounds of lanes.** One lead plans; up to three lanes build in their own worktrees from a
  named base sha, commit but never push, and return a fixed set of fields; the lead merges them
  into one bundle, runs one adversarial review, and ships one PR.
  [docs/methods/18](docs/methods/18-parallel-rounds-and-lanes.md).
- **Review before CI.** One push per PR, a red run is read and not re-run, and "done" for
  anything a person uses means somebody used it.
  [docs/methods/20](docs/methods/20-review-before-ci-and-the-ci-budget.md).
- **Decisions and owed work outlive the chat.** A numbered decisions log that wins over any doc
  that disagrees, and a pending ledger edited in the same change that finishes an item.
  [docs/methods/21](docs/methods/21-decisions-log-and-pending-ledger.md).

## 6. The self-evolving loop

"Self-evolving" here is not a model rewriting its rules. It is a loop with a fixed exit:

1. **A trap** is written into the track's `traps.md` the first time it costs time.
2. **It becomes a rule** in the policy file, labelled `prose`, when it recurs.
3. **It becomes a mechanism** (a hook, a gate or a lint rule, with a self-test and a test)
   when it recurs again. The prose line shrinks to the mechanism's name.

Around that loop, the harness keeps itself honest without anyone remembering to:

- **Ratchets that only tighten.** Waivers are a census that may fall and never rise
  (`carveouts.js`); a baseline never drops silently; skipped tests carry an expiry date.
- **Drift is announced at session start.** A changed skill, a branch running an old copy of the
  harness, a memory index that stopped being a pointer.
- **Docs flag themselves stale** when the code they describe moves.
- **Agent briefs learn from reviews.** A finding class that keeps recurring becomes a numbered
  check in the `review` agent's list.

[docs/methods/22](docs/methods/22-the-self-evolving-loop-and-test-expiry.md) has the details and
the limits.

## Install

There is no published package. Installing is copying. You need Node >= 20, git and a POSIX shell
(on Windows, the one Git provides).

```bash
git clone https://github.com/arunpaul-H/coding-agent-harness.git agent-harness
node agent-harness/bin/harness.js init --into <your-repo> --dry-run   # the plan; writes nothing
node agent-harness/bin/harness.js init --into <your-repo>
```

`init` detects your package manager, test command, docs folder and default branch, never
overwrites a file without `--force`, and copies no figure measured on another repo: your
baseline starts empty.

1. **Read `harness.config.json`.** It is the only place the harness learns about your project.
   Add your own checks to its `gates` array. With no config, every script stops.
2. **Run the gates**, after `git add` (the context gate reads tracked files only):
   `node scripts/harness/gates.js --check`. The first run is red, and should be: read the reason,
   declare the skips that are real with `--allow-skip <gate>=<n>`, then record the baseline with
   `--accept`.
3. **Commit** (a baseline change needs a subject starting `gates:`), run `harness doctor`, and put
   the same `--check` command in CI.
4. **More than one agent?** `node bin/harness.js worktree new <name> --doing "<what>"`, one
   folder each.

Full walk-through, including how to confirm the hooks fire:
[docs/methods/11](docs/methods/11-adopting-this-in-your-repo.md).

## Your stack

- **The harness is Node.** Your project need not be, but Node >= 20 must be on the machine and in CI.
- **Any language can be gated.** `init` detects Node, Go, Rust and Python test commands.
- **The blocking hooks are wired for few tools.** `harness init --tools <ids>` names the coding
  agents to wire. Every other tool gets the policy, the skills and a stated gap.
  `ran` means the tool was run here; `docs` means the row was read off the vendor's pages.
  Printed by `node scripts/harness/tools.js --list`, 2026-10-07:

  <!-- tools-list:start -->
  ```
  id              tier        evidence  enabled
  claude-code     full        ran       yes
  codex-cli       full        docs
  gemini-cli      full        docs
  antigravity     guard-only  docs
  cursor          full        docs
  kimi-code       guard-only  docs
  deepseek        inherits    docs
  github-copilot  backstop    docs
  windsurf        backstop    docs
  cline           backstop    docs
  aider           backstop    docs
  opencode        backstop    docs
  qwen-code       backstop    docs
  ```
  <!-- tools-list:end -->

- **What enforces each rule under your tools:** `node scripts/harness/tools.js --matrix`.
- **What works anywhere today:** `gates.js --check` in CI, and `harness init --git-hooks` for a
  pre-commit hygiene report and a pre-push gate run. A backstop after the work, not a deny.
- **Claude Code mods.** `.claude/plugins/harness` draws the gate verdict, open track and context
  above the prompt and adds `/gates`, `/track`, `/handoff`, `/close-phase` without a model turn;
  `.claude/plugins/harness-guard` routes every call, spawn and `@` mention through the same guards.
  Load them with `claude --plugin-dir .claude/plugins/harness --plugin-dir .claude/plugins/harness-guard`.
  They are additions: the settings hooks stay.

## What it does not do

- **A green gate does not prove the code is correct.** It proves the declared checks ran, none
  failed and none vanished. A project with few checks goes green easily.
- **Nobody has measured that it improves output.** There is no controlled run with the harness
  off. The token figures in the methods are single observations from one repo.
- **The guards match patterns.** A different spelling of the same action can get through. They
  stop accidents, not an attacker. A user-installed mod can approve a call a project hook refused.
- **The skill lock cannot cover what lives outside the repo:** plugin caches, user-level skills
  and MCP servers. It reports them as uncovered.
- **The context budget counts bytes of the files you declare.** Tool schemas and the system
  prompt are usually larger and are not counted.
- **The lints check shape, not quality.** An unfilled handoff template passes.
- **Much of the workflow is prose.** Round caps, the lane rules, the promotion loop and the
  decisions log are kept by the lead agent; the methods pages say which parts are code.
- **It is not an agent framework.** It orchestrates nothing and calls no model.

## Repo layout

```
bin/                     harness.js: init, doctor, gates, docs, reference, worktree, selftest
scripts/harness/         gate runner, config loader, lifecycle, docs, test and CI scripts, baselines
scripts/harness/guards/  the hook guards, the doc linter, the skill verifier
scripts/harness/ledger/  the opt-in agent-call ledger
.claude/                 hook wiring, four agent briefs, four skills, the status line, two mods
schema/                  the JSON schema for harness.config.json
templates/               starting files for AGENTS.md, CLAUDE.md, the routing doc, a track, a reference doc
docs/methods/            one page per mechanism: the failure, the mechanism, why, the cost and limits
docs/reference/          the enforced shapes: doc standard, routing, skill safety, branches
docs/tracks/             open work on this repo
tests/                   node:test; every script run as a real process in a throwaway repo
```

Start with [docs/methods/README.md](docs/methods/README.md): one question per row, one page per
answer.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Licence

MIT. See [LICENSE](LICENSE).
