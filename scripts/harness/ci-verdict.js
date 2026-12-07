'use strict';
/* ============================================================
   ci-verdict.js — CI's gate verdict, brought home, so a phase can close without the full suite
   on a machine that cannot hold it.

   WHY THIS EXISTS
   close-phase.js refuses unless scripts/harness/gates.json describes HEAD. On a small machine a
   full `gates.js --check` takes a long while, or does not fit at all, while CI runs the SAME
   gates.js against the SAME committed baseline on every push and uploads the resulting
   gates.json as an artifact. This script fetches that file for HEAD and
   puts it where close-phase.js reads it. The suite is not run twice and its figure is not
   re-derived: the figure of record is the one CI produced.

   IT DECIDES NOTHING ABOUT GREEN OR RED. close-phase.js still runs every one of its
   preconditions against the file. What it does refuse is a verdict that would lie about what it
   describes, because writing that file here would tell close-phase something untrue:
     - a verdict about another commit
     - a verdict recorded over a dirty tree, or one that does not say
     - a verdict with no usable time, which close-phase cannot judge for staleness
     - several matrix legs when any leg is wrong, and a non-green run with more than one leg
       (writing one leg of a red run, whichever, can hand close-phase a false green)
     - --push from the source branch (below)

   Usage: node scripts/harness/ci-verdict.js [--push] [--wait]
   --push       push the current branch first (git push -u origin <branch>). REFUSED on the source
                branch (project.sourceBranch, else detected the way branch-sync.js does) and on a
                detached HEAD: a push there reaches whatever deploys from it before CI has a
                verdict, so that branch is reached by a pull request.
   --wait       if the run is still going, watch it to the end
   --self-test  drive every pure decision with literals; runs nothing and writes nothing

   Exit: 0 the verdict was written and CI's run succeeded; 1 it was written and the run was not
   green, or it could not be fetched or was refused; 2 refused before anything ran (a bad
   argument, `gh` absent, an unreadable config, a push from the source branch); 3 no verdict
   yet (no run for HEAD, or still running).
   Needs the GitHub CLI, `gh`, logged in. Absent, this stops with exit 2 and says so.
   Configured by the `ci` section of harness.config.json. Zero dependencies.
   ============================================================ */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { load, ROOT } = require('./config.js');
const { dirtyViolations } = require('./close-phase.js');
const { decideSource, CANDIDATES } = require('./branch-sync.js');

/* Beside the script, NOT configurable: close-phase.js reads the same path, and a verdict file a
   repo could re-point is a verdict with a second place to hide. */
const GATES_JSON = path.join(__dirname, 'gates.json');
/* The events whose runs record the commit's OWN sha. A pull_request run checks out a merge sha
   that is no commit anyone made, so its gates.json can never equal HEAD. */
const OWN_SHA_EVENTS = ['push', 'workflow_dispatch'];
const RUN_FIELDS = 'databaseId,status,conclusion,url,event';

/* ---------- pure decisions (every one is exercised by --self-test) ---------- */

/** Why a downloaded gates.json must NOT become this machine's verdict; empty means it may. */
function refusals(gates, head) {
  if (!gates || typeof gates !== 'object') return ['the artifact holds no readable gates.json'];
  const out = [];
  if (gates.commit !== head) out.push('the artifact is about ' + String(gates.commit).slice(0, 8) + ', HEAD is ' + head.slice(0, 8));
  // The fix line is about THIS situation: dirtyViolations' own default says to re-run the suite
  // here, which is the one thing this script exists to avoid.
  const dirty = dirtyViolations(gates, 'push the commit and fetch the verdict of the run CI makes for it');
  for (const d of dirty) out.push(d);
  if (Number.isNaN(Date.parse(gates.generatedAt))) out.push('the artifact has no generatedAt, so close-phase cannot judge staleness');
  return out;
}

/** The skips CI declares, as the --allow-skip value: { docs: 1, x: 2 } -> `docs=1,x=2`. */
const allowSkipArg = (allowSkip) => Object.keys(allowSkip || {}).sort().map((g) => g + '=' + allowSkip[g]).join(',');

