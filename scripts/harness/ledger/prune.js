#!/usr/bin/env node
'use strict';

/*
 * prune.js — drop the ledger's old days without breaking verify.
 *
 *   node scripts/harness/ledger/prune.js --before YYYY-MM-DD --dir D
 *   node scripts/harness/ledger/prune.js --before YYYY-MM-DD --yes     the resolved default directory, said aloud first
 *   node scripts/harness/ledger/prune.js --self-test
 *       deletes every day file before --before, after writing <dir>/checkpoint.json: the last
 *       pruned day, its last seq and head, signed. ledger.js verifyDir then starts the chain at
 *       that head; verify.js --anchors checks the signature.
 *
 * THE OPERATOR'S ACT, LIKE --anchor. Refused (exit 2, nothing touched) without
 * HARNESS_LEDGER_ANCHOR_KEY (ed25519, the same key the daily anchor is signed with), so a
 * checkpoint is evidence for the same reason an anchor is: an agent cannot sign one.
 *
 * NEVER LAUNDERS A BREAK. Refused when the chain up to the last pruned day does not verify, when
 * the first kept row does not chain to the last pruned head, when an anchor for the last pruned
 * day is not its FINAL head (a mid-day anchor would leave a checkpoint that verify --anchors
 * fails forever: re-anchor first), when the checkpoint it would build on is not signed by this
 * key or disagrees with its day's anchor, and when no day would be left (the next append must
 * always find a kept day to chain to: append itself is not changed).
 *
 * ORDER: verify, write the checkpoint (tmp + rename), then delete. A crash between leaves pruned
 * days on disk: verify lists them as `stale` and skips them, and a second run with the same
 * --before deletes them (they were covered by the signed checkpoint).
 *
 * DELETES BY EXACT NAME ONLY: `<day>.jsonl` files that the walk read, one unlink each, never a
 * glob. Anchors are never deleted.
 *
 * A MISTYPED RUN CANNOT DELETE REAL DAYS: with no --dir it prints the directory it resolved and
 * stops unless --yes is given.
 *
 * What stays tamper-evident: an edited or cut kept row (the chain), a forged or edited
 * checkpoint (its signature under HARNESS_LEDGER_ANCHOR_PUBKEY), a checkpoint head that is not
 * the signed daily anchor's (verify --anchors). What does not: the pruned rows themselves, gone
 * by design; the anchors signed for those days are their evidence.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const ledger = require('./ledger.js');
const head = require('./head.js');

const pem = (s) => String(s || '').replace(/\\n/g, '\n');
const payload = (c) => 'harness-ledger-checkpoint v1\nthrough=' + c.through + '\nseq=' + c.seq + '\nhead=' + c.head + '\nprev=' + c.prev
  + '\ndays=' + c.days + '\nrows=' + c.rows;

/** Is this checkpoint signed by the key behind `publicPem`? */
function checkpointSignatureOk(c, publicPem) {
  try {
    return crypto.verify(null, Buffer.from(payload(c)), crypto.createPublicKey(pem(publicPem)), Buffer.from(String(c.sig), 'base64'));
  } catch { return false; }
}

const refuse = (code, message) => ({ ok: false, code, message });

/** No anchor for `day` in <dir>/anchors, or one at exactly this seq and head: the rule verify --anchors holds a checkpoint's day to. */
function anchorAgrees(dir, day, seq, headHash) {
  const file = path.join(dir, 'anchors', day + '.json');
  if (!fs.existsSync(file)) return true;
  try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return a.seq === seq && a.head === headHash; } catch { return false; }
}

/**
 * Prune the days before `before`. → { ok: true, checkpoint, deleted: [day...] } | { ok: false, code, message }.
 * `opts.now` (a Date) stamps the checkpoint; `env` carries the key.
 */
