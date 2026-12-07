'use strict';
/* ============================================================
   covering-tests.js — the tests a diff touches, as a list `node --test` can take.

   WHY THIS EXISTS
   On a machine that cannot hold the whole suite, "run the tests for what I changed" is a
   judgement made by hand, and a hand-built list went wrong two ways: it missed a test that
   names a changed file only through a helper, and one slip of a `sed` emptied it, so the next
   `node --test` ran the WHOLE suite and nobody saw the difference. This script makes the
   list mechanical, and refuses instead of printing a list it is not sure of.

   Usage (from anywhere in the repo):
     node scripts/harness/covering-tests.js [--base <ref> | --files <a,b,...>] [--why] [--json]
   No --base and no --files: the diff against the merge-base with the repo's source branch
   (project.sourceBranch, else detected as branch-sync.js detects it). The diff is against the
   working tree, untracked files included.

   NEVER write `node --test $(node ...covering-tests.js)` bare: a refusal prints nothing, and
   an empty argument list is the whole suite. Take the list first and stop on a non-zero exit:
     list=$(node scripts/harness/covering-tests.js) || exit 1; node --test $list

   THE RULES (--why names the one that pulled each file). The generic ones need no config:
     changed-test    a changed file the test glob matches, if it still exists
     names-module    a test naming a changed file (path, path without extension, basename, parent
                     folder + basename), also through a non-test code file under the test tree
                     that names it; and a test naming the folder of a changed file when that
                     folder holds an index file, because requiring the folder loads the index
     reads-fixture   a test naming a changed non-test file under the test tree
     pin             `coveringTests.pins`: always listed, whatever changed
     names-table     `coveringTests.migrations`, when set: a test naming a table that a changed
                     migration file mentions, per its `tablePattern`
   Every search is `git grep -F`: no regex is ever built from a path.

   EXIT 0 with one path per line; EXIT 2 with NOTHING ON STDOUT on any refusal or doubt: a bad
   argument, an unreadable config, a base git cannot resolve, a diff with nothing in it, an
   empty list, an unexpected failure. An empty list is never printed, because the caller cannot
   tell it from "run everything".
   --self-test drives the pure decisions with literals.
   Zero dependencies. Configured by the `coveringTests` section of harness.config.json.
   ============================================================ */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { load } = require('./config.js');
const { globToRegExp } = require('./gates.js');
const { decideSource, CANDIDATES } = require('./branch-sync.js');

/* A basename more than this many files have (index.js, routes.js) names none of them. */
const BASENAME_HOLDERS = 3;
const CODE_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.json']);
/* What can LOAD another file. A data file (json, md) names things and requires none of them, so
   following it as a loader would only widen the list. */
const LOADER_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx']);
const INDEX_FILE = /(^|\/)index\.(js|cjs|mjs|jsx|ts|tsx)$/;

class Refusal extends Error {}

const slash = (p) => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
const zlist = (s) => s.split('\0').filter(Boolean);

