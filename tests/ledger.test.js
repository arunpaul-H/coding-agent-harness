'use strict';
/* ============================================================
   ledger.test.js — the agent-call ledger, driven as a process.

   Two halves. THE ENTRY: scripts/harness/hook.js is started with a real payload on stdin in a
   throwaway root whose config turns the ledger on, and what lands on disk, on stdout and in the
   exit code is read back: a row per call, a deny that is still a deny and still a row, silence
   and exit 0 when the disk fails. THE TOOLS: head.js, verify.js and prune.js against ledgers
   built by hand, with every refusal checked to leave the ledger as it was.

   Temp directories only: HARNESS_LEDGER_DIR is always set, so no real ledger is ever resolved.
   No network, no clock but the ones passed in.

   NO GUARDED FILENAME IS SPELLED IN THIS FILE (see tests/guards.test.js): it is assembled.

   Run:  node --test tests/ledger.test.js
   ============================================================ */
const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const REPO = path.join(__dirname, '..');
const HOOK = path.join(REPO, 'scripts', 'harness', 'hook.js');
const L = path.join(REPO, 'scripts', 'harness', 'ledger');
const ledger = require(path.join(L, 'ledger.js'));
const head = require(path.join(L, 'head.js'));
const verify = require(path.join(L, 'verify.js'));
const P = require(path.join(L, 'prune.js'));
const CONFIG = require(path.join(REPO, 'scripts', 'harness', 'config.js'));

const DOTENV = '.' + 'env';
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (tag) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-' + (tag || 't') + '-'))); made.push(d); return d; };

function cleanEnv(extra) {
  const env = Object.assign({}, process.env);
  for (const k of ['NODE_TEST_CONTEXT', 'CLAUDE_PROJECT_DIR', 'BRANCH_SYNC_REF', 'HARNESS_LEDGER_DIR', 'HARNESS_LEDGER_TRACE', 'HARNESS_AGENT_ID',
    'HARNESS_LEDGER_ANCHOR_KEY', 'HARNESS_LEDGER_ANCHOR_PUBKEY']) delete env[k];
  return Object.assign(env, extra || {});
}
const keys = () => {
  const k = crypto.generateKeyPairSync('ed25519');
  return { priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), pub: k.publicKey.export({ type: 'spki', format: 'pem' }) };
};
const today = () => new Date().toISOString().slice(0, 10);
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
const rowsOf = (dir) => ledger.days(dir).flatMap((d) => lines(path.join(dir, d + '.jsonl')).map((l) => JSON.parse(l)));

/** A throwaway checkout whose config sets the `ledger` section as given (or omits it). */
function sandbox(section) {
  const root = tmp('root');
  const cfg = { project: { name: 'fixture' }, gates: [{ name: 'hygiene', command: 'node -v' }] };
  if (section !== undefined) cfg.ledger = section;
  fs.writeFileSync(path.join(root, 'harness.config.json'), JSON.stringify(cfg, null, 2) + '\n');
  return root;
}
const payload = (tool, input) => JSON.stringify({ session_id: 's1', cwd: '/repo', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'u1' });
const entry = (root, stdin, env) => cp.spawnSync(process.execPath, [HOOK, '--tool', 'claude-code', '--event', 'pre-tool'],
  { cwd: root, input: stdin, encoding: 'utf8', env: cleanEnv(Object.assign({ CLAUDE_PROJECT_DIR: root }, env || {})) });
const tool = (script, args, env) => cp.spawnSync(process.execPath, [path.join(L, script)].concat(args || []),
  { encoding: 'utf8', env: cleanEnv(env) });

/* ============================================================ the entry */

