#!/usr/bin/env node
'use strict';

/*
 * head.js — the day's chain head, and its signed anchor.
 *
 *   node scripts/harness/ledger/head.js [--day today|yesterday|YYYY-MM-DD] [--dir D]
 *       prints { day, seq, head } as JSON. Needs no key. Exit 1 when the day has no rows.
 *   node scripts/harness/ledger/head.js --anchor [--day ...] [--dir D]
 *       signs the head with an ed25519 key and writes <dir>/anchors/<day>.json. SENDS NOTHING:
 *       carrying that file somewhere the agent cannot edit it is the operator's step.
 *   node scripts/harness/ledger/head.js --self-test
 *
 * THE KEY IS THE OPERATOR'S, AND COMES FROM THE ENVIRONMENT. --anchor REFUSES (exit 2, nothing
 * written) without HARNESS_LEDGER_ANCHOR_KEY, an ed25519 private key in PEM (a literal \n in the
 * value is read as a newline). The key must NOT be one an agent session holds: a head signed by
 * a key the agent can read proves nothing, because the agent that rewrote the day can re-sign it.
 * Verifying needs only the public half (HARNESS_LEDGER_ANCHOR_PUBKEY, see verify.js).
 *
 * ED25519, NOT A SHARED-SECRET MAC: the verifier does not need the signing key, so the check can
 * run where the agents run.
 *
 * WHAT IT PROVES, AND NOT. A signed head pins the day as it stood when it was signed: rewrite the
 * day end to end with a consistent chain, or cut it short, and the head no longer matches. A row
 * appended after the signing is outside it, so anchor a day AFTER it ends.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const ledger = require('./ledger.js');

const pem = (s) => String(s || '').replace(/\\n/g, '\n');
const payload = (a) => 'harness-ledger-anchor v1\nday=' + a.day + '\nseq=' + a.seq + '\nhead=' + a.head;

function resolveDay(arg, now) {
  const base = now || new Date();
  if (!arg || arg === 'today') return base.toISOString().slice(0, 10);
  if (arg === 'yesterday') return new Date(base.getTime() - 86400000).toISOString().slice(0, 10);
  return ledger.DAY.test(arg) ? arg : null;
}

/** → { ok: true, anchor, file } | { ok: false, code, message }. Writes <dir>/anchors/<day>.json. Sends nothing. */
function anchor(dir, day, env) {
  const e = env || process.env;
  if (!e.HARNESS_LEDGER_ANCHOR_KEY) return { ok: false, code: 'NO_KEY', message: 'HARNESS_LEDGER_ANCHOR_KEY is not set: the anchor key is the operator\'s, and nothing is signed without it' };
  const h = ledger.headOf(dir, day);
  if (!h) return { ok: false, code: 'NO_ROWS', message: 'no ledger rows for ' + day };
  let key;
  try { key = crypto.createPrivateKey(pem(e.HARNESS_LEDGER_ANCHOR_KEY)); } catch { return { ok: false, code: 'BAD_KEY', message: 'HARNESS_LEDGER_ANCHOR_KEY is not a readable private key' }; }
  if (key.asymmetricKeyType !== 'ed25519') return { ok: false, code: 'BAD_KEY', message: 'the anchor key must be ed25519' };
  const a = { v: 1, day: h.day, seq: h.seq, head: h.head, sig: crypto.sign(null, Buffer.from(payload(h)), key).toString('base64') };
  const out = path.join(dir, 'anchors');
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, a.day + '.json');
  fs.writeFileSync(file, JSON.stringify(a) + '\n');
  return { ok: true, anchor: a, file };
}

/** Is this anchor signed by the key behind `publicPem`? */
function signatureOk(a, publicPem) {
  try {
    return crypto.verify(null, Buffer.from(payload(a)), crypto.createPublicKey(pem(publicPem)), Buffer.from(String(a.sig), 'base64'));
  } catch { return false; }
}

function main(argv) {
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = get('--dir') || ledger.liveDir();
  const day = resolveDay(get('--day'));
  if (!day) { process.stderr.write('--day is today, yesterday or YYYY-MM-DD\n'); return 2; }
  if (argv.includes('--anchor')) {
    const r = anchor(dir, day);
    if (!r.ok) { process.stderr.write('anchor refused (' + r.code + '): ' + r.message + '\n'); return r.code === 'NO_ROWS' ? 1 : 2; }
    process.stdout.write(JSON.stringify(r.anchor) + '\nwritten: ' + r.file + '\n');
    return 0;
  }
  const h = ledger.headOf(dir, day);
  if (!h) { process.stderr.write('no ledger rows for ' + day + '\n'); return 1; }
  process.stdout.write(JSON.stringify(h) + '\n');
  return 0;
}

function selfTest() {
  let n = 0;
  const f = [];
  const eq = (label, got, want) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) f.push(label + ': got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)); };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-head-'));
  try {
    const kp = crypto.generateKeyPairSync('ed25519');
    const priv = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const pub = kp.publicKey.export({ type: 'spki', format: 'pem' });
    const t = new Date('2026-03-04T10:00:00Z');
    eq('resolveDay: today, yesterday, a literal, junk', [resolveDay('today', t), resolveDay('yesterday', t), resolveDay('2026-01-02', t), resolveDay('soon', t)], ['2026-03-04', '2026-03-03', '2026-01-02', null]);
    eq('an empty day has no anchor to sign', anchor(dir, '2026-03-04', { HARNESS_LEDGER_ANCHOR_KEY: priv }).code, 'NO_ROWS');
    for (let i = 0; i < 3; i++) ledger.append({ tool: 'Bash', input: { i } }, { dir, now: t, env: {} });
    eq('the head is the last row', ledger.headOf(dir, '2026-03-04').seq, 3);
    eq('no key, no anchor, and nothing written', [anchor(dir, '2026-03-04', {}).code, fs.existsSync(path.join(dir, 'anchors'))], ['NO_KEY', false]);
    eq('text that is not a key is refused', anchor(dir, '2026-03-04', { HARNESS_LEDGER_ANCHOR_KEY: 'not a key' }).code, 'BAD_KEY');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    eq('a key that is not ed25519 is refused', anchor(dir, '2026-03-04', { HARNESS_LEDGER_ANCHOR_KEY: rsa }).code, 'BAD_KEY');
    const r = anchor(dir, '2026-03-04', { HARNESS_LEDGER_ANCHOR_KEY: priv.replace(/\n/g, '\\n') });
    eq('a key spelled with literal \\n signs', r.ok, true);
    eq('the anchor names the head it signed', [r.anchor.seq, r.anchor.head === ledger.headOf(dir, '2026-03-04').head], [3, true]);
    eq('it verifies under the public key alone', signatureOk(r.anchor, pub), true);
    eq('...and not under another key', signatureOk(r.anchor, crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' })), false);
    eq('...and not once a field moves', signatureOk(Object.assign({}, r.anchor, { seq: 2 }), pub), false);
    eq('a public key that is not one verifies nothing', signatureOk(r.anchor, 'nope'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const m of f) console.log('  x ' + m);
  console.log(f.length ? 'FAIL — head.js self-test: ' + f.length + ' of ' + n + ' assertion(s)' : 'PASS — head.js self-test (' + n + ' checks)');
  return f.length ? 1 : 0;
}

module.exports = { anchor, signatureOk, payload, resolveDay };

if (require.main === module) {
  const argv = process.argv.slice(2);
  process.exit(argv.includes('--self-test') ? selfTest() : main(argv));
}
