'use strict';
/* AGENT HARNESS — tests that were meant to be temporary, as an exit code.
   Replaces: "remember to delete that pin once the migration window closes" and "we'll un-skip it
   next sprint". Both are promises with no date and no owner, and the suite keeps them forever:
     · a SKIPPED test proves nothing, yet sits in the total looking like coverage
     · a TEMPORARY test (a pin on a workaround, a time-boxed compatibility check) outlives the
       reason it was written for, and the next agent defends it as if it were a requirement
   An agent cannot tell a test that guards a contract from one that guards last month's accident.
   A date in the file can.

   THE MARKER, in a comment on the line of the test or up to three lines above it:
       @expires 2027-03-01 drop once every client sends the v2 header
   The date is when the test should be deleted or rewritten; the reason is why it exists at all.

   THREE CHECKS, so the total never moves when a test is deleted (the gate baseline treats a
   shrinking total as a vanished check, and deleting an expired test must never read as that):
     1. no marker has expired        (today > its date: delete the test, or re-date it with a reason)
     2. no marker is malformed       (an impossible date, or no reason after it)
     3. no undated unconditional skip (`.skip(`, `.todo(`, `xit(`, `{ skip: true }`, a pytest or
        unittest bare skip). A CONDITIONAL skip (`{ skip: process.platform === 'win32' }`,
        `skipif`) is a fact about a platform and needs no date.
   A marker expiring within 14 days is a warning, never a failure.

   What counts as a test file: a tracked path under a tests/, test/, __tests__/ or spec/ folder, or
   named *.test.*, *.spec.*, test_*.py, *_test.py or *_test.go. A skip token or a marker inside a
   string literal on its line (a fixture that WRITES a test) counts as neither; the check is a quote
   count, so it is a heuristic and its limits are in docs/methods/22.

   Removing an expired test is the sanctioned path, not a workaround: delete it, then re-baseline
   with `gates.js --accept --lower test=<why>` in its own `gates:` commit, so the drop is named,
   explained and reviewed (a plain --accept refuses a lower total).

   Usage: node scripts/harness/test-expiry.js [--list] [--today YYYY-MM-DD] [--self-test]
   Zero-dep, Node built-ins only. Last stdout line: GATE test-expiry pass=<n> fail=<n> skipped=0 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const WARN_DAYS = 14;
const LOOKBACK = 3;

/* ---------- pure decisions (every one is exercised by --self-test) ---------- */

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/i;
const isTestFile = (p) => TEST_PATH.test(String(p).replace(/\\/g, '/'));

const MARKER = /@expires(?:\s+(\S+))?(?:\s+(.*?))?\s*(?:\*\/|-->)?\s*$/;

/** A real calendar day as YYYY-MM-DD, or null. 2027-02-30 is not a day. */
function day(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return null;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}

/** The marker on a line: { date, reason, bad } or null when the line carries none. */
function marker(line) {
  const i = String(line).indexOf('@expires');
  if (i < 0) return null;
  const m = String(line).slice(i).match(MARKER) || [];
  const date = day(m[1]);
  const reason = (m[2] || '').trim();
  return { date, reason, bad: !date ? 'not a real date: ' + (m[1] || '(none)') : (!reason ? 'no reason after the date' : null) };
}