describe('the hook entry writes the ledger', () => {
  test('one chained row per call, silence on stdout, exit 0, and the actor from HARNESS_AGENT_ID', () => {
    const root = sandbox({ enabled: true });
    const dir = tmp('dir');
    const calls = [['Bash', { command: 'echo 1' }], ['Read', { file_path: 'README.md' }], ['Grep', { pattern: 'x', path: '.' }], ['Glob', { pattern: '*.md' }], ['Write', { file_path: 'notes.txt', content: 'x' }]];
    for (const [t, input] of calls) {
      const r = entry(root, payload(t, input), { HARNESS_LEDGER_DIR: dir, HARNESS_AGENT_ID: 'w3' });
      assert.strictEqual(r.status, 0, t + ': ' + r.stdout + r.stderr);
      assert.strictEqual(r.stdout, '', t + ' said something');
    }
    const rows = rowsOf(dir);
    assert.deepStrictEqual(rows.map((r) => r.tool), calls.map((c) => c[0]));
    assert.deepStrictEqual(rows.map((r) => r.seq), [1, 2, 3, 4, 5]);
    assert.strictEqual(rows[0].prev, ledger.GENESIS);
    assert.strictEqual(rows[1].prev, rows[0].hash);
    assert.strictEqual(rows[0].actor, 'w3');
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
    const cli = tool('verify.js', ['--dir', dir]);
    assert.strictEqual(cli.status, 0, cli.stdout);
    assert.match(cli.stdout, /^OK: 5 rows over 1 day.*anchors NOT checked/m);
  });

  test('a row is an index: the input is hashed, never stored', () => {
    const root = sandbox({ enabled: true });
    const dir = tmp('dir');
    entry(root, payload('Bash', { command: 'curl -H "Authorization: sk-live-SECRET123"' }), { HARNESS_LEDGER_DIR: dir });
    const text = fs.readFileSync(path.join(dir, today() + '.jsonl'), 'utf8');
    assert.strictEqual(text.includes('SECRET123'), false);
    assert.strictEqual(text.includes('curl'), false);
    assert.strictEqual(JSON.parse(text).input_len, JSON.stringify({ command: 'curl -H "Authorization: sk-live-SECRET123"' }).length);
  });

  test('it is OFF unless the config turns it on: no section, enabled false, nothing written, nothing created', () => {
    for (const section of [undefined, { enabled: false }, {}]) {
      const root = sandbox(section);
      const dir = path.join(tmp('dir'), 'not-yet');
      const r = entry(root, payload('Bash', { command: 'echo 1' }), { HARNESS_LEDGER_DIR: dir });
      assert.strictEqual(r.status, 0);
      assert.strictEqual(r.stdout, '');
      assert.strictEqual(fs.existsSync(dir), false, JSON.stringify(section) + ' created the ledger');
    }
  });

  test('a call a LATER guard denies is recorded, and is still denied (exit 2)', () => {
    const root = sandbox({ enabled: true });
    const dir = tmp('dir');
    const r = entry(root, payload('Read', { file_path: DOTENV }), { HARNESS_LEDGER_DIR: dir });
    assert.strictEqual(r.status, 2, 'the deny must stand: ' + r.stdout + r.stderr);
    assert.match(r.stdout, /deny/);
    const rows = rowsOf(dir);
    assert.deepStrictEqual(rows.map((x) => [x.seq, x.tool]), [[1, 'Read']]);
  });

  test('an opaque call (a server tool no dialect knows) is a row too, and its ask stands', () => {
    const root = sandbox({ enabled: true });
    const dir = tmp('dir');
    const r = entry(root, payload('mcp__srv__lookup', { query: 'select 1' }), { HARNESS_LEDGER_DIR: dir });
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /ask/);
    assert.deepStrictEqual(rowsOf(dir).map((x) => x.tool), ['mcp__srv__lookup']);
  });

  test('an unwritable ledger directory is silence and exit 0: the call goes on', () => {
    const root = sandbox({ enabled: true });
    const file = path.join(tmp('blocker'), 'a-file-not-a-dir');
    fs.writeFileSync(file, 'x');
    const traceFile = path.join(tmp('trace'), 'trace.jsonl');
    const r = entry(root, payload('Bash', { command: 'echo 1' }), { HARNESS_LEDGER_DIR: path.join(file, 'sub'), HARNESS_LEDGER_TRACE: traceFile });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout, '');
    assert.strictEqual(r.stderr, '');
    const t = lines(traceFile).map((l) => JSON.parse(l));
    assert.strictEqual(t.length, 1);
    assert.strictEqual(t[0].event, 'dropped');
    assert.match(t[0].why, /^error:/, 'a dropped append says why');
  });

  test('a config the loader rejects turns the ledger off for that call and denies nothing of its own', () => {
    const root = tmp('root');
    fs.writeFileSync(path.join(root, 'harness.config.json'), '{ "project": }');
    const dir = tmp('dir');
    const r = entry(root, payload('Bash', { command: 'echo 1' }), { HARNESS_LEDGER_DIR: dir });
    assert.deepStrictEqual(ledger.days(dir), [], 'nothing is recorded under a config nobody could read');
    // whatever the guards then say, it is theirs: the ledger added no refusal and printed nothing of its own
    assert.doesNotMatch(r.stderr + r.stdout, /ledger/i);
  });

  test('the directory: HARNESS_LEDGER_DIR beats ledger.dir, ledger.dir is read against the root, and the default is the git common dir', () => {
    const viaEnv = sandbox({ enabled: true, dir: 'configured' });
    const envDir = tmp('dir');
    entry(viaEnv, payload('Bash', { command: 'echo 1' }), { HARNESS_LEDGER_DIR: envDir });
    assert.strictEqual(ledger.days(envDir).length, 1);
    assert.strictEqual(fs.existsSync(path.join(viaEnv, 'configured')), false);

    const viaCfg = sandbox({ enabled: true, dir: 'configured' });
    assert.strictEqual(entry(viaCfg, payload('Bash', { command: 'echo 1' })).status, 0);
    assert.strictEqual(ledger.days(path.join(viaCfg, 'configured')).length, 1);

    const viaGit = sandbox({ enabled: true });
    assert.strictEqual(cp.spawnSync('git', ['init', '-q'], { cwd: viaGit, env: cleanEnv() }).status, 0);
    assert.strictEqual(entry(viaGit, payload('Bash', { command: 'echo 1' })).status, 0);
    assert.strictEqual(ledger.days(path.join(viaGit, '.git', 'agent-ledger')).length, 1, 'outside the working tree, inside the git dir');
  });

  /** Eight entry processes at once into `dir`, each traced → { byDay, trace }. */
  async function eightAtOnce(root, dir) {
    const traceFile = path.join(tmp('trace'), 'trace.jsonl');
    await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise((resolve) => {
      const p = cp.spawn(process.execPath, [HOOK, '--tool', 'claude-code', '--event', 'pre-tool'],
        { cwd: root, env: cleanEnv({ CLAUDE_PROJECT_DIR: root, HARNESS_LEDGER_DIR: dir, HARNESS_LEDGER_TRACE: traceFile }) });
      p.on('close', resolve);
      p.stdin.end(payload('Bash', { command: 'echo ' + i }));
    })));
    // EVERY day file: eight appends that straddle UTC midnight are two days of 1..n, not one lost row.
    const byDay = ledger.days(dir).map((d) => lines(path.join(dir, d + '.jsonl')).map((l) => JSON.parse(l)));
    let trace = [];
    try { trace = lines(traceFile).map((l) => JSON.parse(l)); } catch { /* no trace written */ }
    return { byDay, trace };
  }

  test('eight sessions appending at once leave seq 1..n per day, eight in all, and an intact chain', async () => {
    const root = sandbox({ enabled: true });
    const dir = tmp('dir');
    const got = await eightAtOnce(root, dir);
    const why = '\n' + JSON.stringify(got.trace, null, 1); // a lost row says why: timeout, error, or a stale lock broken under a live holder
    assert.strictEqual(got.byDay.reduce((n, rows) => n + rows.length, 0), 8, 'rows lost' + why);
    for (const rows of got.byDay) assert.deepStrictEqual(rows.map((r) => r.seq), rows.map((_, k) => k + 1), 'a gap or a repeat in seq' + why);
    assert.strictEqual(ledger.verifyDir(dir).ok, true, why);
    assert.deepStrictEqual(got.trace.map((t) => t.event), Array(8).fill('ok'), why);
  });

  test('the trace is opt-in: with HARNESS_LEDGER_TRACE unset nothing is written beside the ledger', () => {
    const root = sandbox({ enabled: true });
    const dir = tmp('dir');
    assert.strictEqual(entry(root, payload('Bash', { command: 'echo 1' }), { HARNESS_LEDGER_DIR: dir }).status, 0);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), [today() + '.jsonl']);
  });
});