function prune(dir, before, env, opts) {
  const e = env || process.env;
  const o = opts || {};
  if (!ledger.DAY.test(String(before || ''))) return refuse('BAD_DAY', '--before is a day, YYYY-MM-DD');
  if (!e.HARNESS_LEDGER_ANCHOR_KEY) return refuse('NO_KEY', 'HARNESS_LEDGER_ANCHOR_KEY is not set: pruning is the operator\'s, and nothing is signed without the key');
  let key;
  try { key = crypto.createPrivateKey(pem(e.HARNESS_LEDGER_ANCHOR_KEY)); } catch { return refuse('BAD_KEY', 'HARNESS_LEDGER_ANCHOR_KEY is not a readable private key'); }
  if (key.asymmetricKeyType !== 'ed25519') return refuse('BAD_KEY', 'the key must be ed25519');

  const all = ledger.days(dir);
  const pruned = all.filter((d) => d < before);
  const kept = all.filter((d) => d >= before);
  if (!pruned.length) return refuse('NOTHING', 'no ledger day before ' + before);
  if (!kept.length) return refuse('NO_KEPT_DAY', 'pruning before ' + before + ' would leave no day: the next row would chain to nothing');

  const old = ledger.readCheckpoint(dir);
  if (old && old.bad) return refuse('BAD_CHECKPOINT', ledger.CHECKPOINT + ' is not a ledger checkpoint: nothing is pruned over it');
  // A checkpoint this prune builds on must be one the key signed: a planted one (a far-future
  // `through`) would skip the walk and be re-signed.
  const pub = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
  if (old && !checkpointSignatureOk(old, pub)) return refuse('BAD_CHECKPOINT', ledger.CHECKPOINT + ' is not signed by this key: nothing is pruned over it');
  if (old && !anchorAgrees(dir, old.through, old.seq, old.head)) return refuse('ANCHOR_MISMATCH', 'the signed anchor for ' + old.through + ' is not the checkpoint\'s head: nothing is pruned');
  const fresh = old ? pruned.filter((d) => d > old.through) : pruned;
  const v = ledger.verifyDir(dir);
  const broken = v.failures.filter((x) => x.day === null || x.day < before);
  if (broken.length) return refuse('CHAIN_BROKEN', 'the chain does not verify where it would be pruned (' + broken[0].day + ' line ' + broken[0].line + ': ' + broken[0].why + ')');

  let checkpoint = old;
  if (fresh.length) {
    const through = fresh[fresh.length - 1];
    const h = ledger.headOf(dir, through);
    if (!h) return refuse('EMPTY_DAY', through + ' has no rows to take a head from');
    const first = ledger.readDay(dir, kept[0]).rows[0];
    if (!first || first.prev !== h.head) return refuse('CHAIN_GAP', 'the first row of ' + kept[0] + ' does not chain to the head of ' + through);
    if (!anchorAgrees(dir, through, h.seq, h.head)) {
      return refuse('ANCHOR_MISMATCH', 'the anchor for ' + through + ' is not the day\'s final head (verify --anchors would fail the checkpoint): '
        + 're-anchor the day with head.js --anchor --day ' + through + ' first; nothing is pruned');
    }
    const rows = fresh.reduce((n, d) => n + ledger.readDay(dir, d).rows.length, 0);
    const c = {
      v: 1, kind: 'checkpoint', through, seq: h.seq, head: h.head,
      days: fresh.length + (old ? old.days : 0), rows: rows + (old ? old.rows : 0),
      prev: old ? old.head : ledger.GENESIS, at: (o.now instanceof Date ? o.now : new Date()).toISOString(),
    };
    c.sig = crypto.sign(null, Buffer.from(payload(c)), key).toString('base64');
    const file = path.join(dir, ledger.CHECKPOINT);
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(c) + '\n');
    fs.renameSync(tmp, file);
    checkpoint = c;
  }
  const deleted = [];
  for (const d of pruned) {
    // `d` came from ledger.days(): a name that matched ^YYYY-MM-DD.jsonl$ exactly. One unlink, by that name.
    fs.unlinkSync(path.join(dir, d + '.jsonl'));
    deleted.push(d);
  }
  return { ok: true, checkpoint, deleted };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const before = get('--before');
  let dir = get('--dir');
  if (!dir) {
    dir = ledger.liveDir();
    if (argv.indexOf('--yes') < 0) {
      process.stderr.write('would prune the ledger at ' + dir + '\nre-run with --dir ' + JSON.stringify(dir) + ' or with --yes to prune it\n');
      return 2;
    }
  }
  const r = prune(dir, before);
  if (!r.ok) { process.stderr.write('prune refused (' + r.code + '): ' + r.message + '\n'); return r.code === 'NOTHING' ? 1 : 2; }
  process.stdout.write('pruned ' + r.deleted.length + ' day(s) from ' + dir + '; checkpoint through ' + r.checkpoint.through + ' seq ' + r.checkpoint.seq + '\n');
  return 0;
}