const SKIP = [
  /\.(skip|todo)\s*\(/,                                  // a .skip or .todo call on any runner
  /(^|[^\w.])x(it|describe|test)\s*\(/,                  // xit( xdescribe(
  /\b(skip|todo)\s*:\s*(true\b|'|"|`)/,                  // { skip: true } { skip: 'why' } { todo: 'x' }
  /@pytest\.mark\.skip\s*(\(|$)/,                        // bare pytest skip; skipif is conditional
  /@unittest\.skip\s*\(/,                                // bare unittest skip; skipIf is conditional
];

/** True when `at` sits inside a string literal opened earlier on the same line. A quote count:
 *  good enough for fixtures that write a test file as a string, blind to escaped quotes. */
function inString(line, at) {
  const before = String(line).slice(0, at);
  return ['\'', '"', '`'].some((q) => (before.split(q).length - 1) % 2 === 1);
}

/** The first unconditional skip token on a line that is code, or null. */
function skipOn(line) {
  for (const re of SKIP) {
    const m = re.exec(line);
    if (m && !inString(line, m.index + (m[0].length - m[0].trimStart().length))) return m[0].trim();
  }
  return null;
}

/** Every finding in one file's text. `today` is YYYY-MM-DD. */
function scan(file, text, today) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  lines.forEach((line, i) => {
    const mk = inString(line, line.indexOf('@expires')) ? null : marker(line);
    if (mk) {
      const at = file + ':' + (i + 1);
      if (mk.bad) out.push({ kind: 'malformed', at, why: mk.bad });
      else if (mk.date < today) out.push({ kind: 'expired', at, date: mk.date, why: mk.reason });
      else out.push({ kind: daysBetween(today, mk.date) <= WARN_DAYS ? 'soon' : 'ok', at, date: mk.date, why: mk.reason });
    }
    const sk = skipOn(line);
    if (sk) {
      const near = lines.slice(Math.max(0, i - LOOKBACK), i + 1).some((l) => l.includes('@expires'));
      if (!near) out.push({ kind: 'undated-skip', at: file + ':' + (i + 1), why: sk });
    }
  });
  return out;
}

const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

/** The three checks, from every finding. A fixed total, so deleting a test never shrinks it. */
function verdict(findings) {
  const has = (k) => findings.some((f) => f.kind === k);
  const checks = [['no expired marker', !has('expired')], ['no malformed marker', !has('malformed')], ['no undated skip', !has('undated-skip')]];
  return { checks, pass: checks.filter((c) => c[1]).length, fail: checks.filter((c) => !c[1]).length };
}

/* ---------- the run ---------- */

function selfTest() {
  let bad = 0;
  const eq = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) bad++;
    console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : '  got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)));
  };
  eq('test file: tests/ folder', isTestFile('tests/a.js'), true);
  eq('test file: *.test.ts', isTestFile('src/a.test.ts'), true);
  eq('test file: test_x.py', isTestFile('pkg/test_x.py'), true);
  eq('test file: x_test.go', isTestFile('pkg/x_test.go'), true);
  eq('not a test file: src/contest.js', isTestFile('src/contest.js'), false);
  eq('day: real', day('2027-03-01'), '2027-03-01');
  eq('day: impossible', day('2027-02-30'), null);
  eq('marker: good', marker('// @expires 2027-03-01 drop after v2'), { date: '2027-03-01', reason: 'drop after v2', bad: null });
  eq('marker: no reason is malformed', marker('# @expires 2027-03-01').bad, 'no reason after the date');
  eq('marker: no date is malformed', marker('// @expires soon').bad, 'not a real date: soon');
  eq('marker: block comment close is not the reason', marker('/* @expires 2027-03-01 drop it */').reason, 'drop it');
  eq('marker: none', marker('// nothing here'), null);
  const S = '.sk' + 'ip(';
  eq('skip: it' + S, skipOn('it' + S + '"x", () => {})'), S.slice(0, -1) + '(');
  eq('skip: options true', skipOn('test("x", { sk' + 'ip: true }, fn)'), 'sk' + 'ip: true');
  eq('skip: conditional is not one', skipOn('test("x", { sk' + 'ip: process.platform === "win32" }, fn)'), null);
  eq('skip: pytest skipif is not one', skipOn('@pytest.mark.sk' + 'ipif(sys.platform == "win32")'), null);
  eq('skip: inside a fixture string is not one', skipOn("'a.test.js': 'test(\"t\", { sk" + "ip: true }, () => {});'"), null);
  eq('skip: xit', skipOn('  x' + 'it("pending", fn)'), 'x' + 'it(');
  const today = '2027-01-10';
  const kinds = (t) => scan('t.test.js', t, today).map((f) => f.kind);
  eq('scan: expired', kinds('// @expires 2027-01-01 old pin'), ['expired']);
  eq('scan: same day is not expired', kinds('// @expires 2027-01-10 last day'), ['soon']);
  eq('scan: soon', kinds('// @expires 2027-01-20 soon'), ['soon']);
  eq('scan: far', kinds('// @expires 2028-01-01 far'), ['ok']);
  eq('scan: undated skip', kinds('it' + S + '"x", fn)'), ['undated-skip']);
  eq('scan: dated skip is fine', kinds('// @expires 2028-01-01 flaky on CI\nit' + S + '"x", fn)'), ['ok']);
  eq('scan: a marker inside a fixture string is not a marker', kinds("x = '// @expires 2020-01-01 old'"), []);
  eq('scan: marker too far above does not cover', kinds('// @expires 2028-01-01 x\n\n\n\nit' + S + '"x", fn)'), ['ok', 'undated-skip']);
  eq('verdict: total is fixed', verdict([]).pass + verdict([]).fail, 3);
  eq('verdict: two kinds fail two checks', verdict([{ kind: 'expired' }, { kind: 'undated-skip' }, { kind: 'soon' }]).fail, 2);
  console.log(bad ? 'FAIL — ' + bad + ' self-test(s)' : 'PASS — test-expiry self-test');
  process.exit(bad ? 1 : 0);
}

function main(argv) {
  if (argv.includes('--self-test')) return selfTest();
  const known = new Set(['--list', '--today', '--help']);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--today') { i++; continue; }
    if (!known.has(argv[i])) { console.error('test-expiry: unknown argument ' + argv[i] + '\nusage: node scripts/harness/test-expiry.js [--list] [--today YYYY-MM-DD] [--self-test]'); process.exit(2); }
  }
  if (argv.includes('--help')) { console.log('usage: node scripts/harness/test-expiry.js [--list] [--today YYYY-MM-DD] [--self-test]'); return; }
  const ti = argv.indexOf('--today');
  const today = ti >= 0 ? day(argv[ti + 1]) : new Date().toISOString().slice(0, 10);
  if (!today) { console.error('test-expiry: --today needs a real YYYY-MM-DD'); process.exit(2); }

  const ls = spawnSync('git', ['ls-files', '-z'], { encoding: 'utf8', windowsHide: true });
  if (ls.status !== 0) { console.error('test-expiry: not a git work tree (git ls-files failed)'); process.exit(2); }
  const files = ls.stdout.split('\0').filter(Boolean).filter(isTestFile);
  const findings = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(path.resolve(f), 'utf8'); } catch { continue; } // deleted in the tree, not yet staged
    findings.push(...scan(f, text, today));
  }
  const show = (f) => '  ' + f.at + (f.date ? '  ' + f.date : '') + '  ' + f.why;
  const by = (k) => findings.filter((f) => f.kind === k);
  for (const [k, title] of [['expired', 'EXPIRED: delete the test (then `gates.js --accept --lower test=<why>` in a `gates:` commit), or re-date it with a reason'],
    ['malformed', 'MALFORMED marker: `@expires YYYY-MM-DD <why this test exists>`'],
    ['undated-skip', 'UNDATED SKIP: give it `@expires YYYY-MM-DD <why>` within ' + LOOKBACK + ' lines above, or make it conditional'],
    ['soon', 'expires within ' + WARN_DAYS + ' days (warning)']]) {
    if (by(k).length) { console.log(title); by(k).forEach((f) => console.log(show(f))); }
  }
  if (argv.includes('--list') && by('ok').length) { console.log('dated, not due'); by('ok').forEach((f) => console.log(show(f))); }
  const v = verdict(findings);
  console.log('test-expiry: ' + files.length + ' test file(s), ' + findings.filter((f) => f.date).length + ' marker(s), as of ' + today);
  console.log('GATE test-expiry pass=' + v.pass + ' fail=' + v.fail + ' skipped=0');
  process.exit(v.fail ? 1 : 0);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { isTestFile, day, marker, skipOn, scan, verdict };
