#!/usr/bin/env node
'use strict';

/*
 * ledger.js — the agent-call ledger: one hash-chained row per tool call an agent makes.
 *
 *   node scripts/harness/ledger/ledger.js --self-test
 *   library: record(event, ctx) · append(call, opts) · verifyDir(dir, opts) · headOf(dir, day)
 *            readDay(dir, day) · readCheckpoint(dir) · ledgerDir(o) · liveDir()
 *   CLIs beside it: head.js (the day's head, and its signed anchor), verify.js (re-walk the
 *   chain, check the anchors), prune.js (drop old days under a signed checkpoint).
 *
 * It is a handler of scripts/harness/hook.js, FIRST in the pre-tool list, and OPT-IN: it does
 * nothing until the config says `ledger.enabled: true`. Method: docs/methods/16-*.md.
 *
 * AN INDEX, NOT A COPY. A row names the call (tool, a SHA-256 of its input, who, when) and
 * chains to the row before it. It never holds the input: that would carry secret values, file
 * bodies and commands with keys, into a file that outlives the call.
 *
 * HASH-CHAINED. row.hash = sha256(prev + "\n" + the row's other fields in fixed order). The
 * day's first `prev` is the PREVIOUS day's last hash, so deleting a whole day breaks the chain.
 * A day's `seq` starts at 1.
 *
 * FAIL-OPEN AND SILENT, AS A RECORDER MUST BE. A lock that times out, a disk that fails, a
 * payload nobody can read: nothing is written, nothing is printed, and the call goes on. A hook
 * that blocked the session on its own record would be a worse fault than the gap, and a gap in
 * `seq` is itself the evidence of the missed call (verify names it). record() never throws,
 * never denies, never ends the process, and so can never stop the handlers after it.
 *
 * WRITTEN BY THE AGENT'S IDENTITY, SO IT CAN BE REWRITTEN BY IT. A chain proves only internal
 * consistency: whoever can write the file can write a consistent chain. What makes it evidence
 * is the day's head, signed under a key the agent does not hold and kept somewhere it cannot
 * edit (head.js --anchor), and checked by verify.js --anchors.
 *
 * ONE LEDGER PER CHECKOUT FAMILY, NOT PER WORKTREE. The default directory is
 * `<git common dir>/agent-ledger/`: outside every working tree, so a ledger file is never an
 * untracked stray to the commit gate, and parallel sessions in sibling worktrees append to the
 * same chain under one lock. HARNESS_LEDGER_DIR or `ledger.dir` moves it.
 *
 * The row records no session id: the neutral event the dialects hand a handler does not carry
 * one, and a field half the dialects leave empty is not evidence. WHO is HARNESS_AGENT_ID.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const GENESIS = '0'.repeat(64);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CHECKPOINT = 'checkpoint.json';
const LOCK_STALE_MS = 10000;
/* A holder starved of CPU by a busy box can sit on the lock for seconds. Waiting is cheap and a
   lost row is a gap in the chain; the entry's own hook timeout is far above this. */
const LOCK_WAIT_MS = 8000;
/* Windows answers an open of a lock whose release is still pending (or that a scanner holds)
   with EPERM/EBUSY/EACCES, not EEXIST: the same "someone has it". */
const HELD = process.platform === 'win32' ? ['EEXIST', 'EPERM', 'EBUSY', 'EACCES'] : ['EEXIST'];

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * The directory the ledger lives in: HARNESS_LEDGER_DIR, else the config's `ledger.dir`
 * (resolved against the checkout root), else `<git common dir>/agent-ledger`, else, outside any
 * git tree, `~/.agent-ledger`. `o`: { env, dir, root, cwd }.
 */
function ledgerDir(o) {
  const x = o || {};
  const e = x.env || process.env;
  if (e.HARNESS_LEDGER_DIR) return e.HARNESS_LEDGER_DIR;
  if (typeof x.dir === 'string' && x.dir) return path.resolve(x.root || process.cwd(), x.dir);
  try {
    const out = cp.execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: x.cwd || x.root || process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    if (out) return path.join(out, 'agent-ledger');
  } catch { /* not a git tree: fall through */ }
  return path.join(os.homedir(), '.agent-ledger');
}