describe('the library never throws, and never stops a handler', () => {
  test('append(): whatever it is handed, a row or null, never an exception', () => {
    const dir = tmp('dir');
    for (const bad of [undefined, null, 'text', 7, [], { tool: { not: 'a string' }, input: 'x' }]) {
      let row;
      assert.doesNotThrow(() => { row = ledger.append(bad, { dir, env: {} }); });
      assert.ok(row === null || typeof row.hash === 'string');
    }
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
  });

  test('record(): every failure comes back as { recorded: false }, because a throw from gather() would be a deny', () => {
    const ev = { tool: 'Bash', input: { command: 'ls' } };
    for (const ctx of [undefined, null, {}, { cfg: () => null }, { cfg: () => { throw new Error('config'); } }, { cfg: () => ({ ledger: { enabled: 'true' } }) }]) {
      assert.deepStrictEqual(ledger.record(ev, ctx), { recorded: false });
    }
    assert.deepStrictEqual(ledger.record(undefined, { cfg: () => ({ ledger: { enabled: false } }) }), { recorded: false });
  });
});

describe('the config seam', () => {
  test('the ledger is off by default, and the loader and the schema agree on its keys', () => {
    assert.deepStrictEqual(CONFIG.DEFAULTS.ledger, { enabled: false, dir: null });
    assert.ok(CONFIG.TOP_LEVEL.includes('ledger'));
    const schema = JSON.parse(fs.readFileSync(path.join(REPO, 'schema', 'harness.config.schema.json'), 'utf8'));
    assert.strictEqual(schema.properties.ledger.additionalProperties, false);
    assert.deepStrictEqual(Object.keys(schema.properties.ledger.properties).sort(), CONFIG.LEDGER_KEYS.slice().sort());
    assert.strictEqual(schema.properties.ledger.properties.enabled.default, CONFIG.DEFAULTS.ledger.enabled);
    assert.strictEqual(schema.properties.ledger.properties.dir.default, CONFIG.DEFAULTS.ledger.dir);
  });

  test('this repo\'s own config states the section, and leaves it off', () => {
    const cfg = CONFIG.load({ root: REPO, fresh: true });
    assert.strictEqual(cfg.ledger.enabled, false);
  });
});