function git(root, args, okStatus) {
  const ok = okStatus || [0];
  const r = spawnSync('git', ['-c', 'core.quotepath=off'].concat(args), { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || !ok.includes(r.status)) {
    throw new Refusal('git ' + args.slice(0, 3).join(' ') + ' failed: ' + (r.error ? r.error.message : String(r.stderr).trim()));
  }
  return r.stdout;
}

/* ---------- the config, turned into the few decisions the rules need ---------- */

/** The directory part of a glob before its first wildcard: the tree that holds the tests, and
    the only tree searched. '' when the glob starts with a wildcard (the whole repo). */
function testRootOf(glob) {
  const dirs = slash(glob).split('/').slice(0, -1);
  const fixed = [];
  for (const d of dirs) { if (/[*?]/.test(d)) break; fixed.push(d); }
  return fixed.join('/');
}

/** The deciders for one config. `packages` is filled by covering(): the folders holding an index. */
function contextFor(cfg) {
  const glob = slash(cfg.coveringTests.testGlob);
  const re = globToRegExp(glob);
  const testRoot = testRootOf(glob);
  const isTest = (p) => re.test(p);
  const docsRoot = slash(String(cfg.project.docsRoot)).replace(/\/+$/, '');
  return {
    testRoot, docsRoot, packages: new Set(), shared: new Set(), isTest,
    // A fixture is a file under the test tree that is not itself a test. With the tests beside
    // their modules this also names those modules; that only adds needles, never removes one.
    isFixture: (p) => testRoot !== '' && p.startsWith(testRoot + '/') && !isTest(p),
  };
}

/** The files under the test tree (tracked or new) holding any of the fixed strings. */
function grep(root, ctx, needles, opts) {
  if (!needles.length) return [];
  const args = ['grep', '-l', '-z', '-F', '--untracked'];
  if (opts && opts.word) args.push('-w');
  if (opts && opts.ignoreCase) args.push('-i');
  for (const n of needles) args.push('-e', n);
  return zlist(git(root, args.concat('--', ctx.testRoot || '.'), [0, 1]));
}

/** How a file might be named by a test: { name } the file itself, { folder } only what holds it.
    `ctx.shared` holds the basenames too many files have to identify one. */
function needlesFor(file, ctx) {
  const parts = file.split('/');
  const base = parts[parts.length - 1];
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const parent = parts.length > 1 ? parts[parts.length - 2] : '';
  const out = new Set([file]);
  const folder = new Set();
  const done = () => ({ name: [...out], folder: [...folder] });
  const quoted = (segments) => segments.map((d) => "'" + d + "'").join(', ');
  // Prose is named by its path or a basename nothing else has: "README" would pull half the suite.
  if (file.startsWith(ctx.docsRoot + '/') || ext === '.md') {
    if (!ctx.shared.has(base)) out.add(base);
    return done();
  }
  const code = CODE_EXT.has(ext) && stem !== '';
  if (code && parts.length > 1) out.add(file.slice(0, -ext.length));
  if (!ctx.shared.has(base)) out.add(base);
  if (parent) {
    out.add(parent + '/' + base);
    out.add("'" + parent + "', '" + base + "'");
    if (code) {
      out.add(parent + '/' + stem);
      out.add("'" + parent + "', '" + stem + "'");
    }
  }
  const dir = parts.slice(0, -1);
  if (ctx.isFixture(file)) {
    // tests/helpers/x.js is required as './helpers/x'; a fixture folder may be read as a whole.
    const rel = parts.slice(ctx.testRoot.split('/').length);
    const relDir = rel.slice(0, -1);
    if (code) out.add(rel.join('/').slice(0, -ext.length));
    out.add(rel.join('/'));
    if (relDir.length >= 2) {
      // Only the folder named as a whole (the quote closes after it): a rig that every test
      // requires as 'fixtures/shared/rig' is not a read of each file beside it.
      const whole = relDir.join('/');
      for (const q of ["'", '"', '`']) folder.add(whole + q).add(whole + '/' + q);
      folder.add(quoted(relDir) + ')');
    }
  } else if (code && dir.length >= 2 && ctx.packages.has(dir.join('/'))) {
    // Requiring a folder loads its index, which loads its siblings: a test that names the folder
    // alone covers a change to any file in it. Only where the folder IS such a package: a folder
    // of unrelated files is named by nearly every test and would pull the whole suite.
    folder.add(dir.join('/'));
    folder.add(quoted(dir));
  }
  return done();
}

/** The table names a migration's text mentions, per the configured pattern (group 1). Quotes and
    a schema prefix are stripped; the pattern decides what counts, comments included. */
function tablesOf(text, tablePattern) {
  const re = new RegExp(tablePattern, 'gim');
  const out = new Set();
  for (const m of String(text).matchAll(re)) {
    const name = String(m[1] === undefined ? '' : m[1]).split('.').pop().replace(/["'`[\]]/g, '').trim();
    if (name) out.add(name);
  }
  return [...out].sort();
}

function parseArgs(argv) {
  const o = { base: null, files: null, why: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--why') o.why = true;
    else if (a === '--json') o.json = true;
    else if (a === '--base' || a === '--files') {
      const v = argv[++i];
      if (v === undefined || v.trim() === '' || v.startsWith('--')) throw new Refusal(a + ' needs a value');
      o[a.slice(2)] = v;
    } else throw new Refusal('unknown argument ' + a);
  }
  if (o.base && o.files) throw new Refusal('give --base or --files, not both');
  return o;
}

/* The ref a diff is taken against when --base is absent: the source branch, named the way
   branch-sync.js names it, as its remote-tracking ref first (what the team has) then the local. */
function defaultBase(root, cfg) {
  const head = git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], [0, 1]).trim();
  const d = decideSource({ configured: cfg.project.sourceBranch, originHead: head || null });
  for (const n of d.name ? [d.name] : CANDIDATES) {
    for (const ref of ['origin/' + n, n]) {
      if (spawnSync('git', ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], { cwd: root }).status === 0) return ref;
    }
  }
  throw new Refusal('no source branch to diff against (looked for ' + (d.name || CANDIDATES.join(', ')) + '): pass --base <ref>');
}

/** { base, changed } — base is null for --files. */
function changedFiles(root, cfg, o) {
  if (o.files !== null) {
    const changed = o.files.split(',').map((s) => s.trim()).filter(Boolean).map((f) => {
      return slash(path.isAbsolute(f) ? path.relative(root, f) : f);
    });
    if (!changed.length) throw new Refusal('--files names no file');
    return { base: null, changed: [...new Set(changed)] };
  }
  const base = git(root, ['merge-base', o.base || defaultBase(root, cfg), 'HEAD']).trim();
  const changed = zlist(git(root, ['diff', '--name-only', '--no-renames', '-z', base, '--']))
    .concat(zlist(git(root, ['ls-files', '--others', '--exclude-standard', '-z'])));
  if (!changed.length) throw new Refusal('nothing changed since ' + base.slice(0, 8) + ': is the base right?');
  return { base, changed: [...new Set(changed)] };
}

