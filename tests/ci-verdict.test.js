'use strict';
/* ============================================================
   ci-verdict.test.js — the CI verdict fetcher, driven end to end with a fake `gh` and `git`.

   The script takes everything it touches from outside as a dependency (the command runner, the
   clock, the verdict file, the temp folder), so every case here runs the REAL main() against a
   scripted runner and a temp verdict file. Nothing needs the GitHub CLI, a network or a repo, and
   nothing can write the real scripts/harness/gates.json: a test that did would replace the
   verdict of record with a fixture's.

   Two cases are real processes: `--self-test`, and a machine with no `gh` on its PATH, because
   "absent" is a property of the environment a process starts in and no fake can stand in for it.
   ============================================================ */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'scripts', 'harness', 'ci-verdict.js');
const { main } = require(BIN);
const { CI_KEYS } = require(path.join(ROOT, 'scripts', 'harness', 'config.js'));

const HEAD = 'a1'.repeat(20);
const OTHER = 'b2'.repeat(20);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ci-verdict-test-')));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const verdict = (over) => Object.assign({
  generatedAt: '2026-10-18T18:53:47.103Z', commit: HEAD, dirty: false, node: 'v20.1.0',
  gates: { test: { pass: 3, fail: 0, skipped: 0 }, docs: { pass: 1, fail: 0, skipped: 1 } },
}, over || {});

const CFG = (ci, project) => ({ project: Object.assign({ name: 'fixture' }, project || {}),
  ci: Object.assign({ workflow: 'CI', artifact: 'gates-json', allowSkip: {}, absent: [] }, ci || {}) });

const done = (over) => Object.assign({ databaseId: 11, status: 'completed', conclusion: 'success', url: 'https://example.invalid/runs/11', event: 'push' }, over || {});
const ok = (stdout) => ({ status: 0, stdout: stdout || '', stderr: '' });

/* A scripted machine. `runs` is what `gh run list` answers, one entry per call (the last repeats);
   `legs` is what the download lays down: { 'folder/name': verdict } or null for a single file. */
function machine(opts) {
  const o = Object.assign({ branch: 'feature/x', originHead: 'origin/main', runs: [[done()]], legs: { '': verdict() }, noGh: false, push: 0, downloadStatus: 0, view: null }, opts || {});
  const calls = [];
  const sleeps = [];
  let listed = 0;
  const outText = [];
  const errText = [];
  const gatesFile = path.join(fs.mkdtempSync(path.join(tmp, 'case-')), 'gates.json');
  const run = (cmd, args) => {
    calls.push([cmd].concat(args));
    if (cmd === 'gh' && args[0] === '--version') return o.noGh ? { status: null, error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) } : ok('gh version 2');
    if (cmd === 'git') {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return ok(HEAD + '\n');
      if (args[0] === 'rev-parse') return ok(o.branch + '\n');
      if (args[0] === 'symbolic-ref') return o.originHead ? ok(o.originHead + '\n') : { status: 1, stdout: '', stderr: '' };
      if (args[0] === 'push') return { status: o.push, stdout: '', stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') return ok(JSON.stringify(o.runs[Math.min(listed++, o.runs.length - 1)]));
    if (cmd === 'gh' && args[0] === 'run' && args[1] === 'watch') return ok();
    if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') return ok(JSON.stringify(o.view || done()));
    if (cmd === 'gh' && args[0] === 'run' && args[1] === 'download') {
      const dir = args[args.indexOf('-D') + 1];
      for (const [rel, doc] of Object.entries(o.legs || {})) {
        fs.mkdirSync(path.join(dir, rel), { recursive: true });
        fs.writeFileSync(path.join(dir, rel, 'gates.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
      }
      return { status: o.downloadStatus, stdout: '', stderr: o.downloadStatus ? 'no artifact matches' : '' };
    }
    throw new Error('unscripted call: ' + [cmd].concat(args).join(' '));
  };
  const go = (argv, cfg) => {
    const code = main(argv, { run, sleep: (ms) => sleeps.push(ms), out: (s) => outText.push(s), err: (s) => errText.push(s),
      root: tmp, gatesFile, tmpdir: tmp, cfg: cfg === undefined ? CFG() : cfg });
    return { code, out: outText.join(''), err: errText.join(''), written: fs.existsSync(gatesFile) ? JSON.parse(fs.readFileSync(gatesFile, 'utf8')) : null };
  };
  return { go, calls, sleeps, gatesFile };
}
const has = (calls, ...prefix) => calls.some((c) => prefix.every((p, i) => c[i] === p));

test('a green run: the artifact is written as it came, and the close line carries CI\'s declared skips', () => {
  const m = machine();
  const r = m.go([], CFG({ allowSkip: { mods: 1, docs: 1 }, absent: ['parity'] }));
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.written, verdict());
  assert.match(r.out, /wrote scripts\/harness\/gates\.json — CI run 11 at a1a1a1a1, node v20\.1\.0, conclusion: success/);
  assert.match(r.out, /\n {2}test pass=3 fail=0 skipped=0/);
  assert.match(r.out, /close-phase\.js <track-id> --allow-skip docs=1,mods=1 \[--phase N\] \[--archive\]/);
  // This harness's close-phase has no --absent: it is named, never passed.
  assert.doesNotMatch(r.out, /close-phase\.js[^\n]*--absent/);
  assert.match(r.out, /ci\.absent names parity/);
  assert.ok(has(m.calls, 'gh', 'run', 'download', '11', '-n', 'gates-json'), JSON.stringify(m.calls));
  assert.ok(has(m.calls, 'gh', 'run', 'list', '--workflow', 'CI', '--commit', HEAD));
});

test('the workflow and artifact names come from the config', () => {
  const m = machine();
  m.go([], CFG({ workflow: 'build.yml', artifact: 'verdict' }));
  assert.ok(has(m.calls, 'gh', 'run', 'list', '--workflow', 'build.yml'));
  assert.ok(has(m.calls, 'gh', 'run', 'download', '11', '-n', 'verdict'));
});

test('a matrix: a pattern fetches every leg, and the first by name is the verdict', () => {
  const m = machine({ legs: { 'gates-json-node22': verdict({ node: 'v22.0.0' }), 'gates-json-node20': verdict({ node: 'v20.0.0' }) } });
  const r = m.go([], CFG({ artifact: 'gates-json-node*' }));
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(has(m.calls, 'gh', 'run', 'download', '11', '-p', 'gates-json-node*'));
  assert.strictEqual(r.written.node, 'v20.0.0');
  assert.match(r.out, /leg gates-json-node20 of 2/);
});

test('a matrix with one leg about another commit writes nothing, and names the leg', () => {
  const m = machine({ legs: { 'gates-json-node20': verdict(), 'gates-json-node22': verdict({ commit: OTHER }) } });
  const r = m.go([], CFG({ artifact: 'gates-json-node*' }));
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.written, null);
  assert.match(r.err, /gates-json-node22: the artifact is about b2b2b2b2, HEAD is a1a1a1a1/);
});

test('a red run with several legs writes nothing: no one leg is the answer', () => {
  const m = machine({ runs: [[done({ conclusion: 'failure' })]], legs: { 'gates-json-node20': verdict(), 'gates-json-node22': verdict() } });
  const r = m.go([], CFG({ artifact: 'gates-json-node*' }));
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.written, null);
  assert.match(r.err, /the run is failure and holds 2 legs/);
});