/* ============================================================ the chain */

describe('verify', () => {
  const fill = (dir, n, toolName) => { for (let i = 0; i < n; i++) ledger.append({ tool: toolName || 'Bash', input: { i } }, { dir, env: {} }); };

  test('FAILS on a tampered row, names its line and seq, and the CLI exits 1', () => {
    const dir = tmp('dir');
    fill(dir, 4);
    const f = path.join(dir, today() + '.jsonl');
    const ls = lines(f);
    const r2 = JSON.parse(ls[1]);
    r2.tool = 'Read'; // the agent rewrites what it did
    ls[1] = JSON.stringify(r2);
    fs.writeFileSync(f, ls.join('\n') + '\n');
    const v = ledger.verifyDir(dir);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.failures.length, 1);
    assert.deepStrictEqual([v.failures[0].seq, v.failures[0].line], [2, 2]);
    assert.match(v.failures[0].why, /edited/);
    const cli = tool('verify.js', ['--dir', dir]);
    assert.strictEqual(cli.status, 1);
    assert.match(cli.stdout, /CHAIN .* line 2 seq 2/);
    assert.match(cli.stdout, /FAIL/);
  });

  test('FAILS on a deleted row and on an edit whose hash was recomputed to hide it', () => {
    const dir = tmp('dir');
    fill(dir, 4);
    const f = path.join(dir, today() + '.jsonl');
    const ls = lines(f);
    fs.writeFileSync(f, [ls[0], ls[2], ls[3]].join('\n') + '\n');
    assert.ok(ledger.verifyDir(dir).failures.some((x) => /seq 3 where 2/.test(x.why)));
    fs.writeFileSync(f, ls.join('\n') + '\n');
    const r1 = JSON.parse(ls[1]);
    r1.tool = 'Read';
    r1.hash = ledger.hashRow(r1.prev, r1); // a careful rewrite: its own hash is right now
    ls[1] = JSON.stringify(r1);
    fs.writeFileSync(f, ls.join('\n') + '\n');
    const hidden = ledger.verifyDir(dir);
    assert.strictEqual(hidden.ok, false);
    assert.strictEqual(hidden.failures[0].seq, 3, 'the row after the rewrite no longer chains to it');
  });

  test('the chain crosses days: the next day chains to the last row of the one before, and a removed day fails', () => {
    const dir = tmp('dir');
    const d1 = new Date('2026-11-18T10:00:00Z'); const d2 = new Date('2026-11-19T09:00:00Z'); const d3 = new Date('2026-11-20T09:00:00Z');
    ledger.append({ tool: 'Bash', input: { a: 1 } }, { dir, now: d1, env: {} });
    ledger.append({ tool: 'Bash', input: { a: 2 } }, { dir, now: d1, env: {} });
    const second = ledger.append({ tool: 'Edit', input: { a: 3 } }, { dir, now: d2, env: {} });
    ledger.append({ tool: 'Edit', input: { a: 4 } }, { dir, now: d3, env: {} });
    assert.strictEqual(second.seq, 1);
    assert.strictEqual(second.prev, ledger.headOf(dir, '2026-11-18').head);
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
    fs.unlinkSync(path.join(dir, '2026-11-19.jsonl'));
    const v = ledger.verifyDir(dir);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.failures[0].day, '2026-11-20');
  });
});