function selfTest() {
  let n = 0;
  const f = [];
  const eq = (label, got, want) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) f.push(label + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)); };
  const DAYS = ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'];
  const keys = () => { const k = crypto.generateKeyPairSync('ed25519'); return { priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), pub: k.publicKey.export({ type: 'spki', format: 'pem' }) }; };
  const K = keys();
  const ENV = { HARNESS_LEDGER_ANCHOR_KEY: K.priv };
  const made = [];
  const build = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-prune-'));
    made.push(dir);
    DAYS.forEach((d, i) => [0, 1].forEach((k) => ledger.append({ tool: 'Bash', input: { i, k } }, { dir, now: new Date(d + 'T1' + k + ':00:00Z'), env: {} })));
    return dir;
  };
  try {
    const a = build();
    fs.unlinkSync(path.join(a, '2026-01-01.jsonl'));
    eq('removing old days WITHOUT a checkpoint breaks verify at the oldest kept day', [ledger.verifyDir(a).ok, ledger.verifyDir(a).failures[0].day], [false, '2026-01-02']);

    const b = build();
    fs.writeFileSync(path.join(b, 'notes.txt'), 'x');
    const h2 = ledger.headOf(b, '2026-01-02');
    const r = prune(b, '2026-01-03', ENV, { now: new Date('2026-01-05T00:00:00Z') });
    eq('prune deletes the days before the cut', [r.ok, r.deleted, ledger.days(b)], [true, ['2026-01-01', '2026-01-02'], ['2026-01-03', '2026-01-04']]);
    eq('...and nothing but <day>.jsonl', fs.existsSync(path.join(b, 'notes.txt')), true);
    const c = ledger.readCheckpoint(b);
    eq('the checkpoint holds the last pruned head', [c.through, c.seq, c.head === h2.head, c.days, c.rows, c.prev], ['2026-01-02', 2, true, 2, 4, ledger.GENESIS]);
    eq('it is signed by the key, and by no other', [checkpointSignatureOk(c, K.pub), checkpointSignatureOk(c, keys().pub)], [true, false]);
    const v = ledger.verifyDir(b);
    eq('verify starts at the checkpoint', [v.ok, v.days, v.rows, v.stale], [true, 2, 4, []]);
    ledger.append({ tool: 'Read' }, { dir: b, now: new Date('2026-01-05T09:00:00Z'), env: {} });
    eq('a later day still chains after a prune', ledger.verifyDir(b).ok, true);

    // refusals leave everything as it was
    const d = build();
    const refused = (env, day, code) => { const x = prune(d, day, env); eq('refused ' + code, [x.ok, x.code, ledger.days(d), fs.existsSync(path.join(d, ledger.CHECKPOINT))], [false, code, DAYS, false]); };
    refused({}, '2026-01-03', 'NO_KEY');
    refused({ HARNESS_LEDGER_ANCHOR_KEY: 'not a key' }, '2026-01-03', 'BAD_KEY');
    refused(ENV, '03/01/2026', 'BAD_DAY');
    refused(ENV, '2026-01-01', 'NOTHING');
    refused(ENV, '2026-02-01', 'NO_KEPT_DAY');
    fs.mkdirSync(path.join(d, 'anchors'));
    fs.writeFileSync(path.join(d, 'anchors', '2026-01-02.json'), JSON.stringify({ v: 1, day: '2026-01-02', seq: 2, head: 'a'.repeat(64), sig: 'x' }));
    refused(ENV, '2026-01-03', 'ANCHOR_MISMATCH');
    fs.rmSync(path.join(d, 'anchors'), { recursive: true });
    const lines = fs.readFileSync(path.join(d, '2026-01-01.jsonl'), 'utf8').split('\n');
    const row = JSON.parse(lines[1]); row.tool = 'Edit'; lines[1] = JSON.stringify(row);
    fs.writeFileSync(path.join(d, '2026-01-01.jsonl'), lines.join('\n'));
    refused(ENV, '2026-01-03', 'CHAIN_BROKEN');

    // an anchor for the last pruned day must be its final head
    const m = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-prune-'));
    made.push(m);
    const add = (iso) => ledger.append({ tool: 'Bash', input: { iso } }, { dir: m, now: new Date(iso), env: {} });
    add('2026-01-01T10:00:00Z'); add('2026-01-02T10:00:00Z');
    head.anchor(m, '2026-01-02', ENV);
    add('2026-01-02T11:00:00Z'); add('2026-01-03T10:00:00Z');
    eq('a mid-day anchor is refused until the day is re-anchored', prune(m, '2026-01-03', ENV).code, 'ANCHOR_MISMATCH');
    head.anchor(m, '2026-01-02', ENV);
    eq('...and then the prune goes through', prune(m, '2026-01-03', ENV).ok, true);

    // a planted checkpoint is not built on
    const p = build();
    fs.writeFileSync(path.join(p, ledger.CHECKPOINT), JSON.stringify({ v: 1, kind: 'checkpoint', through: '2099-12-31', seq: 1, head: 'e'.repeat(64), days: 0, rows: 0, prev: ledger.GENESIS, at: 'x', sig: 'AAAA' }));
    eq('a planted unsigned checkpoint is refused, nothing deleted', [prune(p, '2026-01-03', ENV).code, ledger.days(p)], ['BAD_CHECKPOINT', DAYS]);
  } finally {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const m of f) console.log('  x ' + m);
  console.log(f.length ? 'FAIL — prune.js self-test: ' + f.length + ' of ' + n + ' assertion(s)' : 'PASS — prune.js self-test (' + n + ' checks)');
  return f.length ? 1 : 0;
}

module.exports = { prune, checkpointSignatureOk, payload };

if (require.main === module) {
  const argv = process.argv.slice(2);
  process.exit(argv.includes('--self-test') ? selfTest() : main(argv));
}
