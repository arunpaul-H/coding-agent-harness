'use strict';
/* ============================================================
   gates-flags.test.js — the runner's flags, driven as a process.

   Each case runs the REAL scripts/harness/gates.js in a temp directory that is a
   whole little repo (config.js and gates.js copied into scripts/harness/, a
   harness.config.json at the root, fixture gates beside them), for the same reason
   gates.test.js does: the verdict is an exit code plus files written beside the
   script, and a run in the real repo would overwrite the real gates.json.

   What is under test is what each flag REFUSES: an unknown argument, a lowering
   nobody named, an absent gate that ran checks, an output buffer too small for a
   big suite, a timing aid that could change a verdict.
   ============================================================ */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const SRC = path.join(__dirname, '..', 'scripts', 'harness');
const SKIP_ARTIFACTS = 'reproducible-build=1';

// Inherited, these would point a fixture at the real repo, or switch a nested
// `node --test` gate to the serialized child reporter.
function cleanEnv() {
  const env = Object.assign({}, process.env);
  delete env.CLAUDE_PROJECT_DIR;
  delete env.NODE_TEST_CONTEXT;
  return env;
}
function withFixture(config, files, body, extra) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-gate-flags-')));
  try {
    const here = path.join(dir, 'scripts', 'harness');
    fs.mkdirSync(here, { recursive: true });
    for (const f of ['config.js', 'gates.js'].concat(extra || [])) fs.copyFileSync(path.join(SRC, f), path.join(here, f));
    if (config !== null) fs.writeFileSync(path.join(dir, 'harness.config.json'), JSON.stringify(config, null, 2));
    for (const rel of Object.keys(files || {})) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), files[rel]);
    }
    return body(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const run = (dir, args) => spawnSync(process.execPath, [path.join(dir, 'scripts', 'harness', 'gates.js')].concat(args || []),
  { cwd: dir, encoding: 'utf8', env: cleanEnv(), maxBuffer: 64 * 1024 * 1024 });
const stateFile = (dir, name) => path.join(dir, 'scripts', 'harness', name);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeBaseline = (dir, gates, extra) => fs.writeFileSync(stateFile(dir, 'gates.baseline.json'),
  JSON.stringify(Object.assign({ generatedAt: null, commit: null, dirty: null, node: null, gates: gates }, extra || {}), null, 2));
const gateScript = (name, pass, fail, skipped, before) => (before || '')
  + 'process.stdout.write("GATE ' + name + ' pass=' + pass + ' fail=' + fail + ' skipped=' + skipped + '\\n");\n';
const cfg = (gates) => ({ project: { name: 'example' }, gates: gates });
const oneGate = (name) => cfg([{ name: name, command: 'node scripts/' + name + '.js' }]);

describe('gates.js — strict argv: nothing runs on an argument it does not know', () => {
  test('a typo exits 2 before any gate starts, and gates.json is byte-identical', () => {
    withFixture(oneGate('alpha'), { 'scripts/alpha.js': gateScript('alpha', 1, 0, 0) }, (dir) => {
      const prior = '{"the":"verdict of record"}\n';
      fs.writeFileSync(stateFile(dir, 'gates.json'), prior);
      for (const args of [['--chek'], ['--only'], ['--only', '--check'], ['--only', ','], ['--check', '--check'], ['--check', '--accept']]) {
        const r = run(dir, args);
        assert.strictEqual(r.status, 2, args.join(' ') + ':\n' + r.stdout + r.stderr);
        assert.doesNotMatch(r.stdout, /> alpha/, 'a gate ran on ' + args.join(' '));
        assert.match(r.stdout, /nothing ran, and .*gates\.json is untouched/);
        assert.strictEqual(fs.readFileSync(stateFile(dir, 'gates.json'), 'utf8'), prior, 'gates.json moved on ' + args.join(' '));
      }
    });
  });

  test('--help prints every flag, runs nothing, and needs no config', () => {
    withFixture(null, {}, (dir) => {
      const r = run(dir, ['--help']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      for (const f of ['--check', '--accept', '--only', '--allow-skip', '--lower', '--absent', '--slow-files', '--self-test', '--help']) {
        assert.ok(r.stdout.includes(f), '--help does not mention ' + f + ':\n' + r.stdout);
      }
      assert.ok(!fs.existsSync(stateFile(dir, 'gates.json')));
    });
  });

  test('an empty --allow-skip is allowed, because CI passes a derived one that can be empty', () => {
    withFixture(oneGate('alpha'), { 'scripts/alpha.js': gateScript('alpha', 1, 0, 0) }, (dir) => {
      const r = run(dir, ['--allow-skip', '']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /> alpha/);
    });
  });
});

describe('gates.js --accept --lower: a lowering is named, or it does not happen', () => {
  const files = { 'scripts/alpha.js': gateScript('alpha', 4, 0, 0) };
  const accept = (dir, more) => run(dir, ['--accept', '--allow-skip', SKIP_ARTIFACTS].concat(more || []));

  test('a green run that LOWERS a gate is refused, and the baseline is untouched', () => {
    withFixture(oneGate('alpha'), files, (dir) => {
      writeBaseline(dir, { alpha: { pass: 5, fail: 0, skipped: 0, total: 5 } });
      const before = fs.readFileSync(stateFile(dir, 'gates.baseline.json'), 'utf8');
      const r = accept(dir);
      assert.strictEqual(r.status, 1, r.stdout);
      assert.match(r.stdout, /REFUSING TO RE-BASELINE — this run would LOWER/);
      assert.match(r.stdout, /alpha: pass 5 -> 4, total 5 -> 4 — pass --lower alpha=<reason>/);
      assert.strictEqual(fs.readFileSync(stateFile(dir, 'gates.baseline.json'), 'utf8'), before);
    });
  });

  test('named with a reason, it is printed and the reason is recorded in the baseline', () => {
    withFixture(oneGate('alpha'), files, (dir) => {
      writeBaseline(dir, { alpha: { pass: 5, fail: 0, skipped: 0, total: 5 } });
      const r = accept(dir, ['--lower', 'alpha=a duplicate check was merged']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /LOWERED alpha: pass 5 -> 4, total 5 -> 4 \(a duplicate check was merged\)/);
      const base = readJson(stateFile(dir, 'gates.baseline.json'));
      assert.deepStrictEqual(base.lowered, { alpha: 'a duplicate check was merged' });
      assert.strictEqual(base.gates.alpha.total, 4);
      assert.ok(base._readme.some((l) => /`lowered`/.test(l)), 'the baseline does not say what `lowered` is');
    });
  });

  test('an excuse that excuses nothing is refused, and --lower without --accept is a usage error', () => {
    withFixture(oneGate('alpha'), files, (dir) => {
      writeBaseline(dir, { alpha: { pass: 4, fail: 0, skipped: 0, total: 4 } });
      const r = accept(dir, ['--lower', 'alpha=nothing fell']);
      assert.strictEqual(r.status, 1, r.stdout);
      assert.match(r.stdout, /--lower alpha: this run lowers nothing for that gate/);
      assert.strictEqual(run(dir, ['--check', '--lower', 'alpha=why']).status, 2);
      assert.strictEqual(run(dir, ['--accept', '--lower', 'alpha']).status, 2, 'a lowering with no reason was accepted');
    });
  });

  test('a baseline that will not parse cannot prove nothing falls, so it is refused', () => {
    withFixture(oneGate('alpha'), files, (dir) => {
      fs.writeFileSync(stateFile(dir, 'gates.baseline.json'), '{ not json');
      const r = accept(dir);
      assert.strictEqual(r.status, 1, r.stdout);
      assert.match(r.stdout, /will not parse/);
    });
  });

  test('--accept --only is SCOPED: the rows that did not run are kept as recorded', () => {
    const two = cfg([{ name: 'alpha', command: 'node scripts/alpha.js' }, { name: 'beta', command: 'node scripts/beta.js' }]);
    withFixture(two, { 'scripts/alpha.js': gateScript('alpha', 6, 0, 0), 'scripts/beta.js': gateScript('beta', 1, 0, 0) }, (dir) => {
      writeBaseline(dir, { alpha: { pass: 5, fail: 0, skipped: 0, total: 5 }, beta: { pass: 9, fail: 0, skipped: 0, total: 9 } });
      const r = run(dir, ['--accept', '--only', 'alpha']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /> beta/);
      const base = readJson(stateFile(dir, 'gates.baseline.json'));
      assert.strictEqual(base.gates.alpha.pass, 6);
      assert.deepStrictEqual(base.gates.beta, { pass: 9, fail: 0, skipped: 0, total: 9 }, 'a row that did not run was rewritten');
      assert.deepStrictEqual(base.scoped.gates, ['alpha']);
    });
  });
});

describe('gates.js --check --absent: a whole gate missing here is said out loud, never green-by-absence', () => {
  const skipping = (pass) => ({ 'scripts/db.js': gateScript('db', pass, 0, 1) });
  const check = (dir, more) => run(dir, ['--check'].concat(more || []));
  const withDb = (pass, body) => withFixture(oneGate('db'), skipping(pass), (dir) => {
    writeBaseline(dir, { db: { pass: 5, fail: 0, skipped: 0, total: 5 } });
    return body(dir);
  });

  test('named, with its skip declared, it is green and reported ABSENT', () => {
    withDb(0, (dir) => {
      const r = check(dir, ['--allow-skip', 'db=1,' + SKIP_ARTIFACTS, '--absent', 'db']);
      assert.strictEqual(r.status, 0, r.stdout);
      assert.match(r.stdout, /db: ABSENT on this machine \(--absent\) — its 5 baselined checks did NOT run/);
      assert.match(r.stdout, /GATES GREEN — db ABSENT/);
      assert.doesNotMatch(r.stdout, /GATES GREEN — db 0\//, 'the summary reads like a pass');
    });
  });

  test('not named, the same skip is checks gone; named without the skip declared, still red', () => {
    withDb(0, (dir) => {
      const unnamed = check(dir, ['--allow-skip', 'db=1,' + SKIP_ARTIFACTS]);
      assert.strictEqual(unnamed.status, 1, unnamed.stdout);
      assert.match(unnamed.stdout, /db: 1 checks in the total, baseline had 5 — a check DISAPPEARED/);
      const undeclared = check(dir, ['--allow-skip', SKIP_ARTIFACTS, '--absent', 'db']);
      assert.strictEqual(undeclared.status, 1, undeclared.stdout);
      assert.match(undeclared.stdout, /db: skipped=1 and no --allow-skip db=n was given/);
    });
  });

  test('a gate that ran checks is not absent, whatever the caller says', () => {
    withDb(3, (dir) => {
      const r = check(dir, ['--allow-skip', 'db=1,' + SKIP_ARTIFACTS, '--absent', 'db']);
      assert.strictEqual(r.status, 1, r.stdout);
      assert.match(r.stdout, /db: named --absent but it ran checks, so nothing is excused/);
      assert.match(r.stdout, /db: 4 checks in the total, baseline had 5 — a check DISAPPEARED/);
    });
  });

  test('--accept refuses --absent before anything runs: an absent gate is never recorded', () => {
    withDb(0, (dir) => {
      const r = run(dir, ['--accept', '--allow-skip', 'db=1', '--absent', 'db']);
      assert.strictEqual(r.status, 2, r.stdout);
      assert.match(r.stdout, /--absent needs --check/);
      assert.doesNotMatch(r.stdout, /> db/);
    });
  });
});

describe('gates.js — a gate\'s output is not cut off at spawnSync\'s 1 MiB default', () => {
  test('a gate printing more than 1 MiB before its GATE line still has a verdict', () => {
    // No process.exit after the write: the stream must flush on its own, as a real suite's does.
    const noise = 'process.stdout.write(("x".repeat(1023) + "\\n").repeat(2048));\n'; // 2 MiB
    withFixture(oneGate('loud'), { 'scripts/loud.js': gateScript('loud', 7, 0, 0, noise) }, (dir) => {
      const r = run(dir, []);
      assert.strictEqual(r.status, 0, r.stdout.slice(-2000) + r.stderr);
      const row = readJson(stateFile(dir, 'gates.json')).gates.loud;
      assert.strictEqual(row.missingVerdict, undefined, 'the verdict was lost in a 2 MiB stream');
      assert.deepStrictEqual([row.pass, row.fail, row.skipped], [7, 0, 0]);
    });
  });
});

describe('gates.js --slow-files: display only, and never a different verdict', () => {
  const tests = {
    't/slow.test.js': "const { test } = require('node:test');\ntest('s', async () => { await new Promise((r) => setTimeout(r, 300)); });\n",
    't/fast.test.js': "const { test } = require('node:test');\ntest('f', () => {});\ntest('g', { skip: true }, () => {});\n",
  };
  const suite = (command) => cfg([{ name: 'test', command: command || 'node --test t/slow.test.js t/fast.test.js', adapter: 'node-test' }]);
  const row = (dir) => {
    const r = readJson(stateFile(dir, 'gates.json')).gates.test;
    return [r.pass, r.fail, r.skipped, r.total];
  };

  test('with the reporter beside gates.js, the slowest file is named first and the figures do not move', () => {
    withFixture(suite(), tests, (dir) => {
      const plain = run(dir, []);
      assert.strictEqual(plain.status, 0, plain.stdout + plain.stderr);
      const without = row(dir);
      const r = run(dir, ['--slow-files', '5']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.deepStrictEqual(row(dir), without, 'adding the timing reporter changed the verdict');
      assert.deepStrictEqual(without, [2, 0, 1, 3]);
      const lines = r.stdout.split('\n');
      const at = lines.findIndex((l) => /slowest test files \(top 2/.test(l));
      assert.ok(at > 0, 'no slow-files report:\n' + r.stdout);
      assert.match(lines[at - 1], /pass=2 fail=0 skipped=1/, 'the report is not printed after the verdict line');
      assert.match(lines[at + 1], /t\/slow\.test\.js$/, 'the slowest file is not first:\n' + lines.slice(at, at + 3).join('\n'));
      assert.deepStrictEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('harness-test-timing-' + r.pid)), [],
        'the timing temp file was left behind');
    }, ['test-timing-reporter.js']);
  });

  test('without the reporter file, the gate runs unchanged and says why there is no report', () => {
    withFixture(suite(), tests, (dir) => {
      const r = run(dir, ['--slow-files', '5']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.deepStrictEqual(row(dir), [2, 0, 1, 3]);
      assert.match(r.stdout, /slowest test files: not available — test-timing-reporter\.js is not beside gates\.js/);
    });
  });

  test('a command that names its own reporter is left alone, because node pairs reporters by position', () => {
    withFixture(suite('node --test --test-reporter=tap t/slow.test.js t/fast.test.js'), tests, (dir) => {
      const r = run(dir, ['--slow-files', '5']);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.deepStrictEqual(row(dir), [2, 0, 1, 3]);
      assert.match(r.stdout, /slowest test files: not available — its command names its own reporter/);
    }, ['test-timing-reporter.js']);
  });

  test('without the flag, nothing is added and nothing is printed', () => {
    withFixture(suite(), tests, (dir) => {
      const r = run(dir, []);
      assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /slowest test files/);
    }, ['test-timing-reporter.js']);
  });
});