describe('the anchor', () => {
  test('--anchor refuses without its key and writes nothing', () => {
    const dir = tmp('dir');
    ledger.append({ tool: 'Bash', input: {} }, { dir, env: {} });
    const noKey = tool('head.js', ['--anchor', '--dir', dir], { HARNESS_LEDGER_ANCHOR_KEY: '' });
    assert.strictEqual(noKey.status, 2);
    assert.match(noKey.stderr, /NO_KEY/);
    assert.strictEqual(fs.existsSync(path.join(dir, 'anchors')), false);
    assert.strictEqual(head.anchor(dir, today(), { HARNESS_LEDGER_ANCHOR_KEY: 'not a key' }).code, 'BAD_KEY');
    assert.strictEqual(head.anchor(dir, '1999-01-01', { HARNESS_LEDGER_ANCHOR_KEY: keys().priv }).code, 'NO_ROWS');
  });

  test('the head prints with no key; the anchor is signed and verifies under the public key alone', () => {
    const dir = tmp('dir');
    for (let i = 0; i < 3; i++) ledger.append({ tool: 'Bash', input: { i } }, { dir, env: {} });
    const h = tool('head.js', ['--dir', dir]);
    assert.strictEqual(h.status, 0);
    assert.strictEqual(JSON.parse(h.stdout).seq, 3);
    const k = keys();
    const a = tool('head.js', ['--anchor', '--dir', dir], { HARNESS_LEDGER_ANCHOR_KEY: k.priv.replace(/\n/g, '\\n') });
    assert.strictEqual(a.status, 0, a.stderr);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'anchors')), [today() + '.json'], 'one file, and nothing is sent anywhere');
    const ok = tool('verify.js', ['--dir', dir, '--anchors', path.join(dir, 'anchors')], { HARNESS_LEDGER_ANCHOR_PUBKEY: k.pub });
    assert.strictEqual(ok.status, 0, ok.stdout);
    assert.match(ok.stdout, /1 anchor\(s\) checked/);
    const noPub = tool('verify.js', ['--dir', dir, '--anchors', path.join(dir, 'anchors')]);
    assert.strictEqual(noPub.status, 2);
  });

  test('a ledger rewritten end to end passes the chain walk and FAILS the anchor; so does one cut short, and a forged signature', () => {
    const dir = tmp('dir');
    const add = (n, toolName) => ledger.append({ tool: toolName || 'Bash', input: { n } }, { dir, env: {} });
    [0, 1, 2, 3].forEach((n) => add(n));
    const k = keys();
    assert.strictEqual(head.anchor(dir, today(), { HARNESS_LEDGER_ANCHOR_KEY: k.priv }).ok, true);
    const anchors = path.join(dir, 'anchors');
    assert.strictEqual(verify.verifyAnchors(dir, anchors, k.pub).ok, true);

    const f = path.join(dir, today() + '.jsonl');
    const original = fs.readFileSync(f, 'utf8');
    fs.unlinkSync(f);
    [0, 1, 3, 4].forEach((n) => add(n, n === 1 ? 'Read' : 'Bash')); // the agent rebuilds the day, hiding its third call
    assert.strictEqual(ledger.verifyDir(dir).ok, true, 'the chain alone cannot see it');
    const rewritten = verify.verifyAnchors(dir, anchors, k.pub);
    assert.strictEqual(rewritten.ok, false);
    assert.match(rewritten.failures[0].why, /different head/);

    fs.writeFileSync(f, original.split('\n').filter(Boolean).slice(0, 2).join('\n') + '\n');
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
    const cut = verify.verifyAnchors(dir, anchors, k.pub);
    assert.strictEqual(cut.ok, false);
    assert.match(cut.failures[0].why, /rows were cut/);

    fs.writeFileSync(f, original);
    assert.strictEqual(verify.verifyAnchors(dir, anchors, keys().pub).ok, false, 'signed by another key');
  });
});

/* ============================================================ pruning */