/** The close-phase line for a CI verdict: CI's declared skips, and its declared-absent gates as
    `--absent`, which close-phase.js takes as a value flag (so the list is never read as the id). */
function closeLine(ci) {
  const skips = allowSkipArg(ci && ci.allowSkip);
  const absent = ((ci && ci.absent) || []).slice().sort();
  return 'node scripts/harness/close-phase.js <track-id>' + (skips ? ' --allow-skip ' + skips : '')
    + (absent.length ? ' --absent ' + absent.join(',') : '') + ' [--phase N] [--archive]';
}

/** What to say about `ci.absent`, or ''. It is on the close line; this says why it is there. */
function absentNote(ci) {
  const a = (ci && ci.absent) || [];
  return a.length ? 'ci.absent names ' + a.join(', ') + ': CI lacks their whole dependency, so the close line declares them absent.' : '';
}

/** The branches a push must not come from: the source branch, or every name it could be when it
    is only guessed. */
function protectedBranches(sourceBranch, originHead) {
  const d = decideSource({ configured: sourceBranch, originHead: originHead || null });
  return new Set(d.name ? [d.name] : CANDIDATES);
}

/** Why --push is refused from this branch, or null. */
function pushRefusal(branch, sourceBranch, originHead) {
  if (!branch || branch === 'HEAD') return 'refusing to push a detached HEAD: there is no branch to name. Check one out, then --push.';
  if (protectedBranches(sourceBranch, originHead).has(branch)) {
    return 'refusing to push ' + branch + ': it is the source branch, and a push there reaches whatever deploys from it before CI has a verdict. Branch first, then --push.';
  }
  return null;
}

/** The newest run that can describe HEAD. `runs` is newest first. CI's push and
    workflow_dispatch runs record the commit's own sha, so the newest of THEM wins: a dispatched
    re-run is newer than the push run for the same commit. { run, skipped } where
    skipped counts the pull_request runs passed over. */
function pickRun(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const own = list.filter((r) => OWN_SHA_EVENTS.includes(r.event));
  return { run: own[0] || null, skipped: list.length - own.length };
}

/** A name with a star is a pattern: a matrix that uploads one file per leg. */
const isPattern = (artifact) => String(artifact).includes('*');

/** The `gh run download` arguments. -n and -p lay files out differently (one artifact lands in
    the directory itself, several in a folder each), so the caller walks the directory. */
function downloadArgs(runId, artifact, dir) {
  return ['run', 'download', String(runId), isPattern(artifact) ? '-p' : '-n', artifact, '-D', dir];
}

/** Every gates.json under a directory: [{ file, label }], label the artifact folder it sat in. */
function findGates(dir, fallbackLabel) {
  const out = [];
  const walk = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else if (e.name === 'gates.json') out.push({ file: path.join(abs, e.name), label: rel || fallbackLabel });
    }
  };
  walk(dir, '');
  return out.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

/** Which leg becomes the verdict, from [{ label, gates }] and the run's conclusion. Every leg
    must pass refusals(). A red run with more than one leg writes nothing: any single leg could
    be the green one, and close-phase would read it as the run's answer. On a green run the legs
    agree by definition and the first by name is taken, named in the output. */
function chooseLeg(legs, conclusion, head) {
  if (!legs.length) return { leg: null, problems: ['the run holds no gates.json in the artifact'] };
  const problems = [];
  for (const l of legs) for (const p of refusals(l.gates, head)) problems.push((legs.length > 1 ? l.label + ': ' : '') + p);
  if (problems.length) return { leg: null, problems };
  if (legs.length > 1 && conclusion !== 'success') {
    return { leg: null, problems: ['the run is ' + conclusion + ' and holds ' + legs.length + ' legs (' + legs.map((l) => l.label).join(', ')
      + '): no one of them is the run\'s answer. Open the run, or set ci.artifact to the one leg that matters.'] };
  }
  return { leg: legs[0], problems: [] };
}