/** The directory for a CLI run: the same answer the hook would give, config included. */
function liveDir() {
  let dir = null;
  let root = null;
  try {
    const C = require('../config.js');
    const cfg = C.load({ soft: true });
    root = C.ROOT;
    dir = cfg && cfg.ledger ? cfg.ledger.dir : null;
  } catch { /* the config is optional here: the git default answers */ }
  return ledgerDir({ dir, root });
}

/** The bytes that are hashed: the row's fields in one fixed order, so a re-ordered key cannot change a hash. */
const canonical = (r) => JSON.stringify([r.v, r.seq, r.ts, r.actor, r.tool, r.input_sha256, r.input_len]);
const hashRow = (prev, r) => sha256(prev + '\n' + canonical(r));

function sleep(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* busy fall-through */ } }

/* THE TRACE, OPT-IN: HARNESS_LEDGER_TRACE=<file> appends one JSON line per append (`ok`, with
   the ms it waited for the lock and the stale locks it broke, or the reason it wrote nothing),
   so a lost row says why. Unset it does nothing at all: no file, no stat. Never the input. */
function trace(env, fields) {
  const file = env && env.HARNESS_LEDGER_TRACE;
  if (!file) return;
  try { fs.appendFileSync(file, JSON.stringify(Object.assign({ at: new Date().toISOString(), pid: process.pid }, fields)) + '\n'); } catch { /* a trace never fails the hook */ }
}

/** An O_EXCL lock file with a stale break. → a release function, or null on timeout. `seen` is told how it went. */
function lock(dir, seen) {
  const p = path.join(dir, '.lock');
  const t0 = Date.now();
  const end = t0 + LOCK_WAIT_MS;
  const note = seen || {};
  note.stale = 0;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(p, 'wx'));
      note.waitedMs = Date.now() - t0;
      return () => { try { fs.unlinkSync(p); } catch { /* already gone */ } };
    } catch (err) {
      if (!err || HELD.indexOf(err.code) < 0) { note.why = 'lock-error:' + String((err && err.code) || 'unknown'); note.waitedMs = Date.now() - t0; return null; }
      try { if (Date.now() - fs.statSync(p).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(p); note.stale += 1; continue; } } catch { /* released, or delete-pending: fall through to the deadline and the sleep */ }
      if (Date.now() > end) { note.why = 'lock-timeout'; note.waitedMs = Date.now() - t0; return null; }
      sleep(15);
    }
  }
}

/** The last parseable row of a file, or null. Reads only the tail. */
function lastRow(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return null;
    const len = Math.min(size, 16384);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try { const r = JSON.parse(lines[i]); if (r && typeof r.hash === 'string') return r; } catch { /* torn line: step back */ }
    }
    return null;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

const days = (dir) => { try { return fs.readdirSync(dir).filter((f) => DAY_FILE.test(f)).map((f) => f.slice(0, 10)).sort(); } catch { return []; } };
const fileOf = (dir, day) => path.join(dir, day + '.jsonl');

/** The hash the day's first row chains to: the last row of the nearest earlier day, or the genesis. */
function previousHead(dir, day) {
  const earlier = days(dir).filter((d) => d < day);
  for (let i = earlier.length - 1; i >= 0; i--) { const r = lastRow(fileOf(dir, earlier[i])); if (r) return r.hash; }
  return GENESIS;
}

/**
 * Record one call: `call` is { tool, input } as the neutral event carries them. Never throws.
 * → the row written, or null (nothing written: the fail-open path). `opts`: { dir, env, now,
 * cwd, root, cfgDir }.
 */
