---
id: method-16-the-agent-call-ledger
kind: reference
status: open
read_when: "asking what an agent actually did, turning the call ledger on, verifying or pruning it, or a row is missing from it"
paths: ["scripts/harness/ledger/**", "scripts/harness/hook.js", "harness.config.json"]
verify: "node scripts/harness/ledger/ledger.js --self-test && node scripts/harness/ledger/head.js --self-test && node scripts/harness/ledger/verify.js --self-test && node scripts/harness/ledger/prune.js --self-test"
last_verified: 2026-12-07
max_age_days: 90
---

# The agent-call ledger: an index of every call, chained, and signed from outside

## The failure

- **"What did the agent do?" answered from the agent's own account.** A summary is what the agent
  says it did. The transcript sits in the tool's own store, is easy to lose, and was never
  designed to be handed to someone who was not there.
- **A log that holds the input.** A record of every shell command and every file body is a second
  copy of every secret the agent touched, in a file that outlives the call and is read by people
  the call was never shown to.
- **A log the agent can write is a log the agent can rewrite.** A plain append-only file proves
  nothing against the identity that appends. Edit one line, or delete one whole day, and the file
  still looks like a log.
- **A quiet day that is a deleted day.** With nothing to chain days together, a missing file and
  an idle one read the same.
- **A recorder that fails closed.** A hook on the hot path that refuses the call when its disk is
  full turns its own fault into a stopped session, and the first remedy anyone reaches for is
  removing the hook.
- **Parallel sessions losing rows.** Several sessions in sibling working folders appended to
  per-folder files, or to one file with no lock, and the count of calls was a guess.

## The mechanism

`scripts/harness/ledger/`, wired as the FIRST pre-tool handler in `scripts/harness/hook.js`
([05](05-hooks-as-mechanism.md)), and OFF until `harness.config.json` says `ledger.enabled: true`.

| File | Does |
|---|---|
| `ledger.js` | the handler's disk half (`record`), `append`, and the chain walk (`verifyDir`) |
| `head.js` | prints the day's head; `--anchor` signs it with an ed25519 key and writes `anchors/<day>.json` |
| `verify.js` | re-walks the chain; `--anchors <dir>` also checks every signed head against the ledger |
| `prune.js` | drops old days behind a signed checkpoint, so a pruned ledger still verifies |

- **An index, not a copy.** A row is `{ v, seq, ts, actor, tool, input_sha256, input_len, prev, hash }`.
  The input is hashed and measured, never stored. The actor is `HARNESS_AGENT_ID`, else `session`.
- **Hash-chained.** `hash = sha256(prev + "\n" + the fields in one fixed order)`. A day's first
  `prev` is the last hash of the day before, so a removed day breaks the day after it. `seq`
  starts at 1 each day, so a removed row is a gap, named by line and seq.
- **First, and independent of the guards.** The handler is ahead of every guard and always
  allows, so a call a later guard refuses is already a row: the denied attempt is the row most
  worth having. It lists no `actions`, so a spawn and a tool no dialect knows are rows too.
- **Fail-open and silent.** A lock that times out, a disk that fails, a payload nobody can read:
  nothing is written, nothing is printed, nothing is denied, and the handlers after it still run.
  `record()` swallows every error, because a `gather()` that threw is read as a deny by the entry.
  The gap in `seq` is the evidence of the miss.
- **One ledger per checkout family.** The default directory is `<git common dir>/agent-ledger/`,
  outside every working tree, so a ledger file is never an untracked stray to the commit gate
  ([12](12-commit-hygiene.md)) and sibling worktrees append to the same chain under one lock.
  `ledger.dir` moves it; `HARNESS_LEDGER_DIR` overrides both and is what tests use.
- **A lock, not a queue.** One `O_EXCL` lock file, a stale break after ten seconds, a wait of up
  to eight. A holder starved of CPU can sit on it for seconds; waiting costs less than a lost row.
- **A signature from outside.** `head.js --anchor` signs `day, seq, head` under
  `HARNESS_LEDGER_ANCHOR_KEY` and sends nothing. Carrying the file where the agent cannot edit it
  is the operator's step. `verify.js --anchors` needs only `HARNESS_LEDGER_ANCHOR_PUBKEY`.
- **Pruning is signed too.** `prune.js --before <day>` writes `checkpoint.json` (the last pruned
  day, its head, row count), signed by the same key, then deletes by exact name. It refuses over a
  broken chain, an anchor that is not the day's final head, or a checkpoint the key did not sign.
- **Opt-in tracing.** `HARNESS_LEDGER_TRACE=<file>` appends one line per attempt (written, or why
  not). Unset, nothing is written beside the ledger.

## Why a mechanism and not a rule

- "Report what you ran" is the account the record is meant to check. A rule asks the thing being
  recorded to do the recording.
- "Do not log secrets" has no after-the-fact: the input is never written, so there is nothing to
  scrub, and the hash still lets a known command be matched to its row.
- A chain makes an edit visible and costs nothing at write time. A signature from a key the agent
  does not hold is what makes the visible edit unrepairable, which a chain alone cannot be.
- A recorder that can refuse will be removed the first time it refuses. One that cannot is still
  there in a year, and its gaps are findable.

## The cost and the limits

- **The chain proves only internal consistency.** Whoever can write the file can write a
  consistent chain. Without a signed anchor for the day in question a green walk is not a clean
  record; `verify.js` says `anchors NOT checked` on its last line when it did not look.
- **An anchor pins the day as it stood.** Rows appended after signing are outside it: anchor a
  day after it ends. The key must live where no agent session can read it.
- **It records only the calls the registration sends it.** The handler sees what the tool's
  pre-tool matcher names (the default registration in `.claude/settings.json` lists tools by
  name, so a tool outside that list is never a row; widen the matcher to `.*` to record all). A
  call made in a terminal, or by a tool with no pre-tool hook, is not a row either
  ([15](15-many-tools-one-policy.md)), and nothing says so but a quiet stretch.
- **It records that a call happened, not what it did.** The hash matches a known input to a row;
  it cannot say what an unknown one was. The record of effects is the tool's own logs and history.
- **No session id.** The neutral event the dialects hand a handler carries none, so a row names
  the actor only if `HARNESS_AGENT_ID` is set per agent.
- **A directory inside the working tree is a stray.** Set `ledger.dir` there and the commit gate
  will find it; put it outside, or in an ignored path.
- **Cost:** one config read per pre-tool call when off; when on, one `git` call for the directory,
  a lock, a tail read and an append. The pre-tool entry's own timeout bounds the lock wait.