test('a red run with one leg is written, for close-phase to refuse, and the exit is 1', () => {
  const m = machine({ runs: [[done({ conclusion: 'failure' })]] });
  const r = m.go([]);
  assert.strictEqual(r.code, 1);
  assert.deepStrictEqual(r.written, verdict());
  assert.match(r.out, /conclusion: failure/);
});

test('a verdict about another commit is never written', () => {
  const r = machine({ legs: { '': verdict({ commit: OTHER }) } }).go([]);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.written, null);
  assert.match(r.err, /NOT written/);
  assert.match(r.err, /about b2b2b2b2, HEAD is a1a1a1a1/);
});

test('a verdict over a dirty tree, or one that does not say, is never written', () => {
  for (const dirty of [true, undefined, 'false']) {
    const r = machine({ legs: { '': verdict({ dirty }) } }).go([]);
    assert.strictEqual(r.code, 1, String(dirty));
    assert.strictEqual(r.written, null, String(dirty));
    assert.match(r.err, /fetch the verdict of the run CI makes for it/, String(dirty));
  }
});

test('a verdict with no usable time, or one that is not JSON, is never written', () => {
  assert.strictEqual(machine({ legs: { '': verdict({ generatedAt: 'yesterday' }) } }).go([]).written, null);
  const r = machine({ legs: { '': '{ not json' } }).go([]);
  assert.strictEqual(r.written, null);
  assert.match(r.err, /no readable gates\.json/);
});

test('a run whose artifact holds no gates.json writes nothing', () => {
  const r = machine({ legs: {} }).go([]);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /holds no gates\.json/);
});

test('a download that fails is reported with gh\'s own words', () => {
  const r = machine({ downloadStatus: 1, legs: {} }).go([]);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /could not download the gates-json artifact of run 11: no artifact matches/);
});

test('pull_request runs are passed over: their gates.json describes a merge commit', () => {
  const m = machine({ runs: [[done({ databaseId: 99, event: 'pull_request' }), done({ databaseId: 11 })]] });
  const r = m.go([]);
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(has(m.calls, 'gh', 'run', 'download', '11'), 'the push run, not the pull_request run');
  const only = machine({ runs: [[done({ event: 'pull_request' })]] }).go([]);
  assert.strictEqual(only.code, 3);
  assert.match(only.err, /only 1 pull_request run/);
});