function selfTest() {
  const f = [];
  let CHECKS = 0;
  const eq = (name, got, want) => { CHECKS++; if (JSON.stringify(got) !== JSON.stringify(want)) f.push(name + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); };
  const H = 'a'.repeat(40);
  const ok = { commit: H, dirty: false, generatedAt: '2026-10-18T18:53:47.103Z', gates: {} };
  eq('a clean verdict at HEAD is accepted', refusals(ok, H), []);
  eq('another commit is refused', refusals(Object.assign({}, ok, { commit: 'b'.repeat(40) }), H).length, 1);
  eq('a dirty tree is refused', refusals(Object.assign({}, ok, { dirty: true }), H).length, 1);
  eq('...and its fix line is about CI, not a local re-run', /fetch the verdict of the run CI makes/.test(refusals(Object.assign({}, ok, { dirty: true }), H)[0]), true);
  eq('an absent dirty flag is NOT clean', refusals(Object.assign({}, ok, { dirty: undefined }), H).length, 1);
  eq('no generatedAt is refused', refusals(Object.assign({}, ok, { generatedAt: undefined }), H).length, 1);
  eq('nothing readable is refused', refusals(null, H).length, 1);
  eq('the close line carries CI\'s skips, sorted', closeLine({ allowSkip: { mods: 1, docs: 2 } }),
    'node scripts/harness/close-phase.js <track-id> --allow-skip docs=2,mods=1 [--phase N] [--archive]');
  eq('no skips, no flag', closeLine({ allowSkip: {} }), 'node scripts/harness/close-phase.js <track-id> [--phase N] [--archive]');
  eq('absent rides on the close line', / --absent x,y /.test(closeLine({ allowSkip: {}, absent: ['y', 'x'] })), true);
  eq('...and is left off when empty', /absent/.test(closeLine({ allowSkip: {}, absent: [] })), false);
  eq('absent is named when set', /names parity/.test(absentNote({ absent: ['parity'] })), true);
  eq('...and silent when empty', absentNote({ absent: [] }), '');
  eq('a push from the stated source branch is refused', /source branch/.test(pushRefusal('trunk', 'trunk', 'main')), true);
  eq('a push from the published default is refused', /source branch/.test(pushRefusal('main', undefined, 'main')), true);
  eq('with nothing known every usual name is refused', ['main', 'master', 'trunk', 'default'].every((b) => pushRefusal(b, undefined, null)), true);
  eq('a feature branch may be pushed', pushRefusal('feature/x', undefined, 'main'), null);
  eq('a detached HEAD is refused', /detached/.test(pushRefusal('HEAD', undefined, 'main')), true);
  eq('a stated source branch makes main an ordinary branch', pushRefusal('main', 'trunk', 'main'), null);
  eq('the newest own-sha run wins', pickRun([{ event: 'workflow_dispatch', databaseId: 3 }, { event: 'push', databaseId: 2 }]).run.databaseId, 3);
  eq('a pull_request run is passed over, and counted', pickRun([{ event: 'pull_request', databaseId: 9 }, { event: 'push', databaseId: 2 }]), { run: { event: 'push', databaseId: 2 }, skipped: 1 });
  eq('only pull_request runs is no run', pickRun([{ event: 'pull_request' }]), { run: null, skipped: 1 });
  eq('a pattern downloads by -p', downloadArgs(7, 'gates-json-node*', 'd').slice(3, 5), ['-p', 'gates-json-node*']);
  eq('a plain name downloads by -n', downloadArgs(7, 'gates-json', 'd').slice(3, 5), ['-n', 'gates-json']);
  const leg = (label, over) => ({ label, gates: Object.assign({}, ok, over || {}) });
  eq('one green leg is the verdict', chooseLeg([leg('a')], 'success', H).leg.label, 'a');
  eq('two green legs: the first by name', chooseLeg([leg('a'), leg('b')], 'success', H).leg.label, 'a');
  eq('a leg about another commit refuses all', chooseLeg([leg('a'), leg('b', { commit: 'c'.repeat(40) })], 'success', H).leg, null);
  eq('...and names the leg', /^b: /.test(chooseLeg([leg('a'), leg('b', { commit: 'c'.repeat(40) })], 'success', H).problems[0]), true);
  eq('a red run with two legs writes none', chooseLeg([leg('a'), leg('b')], 'failure', H).leg, null);
  eq('a red run with one leg still writes it, for close-phase to refuse', chooseLeg([leg('a')], 'failure', H).leg.label, 'a');
  eq('no leg at all is a problem', chooseLeg([], 'success', H).problems.length, 1);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-verdict-self-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'b'));
    fs.mkdirSync(path.join(tmp, 'a'));
    fs.writeFileSync(path.join(tmp, 'b', 'gates.json'), '{}');
    fs.writeFileSync(path.join(tmp, 'a', 'gates.json'), '{}');
    fs.writeFileSync(path.join(tmp, 'other.json'), '{}');
    eq('legs are found under any folder and ordered by it', findGates(tmp, 'x').map((l) => l.label), ['a', 'b']);
    fs.rmSync(path.join(tmp, 'a'), { recursive: true });
    fs.rmSync(path.join(tmp, 'b'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'gates.json'), '{}');
    eq('a lone file takes the artifact\'s name', findGates(tmp, 'gates-json').map((l) => l.label), ['gates-json']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (f.length) { console.error('SELF-TEST FAIL\n  ' + f.join('\n  ')); process.exit(1); }
  console.log('PASS — ci-verdict.js self-test (' + CHECKS + ' checks)');
}