function append(call, opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const seen = {};
  try {
    const c = call && typeof call === 'object' ? call : {};
    const now = o.now instanceof Date ? o.now : new Date();
    const ts = now.toISOString();
    const day = ts.slice(0, 10);
    const dir = o.dir || ledgerDir({ env, dir: o.cfgDir, root: o.root, cwd: o.cwd });
    fs.mkdirSync(dir, { recursive: true });
    const release = lock(dir, seen);
    if (!release) { trace(env, { event: 'dropped', why: seen.why, waitedMs: seen.waitedMs, staleBroken: seen.stale }); return null; }
    try {
      const file = fileOf(dir, day);
      const last = lastRow(file);
      const prev = last ? last.hash : previousHead(dir, day);
      const raw = c.input === undefined ? '' : JSON.stringify(c.input);
      const row = {
        v: 1,
        seq: last ? last.seq + 1 : 1,
        ts,
        actor: String(env.HARNESS_AGENT_ID || 'session'),
        tool: String(c.tool || ''),
        input_sha256: sha256(raw || ''),
        input_len: raw ? raw.length : 0,
        prev,
      };
      row.hash = hashRow(prev, row);
      fs.appendFileSync(file, JSON.stringify(row) + '\n');
      trace(env, { event: 'ok', seq: row.seq, waitedMs: seen.waitedMs, staleBroken: seen.stale });
      return row;
    } finally { release(); }
  } catch (err) {
    trace(env, { event: 'dropped', why: 'error:' + String((err && (err.code || err.name)) || 'unknown'), waitedMs: seen.waitedMs, staleBroken: seen.stale });
    return null;
  }
}

/**
 * The pre-tool handler's whole disk half, for hook.js. Never throws: whatever goes wrong comes
 * back as `{ recorded: false }`, because a gather() that threw would be a DENY there, and the
 * ledger must not refuse the call it exists to record. The config is read through ctx.cfg(),
 * which is soft: an unreadable config means disabled, not an error.
 */
function record(event, ctx) {
  try {
    const cfg = ctx && typeof ctx.cfg === 'function' ? ctx.cfg() : null;
    if (!cfg || !cfg.ledger || cfg.ledger.enabled !== true) return { recorded: false };
    const e = event && typeof event === 'object' ? event : {};
    // The git dir is the CHECKOUT's (ctx.root), never the tool's own cwd: that is wherever the
    // agent last cd-ed to, which may be another repo, or nowhere.
    const row = append({ tool: e.tool, input: e.input }, { cfgDir: cfg.ledger.dir, root: ctx.root, cwd: ctx.root });
    return { recorded: !!row };
  } catch { return { recorded: false }; }
}

/** The rows of one day, as { rows, bad } (bad: line numbers that did not parse). */
function readDay(dir, day) {
  const rows = [];
  const bad = [];
  let text = '';
  try { text = fs.readFileSync(fileOf(dir, day), 'utf8'); } catch { return { rows, bad }; }
  text.split('\n').forEach((line, i) => {
    if (!line) return;
    try { const r = JSON.parse(line); if (r && typeof r === 'object') { rows.push(Object.assign({ _line: i + 1 }, r)); return; } } catch { /* below */ }
    bad.push(i + 1);
  });
  return { rows, bad };
}

/** The head of one day: { day, seq, head } or null for a day with no rows. */
function headOf(dir, day) {
  const r = lastRow(fileOf(dir, day));
  return r ? { day, seq: r.seq, head: r.hash } : null;
}

/**
 * The pruning checkpoint (prune.js): → null (none), { bad: true } (a file that is not a
 * checkpoint), or the checkpoint { v, kind, through, seq, head, days, rows, prev, at, sig }.
 * Its shape only: the signature is checked by verify.js --anchors.
 */
function readCheckpoint(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, CHECKPOINT), 'utf8'); } catch (err) { return err && err.code === 'ENOENT' ? null : { bad: true }; }
  try {
    const c = JSON.parse(text);
    const ok = c && c.v === 1 && c.kind === 'checkpoint' && DAY.test(c.through) && Number.isInteger(c.seq) && c.seq >= 1
      && HEX64.test(c.head) && HEX64.test(c.prev) && typeof c.sig === 'string';
    return ok ? c : { bad: true };
  } catch { return { bad: true }; }
}

/**
 * Re-walk the chain. → { ok, days, rows, failures: [{ day, line, seq, why }], checkpoint, stale }.
 * `opts.day` limits the REPORT to one day but the walk still starts from the previous day's
 * recorded head, so a ledger with its older days removed fails there. A missing `seq`, a
 * changed field, a wrong `prev` and an unparseable line are each a failure with a line number.
 * A PRUNED LEDGER STARTS AT ITS CHECKPOINT: with checkpoint.json the walk starts from its `head`
 * and skips the days up to its `through` (a pruned day still on disk after an interrupted prune
 * is listed in `stale`, never walked). The checkpoint's signature is NOT checked here:
 * verify.js --anchors does that, as it does the daily anchors.
 */