/** The covering list: Map of test file -> the reasons that pulled it. */
function covering(root, cfg, input, warn) {
  const { base, changed } = input;
  const ctx = contextFor(cfg);
  const mig = cfg.coveringTests.migrations;
  const migDir = mig ? slash(mig.dir).replace(/\/+$/, '') : null;
  const isMigration = (p) => migDir !== null && p.startsWith(migDir + '/');
  const tracked = zlist(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']));
  const seen = new Map();
  for (const f of new Set(tracked.concat(changed))) {
    const b = path.posix.basename(f);
    seen.set(b, (seen.get(b) || 0) + 1);
    if (INDEX_FILE.test(f)) ctx.packages.add(path.posix.dirname(f));
  }
  ctx.shared = new Set([...seen].filter(([, n]) => n > BASENAME_HOLDERS).map(([b]) => b));
  const exists = (f) => fs.existsSync(path.join(root, f));
  const found = new Map();
  const add = (file, why) => {
    if (!exists(file)) return;
    if (!found.has(file)) found.set(file, new Set());
    found.get(file).add(why);
  };

  /* Tests naming the file or its folder. When no test names the file itself, the non-test code
     files under the test tree that do (a rig, a helper) are followed to their tests, so the
     change is not covered by nothing. Only then: following a shared harness always would pull
     most of the suite. */
  const follow = (file, why) => {
    const { name, folder } = needlesFor(file, ctx);
    for (const hit of grep(root, ctx, folder)) if (ctx.isTest(hit)) add(hit, why);
    const visited = new Set([file]);
    let layer = grep(root, ctx, name);
    while (layer.length) {
      const tests = layer.filter(ctx.isTest);
      for (const t of tests) add(t, why);
      if (tests.length) return;
      const loaders = layer.filter((h) => !visited.has(h) && ctx.isFixture(h) && LOADER_EXT.has(path.posix.extname(h)));
      for (const h of loaders) visited.add(h);
      layer = [...new Set(loaders.flatMap((h) => grep(root, ctx, needlesFor(h, ctx).name)))].filter((h) => !visited.has(h));
    }
  };

  for (const file of changed) {
    if (!exists(file) && !tracked.includes(file) && base === null) warn(file + ' does not exist (deleted, or a typo)');
    if (ctx.isTest(file)) { add(file, 'changed-test'); continue; }
    follow(file, (ctx.isFixture(file) ? 'reads-fixture: ' : 'names-module: ') + file);
    if (!isMigration(file)) continue;
    let text = null;
    if (exists(file)) text = fs.readFileSync(path.join(root, file), 'utf8');
    else if (base) text = git(root, ['show', base + ':' + file]);
    else warn(file + ': deleted migration, its tables are unknown without --base');
    for (const table of text === null ? [] : tablesOf(text, mig.tablePattern)) {
      for (const hit of grep(root, ctx, [table], { word: true, ignoreCase: true })) {
        if (ctx.isTest(hit)) add(hit, 'names-table: ' + table + ' (' + file + ')');
      }
    }
  }

  for (const p of cfg.coveringTests.pins) {
    if (exists(p)) add(p, 'pin');
    else warn('pinned test ' + p + ' is missing: renamed? fix coveringTests.pins in harness.config.json');
  }
  return found;
}

/** The pure decisions, driven with literals. */
function selfTest(out) {
  const fails = [];
  let n = 0;
  const check = (label, ok) => { n++; if (!ok) fails.push(label); };
  const refuses = (argv) => { try { parseArgs(argv); return false; } catch (e) { return e instanceof Refusal; } };
  const cfgOf = (glob, docsRoot) => ({ project: { docsRoot: docsRoot || 'docs' }, coveringTests: { testGlob: glob } });
  const ctx = contextFor(cfgOf('tests/**/*.test.js'));
  check('the test tree is the glob prefix', testRootOf('tests/**/*.test.js') === 'tests' && testRootOf('test/unit/*.js') === 'test/unit');
  check('a leading wildcard means the whole repo', testRootOf('**/*.test.js') === '');
  check('a literal glob is searched in its folder', testRootOf('tests/a.test.js') === 'tests');
  check('a test is matched at any depth, zero folders included', ctx.isTest('tests/a.test.js') && ctx.isTest('tests/x/y.test.js'));
  check('a source file or a non-test under the tree is not a test', !ctx.isTest('src/a.test.js') && !ctx.isTest('tests/a.js'));
  check('a fixture is a non-test under the tree', ctx.isFixture('tests/fixtures/a.json') && !ctx.isFixture('tests/a.test.js') && !ctx.isFixture('src/a.js'));
  check('no tree, no fixtures', !contextFor(cfgOf('**/*.test.js')).isFixture('tests/a.json'));
  const gear = needlesFor('src/widget/gear.js', ctx);
  check('a module is named by path, stem path and basename', ['src/widget/gear.js', 'src/widget/gear', 'gear.js'].every((x) => gear.name.includes(x)));
  check('a folder with no index is not named alone', gear.folder.length === 0);
  const pkg = contextFor(cfgOf('tests/**/*.test.js'));
  pkg.packages.add('src/widget');
  check('a folder holding an index is named alone', needlesFor('src/widget/gear.js', pkg).folder.includes('src/widget'));
  check('a top-level folder never is', needlesFor('src/gear.js', Object.assign(contextFor(cfgOf('tests/**/*.test.js')), { packages: new Set(['src']) })).folder.length === 0);
  const shared = contextFor(cfgOf('tests/**/*.test.js'));
  shared.shared.add('index.js');
  check('a shared basename is dropped', !needlesFor('src/widget/index.js', shared).name.includes('index.js'));
  check('...but the folder-qualified spelling stays', needlesFor('src/widget/index.js', shared).name.includes('widget/index'));
  const doc = needlesFor('docs/guide/setup.md', ctx);
  check('prose is named by path or basename only', doc.name.join() === 'docs/guide/setup.md,setup.md' && doc.folder.length === 0);
  const manual = contextFor(cfgOf('tests/**/*.test.js', 'manual'));
  check('the docs root is the configured one', needlesFor('manual/a/b.js', manual).name.length === 2 && needlesFor('manual/a/b.js', ctx).name.length > 2);
  const nested = contextFor(cfgOf('test/unit/**/*.spec.js'));
  const fx = needlesFor('test/unit/fixtures/db/seed.sql', nested);
  check('a fixture is named below a two-segment test tree', fx.name.includes('fixtures/db/seed.sql') && fx.folder.includes("fixtures/db'"));
  const pattern = '^\\s*(?:create|alter)\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:only\\s+)?(?:"?\\w+"?\\.)?"?(\\w+)"?(?![\\w"%.])';
  check('create and alter name tables, schema stripped', tablesOf('create table public.a(i int);\nALTER TABLE b add j int;', pattern).join() === 'a,b');
  check('a placeholder and a commented-out statement name none', tablesOf("-- create table c (i int);\nexecute format('alter table public.%I x', t)", pattern).length === 0);
  check('a pattern that never matches names nothing', tablesOf('select 1', pattern).length === 0);
  check('an empty --files is refused', refuses(['--files', '']));
  check('--base with --files is refused', refuses(['--base', 'a', '--files', 'b']));
  check('an unknown flag is refused', refuses(['--fles', 'a']));
  out((fails.length ? 'FAIL covering-tests self-test: ' + fails.join('; ') : 'PASS covering-tests self-test (' + n + ' checks)') + '\n');
  return fails.length ? 1 : 0;
}

function main(argv, cwd, out, err) {
  if (argv.length === 1 && argv[0] === '--self-test') return selfTest(out);
  try {
    const o = parseArgs(argv);
    const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    let cfg;
    try { cfg = load({ root, fresh: true }); } catch (e) {
      throw new Refusal('harness.config.json: ' + e.message + (e.fix ? ' (fix: ' + e.fix + ')' : ''));
    }
    const input = changedFiles(root, cfg, o);
    const found = covering(root, cfg, input, (m) => err('covering-tests: warning: ' + m + '\n'));
    const files = [...found.keys()].sort();
    if (!files.length) throw new Refusal('the covering list is empty; `node --test` with no file would run the whole suite');
    const why = (f) => [...found.get(f)].sort();
    if (o.json) {
      out(JSON.stringify({ base: input.base, changed: input.changed.slice().sort(), tests: files.map((f) => ({ file: f, why: why(f) })) }, null, 2) + '\n');
    } else {
      out(files.map((f) => (o.why ? f + '\t' + why(f).join('; ') : f)).join('\n') + '\n');
    }
    return 0;
  } catch (e) {
    // Any failure, expected or not, is a refusal: the one thing this script must not do is
    // leave stdout holding half a list while the exit code says nothing useful.
    err('covering-tests: REFUSED: ' + (e instanceof Refusal ? e.message : 'unexpected failure: ' + (e && e.message ? e.message : e)) + '\n');
    return 2;
  }
}

module.exports = { needlesFor, tablesOf, testRootOf, contextFor, parseArgs, main };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), process.cwd(), (s) => process.stdout.write(s), (s) => process.stderr.write(s));
}