/* ---------- main ---------- */
class Stop extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

/** Everything the run touches from outside is a dependency, so a test drives it with fakes and
    never needs `gh`, a network or the real verdict file:
      run(cmd, args, opts)  -> { status, stdout, stderr, error }   (spawnSync's shape)
      sleep(ms), out(text), err(text), root, gatesFile, tmpdir, cfg (a loaded config) */
function main(argv, deps) {
  const d = Object.assign({
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    root: ROOT, gatesFile: GATES_JSON, tmpdir: os.tmpdir(), cfg: null, run: null,
  }, deps);
  const run = d.run || ((cmd, a, opts) => spawnSync(cmd, a, Object.assign({ cwd: d.root, encoding: 'utf8' }, opts)));
  const say = (s) => d.out(s + '\n');
  try {
    return go(argv, d, run, say);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    d.err('ci-verdict: ' + e.message + '\n');
    return e.code;
  }
}

function go(argv, d, run, say) {
  const flags = new Set();
  for (const a of argv) {
    if (a !== '--push' && a !== '--wait') throw new Stop(2, 'unknown argument ' + a + ' (usage: ci-verdict.js [--push] [--wait])');
    flags.add(a);
  }
  const wait = flags.has('--wait');

  // BEFORE any git or config work: a machine with no `gh` gets the one fact that matters, not a
  // stack trace from the second command.
  const probe = run('gh', ['--version']);
  if (probe.error || probe.status !== 0) {
    throw new Stop(2, 'the GitHub CLI (`gh`) is not installed or not on PATH' + (probe.error ? ' (' + (probe.error.code || probe.error.message) + ')' : '')
      + '. This script reads CI through it: install gh and run `gh auth login`, or run the gates here.');
  }

  let cfg = d.cfg;
  if (!cfg) {
    try { cfg = load({ root: d.root, fresh: true }); } catch (e) {
      throw new Stop(2, 'harness.config.json: ' + e.message + (e.fix ? ' (fix: ' + e.fix + ')' : ''));
    }
  }
  const ci = cfg.ci;

  const git = (a) => run('git', a);
  const head = String(git(['rev-parse', 'HEAD']).stdout || '').trim();
  const branch = String(git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
  if (!head) throw new Stop(2, 'cannot read HEAD: is this a git repository?');

  if (flags.has('--push')) {
    const originHead = String(git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).stdout || '').trim();
    const no = pushRefusal(branch, cfg.project.sourceBranch, originHead.replace(/^origin\//, ''));
    if (no) throw new Stop(2, no);
    const p = run('git', ['push', '-u', 'origin', branch], { stdio: 'inherit' });
    if (p.status !== 0) throw new Stop(1, 'git push failed');
  }

  /** `gh <a> --json ...`, parsed; a failure stops, naming gh's own words. */
  const ghJson = (a) => {
    const r = run('gh', a.concat(['--json', RUN_FIELDS]));
    if (r.error || r.status !== 0) {
      throw new Stop(1, 'gh ' + a.slice(0, 2).join(' ') + ' failed: ' + (String(r.stderr || '') + (r.error ? r.error.message : '')).trim() + ' (is gh logged in? `gh auth status`)');
    }
    try { return JSON.parse(r.stdout || 'null'); } catch { throw new Stop(1, 'gh ' + a.slice(0, 2).join(' ') + ' printed something that is not JSON'); }
  };
  const findRun = () => pickRun(ghJson(['run', 'list', '--workflow', ci.workflow, '--commit', head, '--limit', '10']) || []);

  let found = findRun();
  // A run appears a few seconds after the push that triggers it.
  for (let i = 0; !found.run && wait && i < 12; i++) { d.sleep(10000); found = findRun(); }
  let current = found.run;
  if (!current) {
    throw new Stop(3, 'no ' + ci.workflow + ' run for HEAD ' + head.slice(0, 8) + ' on ' + (branch || '?') + (found.skipped
      ? ' (only ' + found.skipped + ' pull_request run(s), whose gates.json describes a merge commit and never HEAD)' : '')
      + '. Push it first: --push (never from the source branch).');
  }

  if (current.status !== 'completed') {
    if (!wait) throw new Stop(3, 'CI run ' + current.databaseId + ' is ' + current.status + ': ' + current.url + '\n  re-run with --wait, or again when it ends.');
    say('watching CI run ' + current.databaseId + ' (' + current.url + ')');
    run('gh', ['run', 'watch', String(current.databaseId), '--interval', '30'], { stdio: 'inherit' });
    const again = ghJson(['run', 'view', String(current.databaseId)]);
    current = again || current;
    if (current.status !== 'completed') throw new Stop(3, 'CI run ' + current.databaseId + ' is still ' + current.status + ' after the watch ended: ' + current.url);
  }

  const dir = fs.mkdtempSync(path.join(d.tmpdir, 'ci-verdict-'));
  let legs = [];
  let dl;
  try {
    dl = run('gh', downloadArgs(current.databaseId, ci.artifact, dir));
    legs = findGates(dir, ci.artifact).map((l) => {
      let gates = null;
      try { gates = JSON.parse(fs.readFileSync(l.file, 'utf8')); } catch { /* refusals() names it */ }
      return { label: l.label, gates };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (dl.status !== 0) throw new Stop(1, 'could not download the ' + ci.artifact + ' artifact of run ' + current.databaseId + ': ' + String(dl.stderr || '').trim());

  const chosen = chooseLeg(legs, current.conclusion, head);
  if (!chosen.leg) throw new Stop(1, 'NOT written to ' + path.relative(d.root, d.gatesFile).split(path.sep).join('/') + ':\n  x ' + chosen.problems.join('\n  x '));
  const gates = chosen.leg.gates;
  fs.writeFileSync(d.gatesFile, JSON.stringify(gates, null, 2) + '\n');

  say('wrote scripts/harness/gates.json — CI run ' + current.databaseId + ' at ' + head.slice(0, 8) + ', node ' + gates.node
    + (legs.length > 1 ? ', leg ' + chosen.leg.label + ' of ' + legs.length : '') + ', conclusion: ' + current.conclusion);
  for (const [n, g] of Object.entries(gates.gates || {})) say('  ' + n + ' pass=' + g.pass + ' fail=' + g.fail + ' skipped=' + g.skipped);
  const note = absentNote(ci);
  if (note) say('\n' + note);
  say('\nclose with:\n  ' + closeLine(ci));
  return current.conclusion === 'success' ? 0 : 1;
}

module.exports = { refusals, closeLine, absentNote, pushRefusal, pickRun, downloadArgs, findGates, chooseLeg, main };

if (require.main === module) {
  if (process.argv.slice(2).includes('--self-test')) selfTest();
  else process.exitCode = main(process.argv.slice(2));
}