test('no run for HEAD is exit 3; --wait polls and then gives up', () => {
  const m = machine({ runs: [[]] });
  const r = m.go([]);
  assert.strictEqual(r.code, 3);
  assert.match(r.err, /no CI run for HEAD a1a1a1a1 on feature\/x/);
  assert.strictEqual(m.sleeps.length, 0);
  const w = machine({ runs: [[]] });
  assert.strictEqual(w.go(['--wait']).code, 3);
  assert.strictEqual(w.sleeps.length, 12);
});

test('--wait picks up a run that appears after the push', () => {
  const m = machine({ runs: [[], [], [done()]] });
  const r = m.go(['--wait']);
  assert.strictEqual(r.code, 0, r.err);
  assert.strictEqual(m.sleeps.length, 2);
});

test('a run still going is exit 3 without --wait, and watched to the end with it', () => {
  const going = done({ status: 'in_progress', conclusion: '' });
  const r = machine({ runs: [[going]] }).go([]);
  assert.strictEqual(r.code, 3);
  assert.match(r.err, /is in_progress.*re-run with --wait/s);
  const m = machine({ runs: [[going]], view: done() });
  const w = m.go(['--wait']);
  assert.strictEqual(w.code, 0, w.err);
  assert.ok(has(m.calls, 'gh', 'run', 'watch', '11'));
  const stuck = machine({ runs: [[going]], view: going }).go(['--wait']);
  assert.strictEqual(stuck.code, 3);
  assert.match(stuck.err, /still in_progress after the watch ended/);
});

test('--push is refused from the source branch, the detected default, and a detached HEAD, and nothing is pushed', () => {
  for (const [branch, project, originHead] of [['main', {}, 'origin/main'], ['trunk', { sourceBranch: 'trunk' }, 'origin/main'], ['HEAD', {}, 'origin/main'], ['master', {}, null]]) {
    const m = machine({ branch, originHead });
    const r = m.go(['--push'], CFG({}, project));
    assert.strictEqual(r.code, 2, branch);
    assert.ok(!has(m.calls, 'git', 'push'), branch + ' must not push');
    assert.ok(!has(m.calls, 'gh', 'run'), branch + ' must not reach CI');
  }
});

test('--push from another branch pushes it first, then fetches', () => {
  const m = machine({ branch: 'feature/x' });
  const r = m.go(['--push']);
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(has(m.calls, 'git', 'push', '-u', 'origin', 'feature/x'));
  assert.ok(m.calls.findIndex((c) => c[1] === 'push') < m.calls.findIndex((c) => c[1] === 'run'));
  const failed = machine({ push: 1 }).go(['--push']);
  assert.strictEqual(failed.code, 1);
  assert.match(failed.err, /git push failed/);
});

test('without gh the script stops first, with exit 2 and the one fact that matters', () => {
  const m = machine({ noGh: true });
  const r = m.go([]);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /GitHub CLI \(`gh`\) is not installed or not on PATH \(ENOENT\)/);
  assert.strictEqual(m.calls.length, 1, 'no command after the probe');
  assert.strictEqual(r.written, null);
});

test('an unknown flag, and a config that cannot be read, are refused with exit 2', () => {
  assert.strictEqual(machine().go(['--puch']).code, 2);
  const bad = machine().go([], null);
  assert.strictEqual(bad.code, 2);
  assert.match(bad.err, /harness\.config\.json/);
});

test('the real process, on a machine with no gh on its PATH, exits 2 and says what to install', () => {
  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) if (/^path$/i.test(k)) delete env[k];
  env.PATH = '';
  const cwd = fs.mkdtempSync(path.join(tmp, 'nogh-'));
  const r = spawnSync(process.execPath, [BIN], { cwd, encoding: 'utf8', env });
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.match(r.stderr, /ci-verdict: the GitHub CLI/);
});

test('--self-test passes', () => {
  const r = spawnSync(process.execPath, [BIN, '--self-test'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS — ci-verdict\.js self-test/);
});

test('the schema and the validator name the same keys', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema', 'harness.config.schema.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(schema.properties.ci.properties).sort(), CI_KEYS.slice().sort());
});

test('this repo\'s own config names the artifact its workflow uploads and the skips it declares', () => {
  const cfg = require(path.join(ROOT, 'scripts', 'harness', 'config.js')).load({ root: ROOT, fresh: true });
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(workflow.includes('name: ' + cfg.ci.artifact.replace('*', '${{ matrix.node }}')), 'the upload name in ci.yml matches ci.artifact');
  assert.match(workflow, /^name: (.*)$/m);
  assert.strictEqual(workflow.match(/^name: (.*)$/m)[1].trim(), cfg.ci.workflow);
  const runnerSkips = workflow.match(/RUNNER_SKIPS: (\S+)/)[1].split(',').sort();
  assert.deepStrictEqual(Object.keys(cfg.ci.allowSkip).map((g) => g + '=' + cfg.ci.allowSkip[g]).sort(), runnerSkips);
  for (const g of Object.keys(cfg.ci.allowSkip)) assert.ok(cfg.gates.some((x) => x.name === g), g + ' is a declared gate');
});