function verifyDir(dir, opts) {
  const o = opts || {};
  const all = days(dir);
  const failures = [];
  let rows = 0;
  let walked = 0;
  let prevHash = GENESIS; // the hash the next row must chain to
  const ck = readCheckpoint(dir);
  const stale = [];
  if (ck && ck.bad) failures.push({ day: null, line: null, seq: null, why: CHECKPOINT + ' is not a ledger checkpoint' });
  else if (ck) prevHash = ck.head;
  for (const day of all) {
    if (ck && !ck.bad && day <= ck.through) { stale.push(day); continue; }
    const { rows: rs, bad } = readDay(dir, day);
    const inScope = !o.day || day === o.day;
    const fail = (line, seq, why) => { if (inScope) failures.push({ day, line, seq, why }); };
    bad.forEach((ln) => fail(ln, null, 'a line that is not a ledger row'));
    let expectSeq = 1;
    for (const r of rs) {
      const h = hashRow(typeof r.prev === 'string' ? r.prev : '', r);
      if (r.seq !== expectSeq) { fail(r._line, r.seq, 'seq ' + r.seq + ' where ' + expectSeq + ' was expected (a missing or inserted row)'); expectSeq = (typeof r.seq === 'number' ? r.seq : expectSeq) + 1; } else expectSeq++;
      if (r.prev !== prevHash) fail(r._line, r.seq, 'prev does not chain to the row before it (a deleted, inserted or re-ordered row, or a missing day)');
      if (r.hash !== h) fail(r._line, r.seq, 'hash does not match the row (the row was edited)');
      prevHash = typeof r.hash === 'string' ? r.hash : prevHash;
      if (inScope) rows++;
    }
    if (inScope) walked++;
  }
  return { ok: failures.length === 0, days: walked, rows, failures, checkpoint: ck && !ck.bad ? ck : null, stale };
}

/* ── self-test ──────────────────────────────────────────────────────────────── */

