#!/usr/bin/env node
'use strict';

/*
 * verify.js — re-walk the agent ledger and, optionally, check it against its signed anchors.
 *
 *   node scripts/harness/ledger/verify.js [--day YYYY-MM-DD] [--dir D]
 *       the chain only: every row's hash, its prev, its seq. Exit 1 on a failure, naming day,
 *       line and seq.
 *   node scripts/harness/ledger/verify.js --anchors <dir-of-anchor-json> [--day ...]
 *       ALSO: every anchor file (the signed heads head.js --anchor wrote, copied here from where
 *       the agent could not edit them) must carry a valid signature under HARNESS_LEDGER_ANCHOR_PUBKEY
 *       (an ed25519 public key, PEM; exit 2 if unset), and the ledger must still hold that exact
 *       head at that seq. A ledger rewritten end to end, or cut short, passes the chain walk and
 *       FAILS here: that is what the anchor is for. A pruned ledger's checkpoint.json (prune.js)
 *       must carry a valid signature under the same key; an anchor for a pruned day is checked
 *       against the checkpoint when it is the checkpoint's own day, and is otherwise covered by
 *       it (its rows are gone).
 *   node scripts/harness/ledger/verify.js --self-test
 *
 * THE CHAIN ALONE PROVES ONLY INTERNAL CONSISTENCY. Whoever can write the file can write a
 * consistent chain. Do not read a green chain walk as a clean record without the anchors of the
 * days in question; the last line says `anchors NOT checked` when they were not.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const ledger = require('./ledger.js');
const head = require('./head.js');
const prune = require('./prune.js');

/** → { ok, failures: [{ day, why, ... }], checked } for the anchor files in `anchorDir`. */
function verifyAnchors(dir, anchorDir, publicPem, opts) {
  const failures = [];
  let checked = 0;
  let files = [];
  try { files = fs.readdirSync(anchorDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch { /* none */ }
  for (const f of files) {
    let a;
    try { a = JSON.parse(fs.readFileSync(path.join(anchorDir, f), 'utf8')); } catch { failures.push({ day: f.slice(0, 10), why: 'the anchor file is not JSON' }); continue; }
    if (opts && opts.day && a.day !== opts.day) continue;
    checked++;
    if (!head.signatureOk(a, publicPem)) { failures.push({ day: a.day, seq: a.seq, why: 'the anchor signature does not verify under the public key' }); continue; }
    const ck = opts && opts.checkpoint;
    if (ck && a.day <= ck.through) {
      // A pruned day: its rows are gone. The checkpoint's own day must be the head the anchor
      // signed; an earlier one is covered by it.
      if (a.day === ck.through && (a.seq !== ck.seq || a.head !== ck.head)) failures.push({ day: a.day, seq: a.seq, why: 'the checkpoint does not hold the head the anchor signed for its last pruned day' });
      continue;
    }
    const rows = ledger.readDay(dir, a.day).rows;
    const at = rows.find((r) => r.seq === a.seq);
    if (!at) failures.push({ day: a.day, seq: a.seq, why: 'the ledger has ' + rows.length + ' rows for the day; the anchor saw ' + a.seq + ' (rows were cut)' });
    else if (at.hash !== a.head) failures.push({ day: a.day, seq: a.seq, why: 'the ledger holds a different head at that seq than the anchor signed (the day was rewritten)' });
  }
  return { ok: failures.length === 0, failures, checked };
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = get('--dir') || ledger.liveDir();
  const day = get('--day');
  const chain = ledger.verifyDir(dir, { day });
  let bad = false;
  chain.failures.forEach((x) => { bad = true; process.stdout.write('CHAIN  ' + x.day + ' line ' + x.line + ' seq ' + x.seq + ': ' + x.why + '\n'); });
  const anchorDir = get('--anchors');
  let checked = 0;
  if (anchorDir) {
    const pub = process.env.HARNESS_LEDGER_ANCHOR_PUBKEY;
    if (!pub) { process.stderr.write('HARNESS_LEDGER_ANCHOR_PUBKEY is not set: no anchor can be checked\n'); return 2; }
    if (chain.checkpoint && !prune.checkpointSignatureOk(chain.checkpoint, pub)) {
      bad = true; process.stdout.write('CHECKPOINT through ' + chain.checkpoint.through + ': the signature does not verify under the public key\n');
    }
    const a = verifyAnchors(dir, anchorDir, pub, { day, checkpoint: chain.checkpoint });
    checked = a.checked;
    a.failures.forEach((x) => { bad = true; process.stdout.write('ANCHOR ' + x.day + ' seq ' + x.seq + ': ' + x.why + '\n'); });
  }
  const from = chain.checkpoint ? ', from the checkpoint through ' + chain.checkpoint.through + (anchorDir ? '' : ' (NOT signature-checked)')
    + (chain.stale.length ? ', ' + chain.stale.length + ' stale pruned day(s) on disk' : '') : '';
  process.stdout.write((bad ? 'FAIL' : 'OK') + ': ' + chain.rows + ' rows over ' + chain.days + ' day(s)' + from + (anchorDir ? ', ' + checked + ' anchor(s) checked' : ', anchors NOT checked') + '\n');
  return bad ? 1 : 0;
}

function selfTest() {
  let n = 0;
  const f = [];
  const eq = (label, got, want) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) f.push(label + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)); };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-verify-'));
  const keys = () => { const k = crypto.generateKeyPairSync('ed25519'); return { priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), pub: k.publicKey.export({ type: 'spki', format: 'pem' }) }; };
  try {
    const K = keys();
    const t = new Date('2026-03-04T10:00:00Z');
    const fill = (items) => items.forEach((i) => ledger.append({ tool: i === 1 ? 'Read' : 'Bash', input: { i } }, { dir, now: t, env: {} }));
    fill([0, 1, 2, 3]);
    head.anchor(dir, '2026-03-04', { HARNESS_LEDGER_ANCHOR_KEY: K.priv });
    const anchors = path.join(dir, 'anchors');
    eq('an untouched ledger passes its anchor', verifyAnchors(dir, anchors, K.pub), { ok: true, failures: [], checked: 1 });
    eq('another key does not', verifyAnchors(dir, anchors, keys().pub).ok, false);

    // The agent rebuilds the day with a consistent chain, hiding its third call.
    const file = path.join(dir, '2026-03-04.jsonl');
    const original = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    fill([0, 1, 3, 4]);
    eq('a rewritten day passes the chain walk', ledger.verifyDir(dir).ok, true);
    eq('...and FAILS the anchor', /different head/.test((verifyAnchors(dir, anchors, K.pub).failures[0] || {}).why), true);

    fs.writeFileSync(file, original.split('\n').filter(Boolean).slice(0, 2).join('\n') + '\n');
    eq('a day cut short passes the chain walk', ledger.verifyDir(dir).ok, true);
    eq('...and FAILS the anchor', /rows were cut/.test((verifyAnchors(dir, anchors, K.pub).failures[0] || {}).why), true);

    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(anchors, '2026-03-05.json'), '{ not json');
    eq('an anchor file that is not JSON is a failure, not a skip', verifyAnchors(dir, anchors, K.pub).failures.map((x) => x.day), ['2026-03-05']);
    eq('--day limits which anchors are read', verifyAnchors(dir, anchors, K.pub, { day: '2026-03-04' }).checked, 1);
    eq('no anchor directory is no anchors, never a throw', verifyAnchors(dir, path.join(dir, 'nowhere'), K.pub), { ok: true, failures: [], checked: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const m of f) console.log('  x ' + m);
  console.log(f.length ? 'FAIL — verify.js self-test: ' + f.length + ' of ' + n + ' assertion(s)' : 'PASS — verify.js self-test (' + n + ' checks)');
  return f.length ? 1 : 0;
}

module.exports = { verifyAnchors };

if (require.main === module) {
  const argv = process.argv.slice(2);
  process.exit(argv.includes('--self-test') ? selfTest() : main(argv));
}