describe('prune', () => {
  const DAYS = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'];
  const K = keys();
  const ENV = { HARNESS_LEDGER_ANCHOR_KEY: K.priv };

  /** A temp ledger with two rows on each of DAYS. */
  function build() {
    const dir = tmp('prune');
    DAYS.forEach((d, i) => [0, 1].forEach((n) => {
      assert.ok(ledger.append({ tool: 'Bash', input: { i, n } }, { dir, now: new Date(d + 'T1' + n + ':00:00Z'), env: {} }), 'a row was written');
    }));
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
    return dir;
  }
  const present = (dir) => ledger.days(dir);
  const editLine = (file, n, fn) => {
    const ls = fs.readFileSync(file, 'utf8').split('\n');
    ls[n] = JSON.stringify(fn(JSON.parse(ls[n])));
    fs.writeFileSync(file, ls.join('\n'));
  };

  test('without a checkpoint, removing old days breaks verify at the oldest kept day (the gap this closes)', () => {
    const dir = build();
    fs.unlinkSync(path.join(dir, '2026-01-01.jsonl'));
    fs.unlinkSync(path.join(dir, '2026-01-02.jsonl'));
    const v = ledger.verifyDir(dir);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.failures[0].day, '2026-01-03');
    assert.match(v.failures[0].why, /prev does not chain/);
  });

  test('prune writes a signed checkpoint, deletes only the pruned day files, and verify starts at the checkpoint', () => {
    const dir = build();
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(dir, '2026-01-01.jsonl.bak'), 'x');
    const h2 = ledger.headOf(dir, '2026-01-02');
    const r = P.prune(dir, '2026-01-03', ENV, { now: new Date('2026-01-05T00:00:00Z') });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(r.deleted, ['2026-01-01', '2026-01-02']);
    assert.deepStrictEqual(present(dir), ['2026-01-03', '2026-01-04']);
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')) && fs.existsSync(path.join(dir, '2026-01-01.jsonl.bak')), 'nothing but <day>.jsonl is deleted');
    const c = ledger.readCheckpoint(dir);
    assert.deepStrictEqual([c.through, c.seq, c.head, c.days, c.rows, c.prev], ['2026-01-02', 2, h2.head, 2, 4, ledger.GENESIS]);
    assert.strictEqual(P.checkpointSignatureOk(c, K.pub), true);
    assert.strictEqual(P.checkpointSignatureOk(c, keys().pub), false, 'another key does not verify it');
    const v = ledger.verifyDir(dir);
    assert.strictEqual(v.ok, true, JSON.stringify(v.failures));
    assert.deepStrictEqual([v.days, v.rows, v.stale], [2, 4, []]);
    // the hook keeps chaining after a prune: a new day's first row follows the last kept day
    ledger.append({ tool: 'Read' }, { dir, now: new Date('2026-01-05T09:00:00Z'), env: {} });
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
    // the CLI says where the walk started, and whether the checkpoint's signature was checked
    const plain = tool('verify.js', ['--dir', dir]);
    assert.strictEqual(plain.status, 0, plain.stdout + plain.stderr);
    assert.match(plain.stdout, /from the checkpoint through 2026-01-02 \(NOT signature-checked\)/);
    const signed = tool('verify.js', ['--dir', dir, '--anchors', tmp('anchors')], { HARNESS_LEDGER_ANCHOR_PUBKEY: K.pub });
    assert.strictEqual(signed.status, 0, signed.stdout + signed.stderr);
    assert.match(signed.stdout, /^OK: .*from the checkpoint through 2026-01-02, 0 anchor\(s\) checked/m);
  });

  test('forced red: a tampered checkpoint, a checkpoint under another key, an edited kept row and an anchor the checkpoint disagrees with all fail', () => {
    // the checkpoint's head edited: the first kept row no longer chains
    const a = build();
    assert.strictEqual(P.prune(a, '2026-01-03', ENV).ok, true);
    const file = path.join(a, ledger.CHECKPOINT);
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(Object.assign({}, c, { head: 'f'.repeat(64) })));
    const v = ledger.verifyDir(a);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.failures[0].day, '2026-01-03');
    // a checkpoint that is not one
    fs.writeFileSync(file, '{ "kind": "checkpoint" }');
    assert.match(ledger.verifyDir(a).failures[0].why, /is not a ledger checkpoint/);
    // a checkpoint consistent with the chain but signed by another key: verify --anchors fails it
    const b = build();
    assert.strictEqual(P.prune(b, '2026-01-03', { HARNESS_LEDGER_ANCHOR_KEY: keys().priv }).ok, true);
    assert.strictEqual(ledger.verifyDir(b).ok, true, 'the chain alone cannot tell');
    const r = tool('verify.js', ['--dir', b, '--anchors', tmp('anchors')], { HARNESS_LEDGER_ANCHOR_PUBKEY: K.pub });
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /CHECKPOINT through 2026-01-02: the signature does not verify/);
    // a kept row edited after the prune
    const d = build();
    assert.strictEqual(P.prune(d, '2026-01-03', ENV).ok, true);
    editLine(path.join(d, '2026-01-04.jsonl'), 0, (row) => Object.assign(row, { tool: 'Write' }));
    assert.match(ledger.verifyDir(d).failures.map((x) => x.why).join('\n'), /the row was edited/);
    // a signed anchor for the last pruned day that the checkpoint does not hold
    const e = build();
    const anchorDir = tmp('anchors');
    const an = head.anchor(e, '2026-01-02', ENV);
    assert.strictEqual(an.ok, true);
    assert.strictEqual(P.prune(e, '2026-01-03', ENV).ok, true);
    fs.writeFileSync(path.join(anchorDir, '2026-01-02.json'), JSON.stringify(an.anchor));
    const good = tool('verify.js', ['--dir', e, '--anchors', anchorDir], { HARNESS_LEDGER_ANCHOR_PUBKEY: K.pub });
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /1 anchor\(s\) checked/);
    const cf = path.join(e, ledger.CHECKPOINT);
    const forged = Object.assign({}, JSON.parse(fs.readFileSync(cf, 'utf8')), { seq: 1 });
    forged.sig = crypto.sign(null, Buffer.from(P.payload(forged)), crypto.createPrivateKey(K.priv)).toString('base64');
    fs.writeFileSync(cf, JSON.stringify(forged));
    const bad = tool('verify.js', ['--dir', e, '--anchors', anchorDir], { HARNESS_LEDGER_ANCHOR_PUBKEY: K.pub });
    assert.strictEqual(bad.status, 1);
    assert.match(bad.stdout, /ANCHOR 2026-01-02 seq 2: the checkpoint does not hold the head the anchor signed/);
  });

  test('every refusal leaves the ledger as it was', () => {
    const dir = build();
    const before = present(dir);
    const refused = (env, day, code) => {
      const r = P.prune(dir, day, env);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, code, r.message);
      assert.deepStrictEqual(present(dir), before, code + ' deleted nothing');
      assert.strictEqual(fs.existsSync(path.join(dir, ledger.CHECKPOINT)), false, code + ' wrote no checkpoint');
    };
    refused({}, '2026-01-03', 'NO_KEY');
    refused({ HARNESS_LEDGER_ANCHOR_KEY: 'not a key' }, '2026-01-03', 'BAD_KEY');
    refused(ENV, '03/01/2026', 'BAD_DAY');
    refused(ENV, '2026-01-01', 'NOTHING');
    refused(ENV, '2026-02-01', 'NO_KEPT_DAY');
    // an anchor for the last pruned day that the ledger does not match
    const anchorOf = path.join(dir, 'anchors');
    fs.mkdirSync(anchorOf, { recursive: true });
    fs.writeFileSync(path.join(anchorOf, '2026-01-02.json'), JSON.stringify({ v: 1, day: '2026-01-02', seq: 2, head: 'a'.repeat(64), sig: 'x' }));
    refused(ENV, '2026-01-03', 'ANCHOR_MISMATCH');
    fs.rmSync(anchorOf, { recursive: true });
    // a break in a day that would be pruned: a checkpoint never launders it
    editLine(path.join(dir, '2026-01-01.jsonl'), 1, (row) => Object.assign(row, { tool: 'Edit' }));
    refused(ENV, '2026-01-03', 'CHAIN_BROKEN');
  });

  test('a checkpoint prune would build on must be signed by its key: a planted or forged one is refused, nothing touched', () => {
    const plant = (dir, c) => {
      fs.writeFileSync(path.join(dir, ledger.CHECKPOINT), JSON.stringify(c));
      return fs.readFileSync(path.join(dir, ledger.CHECKPOINT), 'utf8');
    };
    const check = (dir, text) => {
      const r = P.prune(dir, '2026-01-03', ENV);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'BAD_CHECKPOINT', r.message);
      assert.deepStrictEqual(present(dir), DAYS, 'no day deleted');
      assert.strictEqual(fs.readFileSync(path.join(dir, ledger.CHECKPOINT), 'utf8'), text, 'checkpoint.json unchanged');
    };
    // unsigned, far in the future: it would make the walk skip every day as stale
    const a = build();
    check(a, plant(a, { v: 1, kind: 'checkpoint', through: '2099-12-31', seq: 1, head: 'e'.repeat(64), days: 0, rows: 0, prev: ledger.GENESIS, at: 'x', sig: 'AAAA' }));
    // mid-chain with the real head, signed by another key
    const b = build();
    const h1 = ledger.headOf(b, '2026-01-01');
    const forged = { v: 1, kind: 'checkpoint', through: '2026-01-01', seq: h1.seq, head: h1.head, days: 1, rows: 2, prev: ledger.GENESIS, at: 'x' };
    forged.sig = crypto.sign(null, Buffer.from(P.payload(forged)), crypto.createPrivateKey(keys().priv)).toString('base64');
    check(b, plant(b, forged));
  });

  test('prune takes only an anchor of the last pruned day\'s FINAL head; a mid-day anchor is refused until re-anchored', () => {
    const dir = tmp('prune');
    const add = (iso) => assert.ok(ledger.append({ tool: 'Bash', input: { at: iso } }, { dir, now: new Date(iso), env: {} }));
    add('2026-01-01T10:00:00Z'); add('2026-01-01T11:00:00Z'); add('2026-01-02T10:00:00Z');
    assert.strictEqual(head.anchor(dir, '2026-01-02', ENV).ok, true); // anchored at seq 1
    add('2026-01-02T11:00:00Z'); add('2026-01-03T10:00:00Z');
    const before = present(dir);
    const r = P.prune(dir, '2026-01-03', ENV);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'ANCHOR_MISMATCH');
    assert.match(r.message, /re-anchor the day with head\.js --anchor --day 2026-01-02/);
    assert.deepStrictEqual(present(dir), before);
    assert.strictEqual(fs.existsSync(path.join(dir, ledger.CHECKPOINT)), false);
    // re-anchored at the final head: the prune goes through, and verify --anchors passes on the result
    assert.strictEqual(head.anchor(dir, '2026-01-02', ENV).ok, true);
    assert.strictEqual(P.prune(dir, '2026-01-03', ENV).ok, true);
    const v = tool('verify.js', ['--dir', dir, '--anchors', path.join(dir, 'anchors')], { HARNESS_LEDGER_ANCHOR_PUBKEY: K.pub });
    assert.strictEqual(v.status, 0, v.stdout + v.stderr);
  });

  test('a later prune refuses when the anchor of the checkpoint\'s own day disagrees with it', () => {
    const dir = build();
    assert.strictEqual(P.prune(dir, '2026-01-02', ENV).ok, true);
    fs.mkdirSync(path.join(dir, 'anchors'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'anchors', '2026-01-01.json'), JSON.stringify({ v: 1, day: '2026-01-01', seq: 2, head: 'b'.repeat(64), sig: 'x' }));
    const before = present(dir);
    const r = P.prune(dir, '2026-01-04', ENV);
    assert.strictEqual(r.code, 'ANCHOR_MISMATCH');
    assert.deepStrictEqual(present(dir), before);
  });

  test('a second prune chains its checkpoint to the first, and an interrupted prune is finished by a re-run', () => {
    const dir = build();
    const first = P.prune(dir, '2026-01-02', ENV);
    assert.strictEqual(first.ok, true);
    const second = P.prune(dir, '2026-01-04', ENV);
    assert.strictEqual(second.ok, true, JSON.stringify(second));
    assert.deepStrictEqual(second.deleted, ['2026-01-02', '2026-01-03']);
    const c = ledger.readCheckpoint(dir);
    assert.deepStrictEqual([c.through, c.prev, c.days, c.rows], ['2026-01-03', first.checkpoint.head, 3, 6]);
    assert.strictEqual(ledger.verifyDir(dir).ok, true);
    // a pruned day back on disk (as after a crash between the checkpoint and the deletes): skipped as stale, deleted by a re-run
    const again = build();
    const saved = fs.readFileSync(path.join(again, '2026-01-01.jsonl'));
    assert.strictEqual(P.prune(again, '2026-01-03', ENV).ok, true);
    fs.writeFileSync(path.join(again, '2026-01-01.jsonl'), saved);
    const v = ledger.verifyDir(again);
    assert.strictEqual(v.ok, true);
    assert.deepStrictEqual(v.stale, ['2026-01-01']);
    const cpBefore = fs.readFileSync(path.join(again, ledger.CHECKPOINT), 'utf8');
    const rerun = P.prune(again, '2026-01-03', ENV);
    assert.strictEqual(rerun.ok, true);
    assert.deepStrictEqual(rerun.deleted, ['2026-01-01']);
    assert.strictEqual(fs.readFileSync(path.join(again, ledger.CHECKPOINT), 'utf8'), cpBefore, 'the checkpoint is unchanged');
  });

  test('the CLI never prunes a directory it was not told: no --dir and no --yes says where and stops', () => {
    const dir = build();
    const r = tool('prune.js', ['--before', '2026-01-03'], Object.assign({ HARNESS_LEDGER_DIR: dir }, ENV));
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /would prune the ledger at /);
    assert.ok(r.stderr.indexOf(dir) >= 0);
    assert.deepStrictEqual(present(dir), DAYS);
    const ok = tool('prune.js', ['--before', '2026-01-03', '--dir', dir], ENV);
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.deepStrictEqual(present(dir), ['2026-01-03', '2026-01-04']);
    const none = tool('prune.js', ['--before', '2026-01-04', '--dir', dir], { HARNESS_LEDGER_ANCHOR_KEY: '' });
    assert.strictEqual(none.status, 2);
    assert.match(none.stderr, /prune refused \(NO_KEY\)/);
  });
});

/* ============================================================ the self-tests */

describe('every ledger script ships a --self-test, and it passes', () => {
  for (const f of ['ledger.js', 'head.js', 'verify.js', 'prune.js']) {
    test(f + ' --self-test', () => {
      const r = tool(f, ['--self-test']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /^PASS — /m);
    });
  }
});