function selfTest() {
  let n = 0;
  const f = [];
  const eq = (label, got, want) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) f.push(label + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-self-'));
  const dirOf = (name) => path.join(tmp, name);
  const at = (iso) => ({ now: new Date(iso), env: {} });
  try {
    // where it lives: the env, then the config's key, then git
    eq('HARNESS_LEDGER_DIR wins', ledgerDir({ env: { HARNESS_LEDGER_DIR: '/x/y' }, dir: 'z' }), '/x/y');
    eq('a configured dir is resolved against the root', ledgerDir({ env: {}, dir: 'led', root: tmp }), path.resolve(tmp, 'led'));
    eq('an absolute configured dir stays', ledgerDir({ env: {}, dir: tmp, root: '/elsewhere' }), path.resolve(tmp));

    // a chain
    const d = dirOf('chain');
    const call = (k) => ({ tool: 'Bash', input: { command: 'echo ' + k } });
    const r1 = append(call(1), Object.assign({ dir: d }, at('2026-01-01T10:00:00Z')));
    const r2 = append(call(2), Object.assign({ dir: d }, at('2026-01-01T10:00:01Z')));
    eq('seq starts at 1 and counts', [r1.seq, r2.seq], [1, 2]);
    eq('the first row chains to the genesis, the next to it', [r1.prev, r2.prev], [GENESIS, r1.hash]);
    eq('an intact chain verifies', verifyDir(d).ok, true);
    eq('a row is an index: the input is hashed, never stored', fs.readFileSync(fileOf(d, '2026-01-01'), 'utf8').includes('echo'), false);
    eq('the hash covers the input', r1.input_sha256 === r2.input_sha256, false);
    eq('actor defaults to `session`', r1.actor, 'session');
    eq('actor is HARNESS_AGENT_ID when set', append(call(3), { dir: d, now: new Date('2026-01-01T10:00:02Z'), env: { HARNESS_AGENT_ID: 'w3' } }).actor, 'w3');

    // an edit, a deletion, an edit with its hash recomputed
    const file = fileOf(d, '2026-01-01');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const edited = JSON.parse(lines[1]); edited.tool = 'Read';
    fs.writeFileSync(file, [lines[0], JSON.stringify(edited), lines[2]].join('\n') + '\n');
    const bad = verifyDir(d);
    eq('an edited row fails, naming its line and seq', [bad.ok, bad.failures[0].line, bad.failures[0].seq, /edited/.test(bad.failures[0].why)], [false, 2, 2, true]);
    fs.writeFileSync(file, [lines[0], lines[2]].join('\n') + '\n');
    eq('a deleted row fails as a seq gap', verifyDir(d).failures.some((x) => /seq 3 where 2/.test(x.why)), true);
    edited.hash = hashRow(edited.prev, edited);
    fs.writeFileSync(file, [lines[0], JSON.stringify(edited), lines[2]].join('\n') + '\n');
    eq('an edit with its own hash recomputed still breaks the NEXT row', verifyDir(d).failures[0].seq, 3);

    // the chain crosses days
    const x = dirOf('days');
    append(call(1), Object.assign({ dir: x }, at('2026-01-01T10:00:00Z')));
    const nextDay = append(call(2), Object.assign({ dir: x }, at('2026-01-02T10:00:00Z')));
    append(call(3), Object.assign({ dir: x }, at('2026-01-03T10:00:00Z')));
    eq('a new day starts at seq 1 and chains to the day before', [nextDay.seq, nextDay.prev === headOf(x, '2026-01-01').head], [1, true]);
    fs.unlinkSync(fileOf(x, '2026-01-02'));
    eq('a removed day fails at the day after it', [verifyDir(x).ok, verifyDir(x).failures[0].day], [false, '2026-01-03']);

    // fail-open: nothing thrown, nothing written
    const blocker = path.join(tmp, 'a-file-not-a-dir');
    fs.writeFileSync(blocker, 'x');
    eq('an unwritable directory is null, not a throw', append(call(1), { dir: path.join(blocker, 'sub'), env: {} }), null);
    eq('a call that is not an object is still a row, never a throw', typeof append(null, Object.assign({ dir: dirOf('nul') }, at('2026-01-01T10:00:00Z'))).hash, 'string');

    // the handler half
    const root = dirOf('root');
    fs.mkdirSync(root);
    const ev = { tool: 'Bash', input: { command: 'ls' }, cwd: root };
    const env0 = process.env.HARNESS_LEDGER_DIR;
    process.env.HARNESS_LEDGER_DIR = dirOf('hook');
    try {
      eq('record(): no config is disabled', record(ev, { cfg: () => null, root }), { recorded: false });
      eq('record(): a config with no ledger section is disabled', record(ev, { cfg: () => ({}), root }), { recorded: false });
      eq('record(): enabled false writes nothing', [record(ev, { cfg: () => ({ ledger: { enabled: false } }), root }), fs.existsSync(dirOf('hook'))], [{ recorded: false }, false]);
      eq('record(): enabled true writes a row', [record(ev, { cfg: () => ({ ledger: { enabled: true } }), root }), days(dirOf('hook')).length], [{ recorded: true }, 1]);
      eq('record(): a ctx whose cfg() throws is swallowed', record(ev, { cfg: () => { throw new Error('x'); }, root }), { recorded: false });
      eq('record(): no ctx at all is swallowed', record(ev, undefined), { recorded: false });
    } finally {
      if (env0 === undefined) delete process.env.HARNESS_LEDGER_DIR; else process.env.HARNESS_LEDGER_DIR = env0;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  for (const m of f) console.log('  x ' + m);
  console.log(f.length ? 'FAIL — ledger.js self-test: ' + f.length + ' of ' + n + ' assertion(s)' : 'PASS — ledger.js self-test (' + n + ' checks)');
  return f.length ? 1 : 0;
}

module.exports = { record, append, readDay, headOf, verifyDir, readCheckpoint, ledgerDir, liveDir, hashRow, canonical, previousHead, days, GENESIS, DAY, CHECKPOINT };

if (require.main === module) {
  if (process.argv.slice(2).includes('--self-test')) process.exit(selfTest());
  process.stdout.write('ledger.js: the agent-call ledger, a pre-tool handler of scripts/harness/hook.js. Run it with --self-test.\n'
    + 'Beside it: head.js (the day head, --anchor), verify.js (re-walk, --anchors), prune.js (--before).\n');
}
