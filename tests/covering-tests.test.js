'use strict';
/* ============================================================
   covering-tests.test.js — the covering-test selector, driven as a command.

   Every case builds a REAL git repository in a temp directory, writes a harness.config.json into
   it, and runs the real scripts/harness/covering-tests.js there in a child process. What is
   under test is a process in a repo: which files it prints, what it prints on a refusal (nothing),
   and its exit code. A function called with literals reaches none of those; the pure decisions
   already have literals in `--self-test`, driven first below.

   Names in the fixtures are generic on purpose (src/, lib/, db/): the script must hold for a
   repo laid out any way, and a fixture borrowing one product's layout would pass for that layout.
   ============================================================ */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'scripts', 'harness', 'covering-tests.js');
const { tablesOf, testRootOf } = require(BIN);
const { COVERING_KEYS, MIGRATIONS_KEYS } = require(path.join(ROOT, 'scripts', 'harness', 'config.js'));

const T = (n) => 'tests/' + n + '.test.js';
const PINS = [T('pin-a'), T('pin-b')];
const MIGRATIONS = {
  dir: 'db/migrations',
  // Anchored to the line start so a commented-out statement names nothing; the lookahead rejects
  // a placeholder such as `alter table public.%I`.
  tablePattern: '^\\s*(?:create|alter)\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:only\\s+)?(?:"?\\w+"?\\.)?"?(\\w+)"?(?![\\w"%.])',
};

// The agent runtime exports its project directory and git has global state; either would make a
// case depend on the machine running it, so both are cut out of the child's environment.
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-tests-env-')));
const EMPTY_GITCONFIG = path.join(SCRATCH, 'empty.gitconfig');
fs.writeFileSync(EMPTY_GITCONFIG, '');
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));
function cleanEnv() {
  const env = Object.assign({}, process.env);
  for (const k of ['CLAUDE_PROJECT_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  return Object.assign(env, { GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG, GIT_CONFIG_NOSYSTEM: '1' });
}

function configText(over) {
  const cfg = { project: { name: 'fixture' }, gates: [{ name: 'test', command: 'node --test' }],
    coveringTests: { pins: PINS, migrations: MIGRATIONS } };
  for (const [k, v] of Object.entries(over || {})) {
    if (k === 'coveringTests') Object.assign(cfg.coveringTests, v); else cfg[k] = v;
  }
  return typeof (over || {}).raw === 'string' ? over.raw : JSON.stringify(cfg, null, 2);
}

function repo(files, over) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-')));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'init.defaultBranch=main',
      '-c', 'core.autocrlf=false'].concat(a), { cwd: root, encoding: 'utf8', env: cleanEnv() });
    assert.strictEqual(r.status, 0, 'git ' + a.join(' ') + ' failed: ' + r.stderr);
    return r.stdout.trim();
  };
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  git('init', '-q');
  if (!(over && over.noConfig)) put('harness.config.json', configText(over));
  for (const [f, text] of Object.entries(files)) put(f, text);
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  const run = (...a) => {
    const r = spawnSync(process.execPath, [BIN].concat(a), { cwd: root, encoding: 'utf8', env: cleanEnv() });
    return { status: r.status, out: r.stdout, err: r.stderr, lines: r.stdout.split('\n').filter(Boolean) };
  };
  const list = (...a) => {
    const r = run(...a);
    assert.strictEqual(r.status, 0, r.err);
    return r.lines;
  };
  return { root, git, put, base, run, list, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const pinFiles = () => Object.fromEntries(PINS.map((p) => [p, '// pin\n']));
const sorted = (a) => a.slice().sort();

function world(t, files, over) {
  const f = repo(Object.assign(pinFiles(), { [T('unrelated')]: "require('node:test');\n" }, files), over);
  t.after(f.done);
  return f;
}

function refused(r, re) {
  assert.strictEqual(r.status, 2, r.err);
  assert.strictEqual(r.out, '', 'a refusal prints no list');
  assert.match(r.err, re);
}

test('--self-test passes', () => {
  const r = spawnSync(process.execPath, [BIN, '--self-test'], { encoding: 'utf8', env: cleanEnv() });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS covering-tests self-test/);
});

test('the schema and the validator name the same keys', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema', 'harness.config.schema.json'), 'utf8'));
  const section = schema.properties.coveringTests;
  assert.deepStrictEqual(Object.keys(section.properties).sort(), COVERING_KEYS.slice().sort());
  const migrations = section.properties.migrations.oneOf.find((o) => o.type === 'object');
  assert.deepStrictEqual(Object.keys(migrations.properties).sort(), MIGRATIONS_KEYS.slice().sort());
});

test('a changed test is listed, a deleted one is not, the pins always are', (t) => {
  const f = world(t, { [T('edited')]: '//\n', [T('gone')]: '//\n' });
  f.put(T('edited'), '// edited\n');
  fs.rmSync(path.join(f.root, T('gone')));
  f.put(T('deep/brand-new'), '// untracked\n');
  assert.deepStrictEqual(f.list('--base', f.base), sorted(PINS.concat(T('edited'), T('deep/brand-new'))));
});

test('names-module: by path, without extension, by basename, by package folder, by path.join segments', (t) => {
  const f = world(t, {
    'src/widget/index.js': '//\n',
    'src/widget/gear.js': '//\n',
    [T('by-path')]: '// src/widget/gear.js\n',
    [T('by-require')]: "require('../src/widget/gear');\n",
    [T('by-base')]: "read(path.join(W, 'gear.js'));\n",
    [T('by-folder')]: "require('../src/widget');\n",
    [T('by-join')]: "require(path.join(R, 'src', 'widget', 'x'));\n",
  });
  f.put('src/widget/gear.js', '// changed\n');
  assert.deepStrictEqual(f.list('--base', f.base),
    sorted(PINS.concat(['by-base', 'by-folder', 'by-join', 'by-path', 'by-require'].map(T))));
});

test('names-module: a folder with no index file is not named by the folder alone', (t) => {
  const f = world(t, { 'lib/web/panel.js': '//\n', [T('folder-only')]: "walk('lib/web');\n", [T('named')]: "load('panel.js');\n" });
  assert.deepStrictEqual(f.list('--files', 'lib\\web\\panel.js'), sorted(PINS.concat(T('named'))));
});

test('names-module: a basename many files share does not identify one; the parent folder does', (t) => {
  const files = { [T('bare')]: '// routes.js\n', [T('qualified')]: "require('../lib/a/routes');\n" };
  for (const d of ['a', 'b', 'c', 'd']) files['lib/' + d + '/routes.js'] = '//\n';
  const f = world(t, files);
  assert.deepStrictEqual(f.list('--files', 'lib/a/routes.js'), sorted(PINS.concat(T('qualified'))));
});

test('a deleted module still pulls the tests that name it', (t) => {
  const f = world(t, { 'src/old.js': '//\n', [T('reader')]: "require('../src/old');\n" });
  fs.rmSync(path.join(f.root, 'src/old.js'));
  assert.deepStrictEqual(f.list('--base', f.base), sorted(PINS.concat(T('reader'))));
});

test('a loader is followed only when no test names the changed file itself', (t) => {
  const f = world(t, {
    'tests/fixtures/db/seed.sql': '--\n',
    'tests/fixtures/db/loader.js': "load('seed.sql');\n",
    [T('via-loader')]: "require('./fixtures/db/loader');\n",
  });
  assert.deepStrictEqual(f.list('--files', 'tests/fixtures/db/seed.sql'), sorted(PINS.concat(T('via-loader'))));
  f.put(T('direct'), "read('seed.sql');\n");
  assert.deepStrictEqual(f.list('--files', 'tests/fixtures/db/seed.sql'), sorted(PINS.concat(T('direct'))));
});

test('a data file is not a loader: what it names is not what loads it', (t) => {
  const f = world(t, {
    'src/gear.js': '//\n',
    'tests/fixtures/list.json': '["gear.js"]\n',
    [T('reads-list')]: "require('./fixtures/list.json');\n",
  });
  assert.deepStrictEqual(f.list('--files', 'src/gear.js'), sorted(PINS));
});

test('reads-fixture: by name and by the folder read whole, not by a sibling in that folder', (t) => {
  const f = world(t, {
    'tests/fixtures/sample/one.json': '{}\n',
    [T('named')]: "read('fixtures/sample/one.json');\n",
    [T('whole')]: "readdirSync(join(__dirname, 'fixtures', 'sample'));\n",
    [T('slashed')]: "walk('fixtures/sample/');\n",
    [T('sibling')]: "require('./fixtures/sample/other');\n",
  });
  const got = f.list('--files', 'tests/fixtures/sample/one.json', '--why');
  assert.deepStrictEqual(got.map((l) => l.split('\t')[0]), sorted(PINS.concat(['named', 'slashed', 'whole'].map(T))));
  assert.ok(got.includes(T('named') + '\treads-fixture: tests/fixtures/sample/one.json'), got.join('\n'));
});

test('names-table: a changed migration pulls the tests naming its tables, whole word, any case', (t) => {
  const f = world(t, {
    [T('creates')]: "q('select * from sprockets');\n",
    [T('alters')]: "q('update public.flanges set x = 1');\n",
    [T('upper')]: "q('SELECT * FROM Sprockets');\n",
    [T('longer-word')]: "q('select * from sprockets_archive');\n",
    [T('commented')]: "q('select * from ghosts');\n",
    [T('schema')]: "q('grant usage on schema public');\n",
  });
  const m = 'db/migrations/0001_x.sql';
  f.put(m, 'create table if not exists public.sprockets (id int);\nALTER TABLE ONLY "public"."flanges" add c int;\n'
    + "-- create table ghosts (id int);\ndo $$ begin execute format('alter table public.%I enable row level security', t); end $$;\n");
  const r = f.run('--base', f.base, '--why');
  assert.strictEqual(r.status, 0, r.err);
  assert.deepStrictEqual(r.lines.map((l) => l.split('\t')[0]), sorted(PINS.concat(T('creates'), T('alters'), T('upper'))));
  assert.ok(r.lines.includes(T('alters') + '\tnames-table: flanges (' + m + ')'), r.out);
});

test('names-table: a deleted migration is read from the base; with --files it cannot be, and says so', (t) => {
  const f = world(t, { 'db/migrations/0002_y.sql': 'create table gadgets (id int);\n', [T('uses')]: "q('select * from gadgets');\n" });
  fs.rmSync(path.join(f.root, 'db/migrations/0002_y.sql'));
  assert.ok(f.list('--base', f.base).includes(T('uses')));
  const r = f.run('--files', 'db/migrations/0002_y.sql');
  assert.strictEqual(r.status, 0, r.err);
  assert.ok(!r.lines.includes(T('uses')));
  assert.match(r.err, /deleted migration, its tables are unknown without --base/);
});

test('names-table: with no migrations configured the rule is off', (t) => {
  const f = world(t, { 'db/migrations/0001_x.sql': 'create table gadgets (id int);\n', [T('uses')]: "q('select * from gadgets');\n" },
    { coveringTests: { migrations: null } });
  assert.ok(!f.list('--files', 'db/migrations/0001_x.sql').includes(T('uses')));
});

test('tablesOf reads group one, strips schema and quotes, and nothing else', () => {
  assert.deepStrictEqual(tablesOf('create table "s"."a" (i int);\ncreate table b(i int);', MIGRATIONS.tablePattern), ['a', 'b']);
  assert.deepStrictEqual(tablesOf('select 1', MIGRATIONS.tablePattern), []);
});

test('testRootOf is the glob prefix before its first wildcard', () => {
  assert.strictEqual(testRootOf('tests/**/*.test.js'), 'tests');
  assert.strictEqual(testRootOf('spec/unit/*.spec.js'), 'spec/unit');
  assert.strictEqual(testRootOf('**/*.test.js'), '');
});

test('a configured test glob decides what a test is, and where tests are searched', (t) => {
  const f = world(t, {
    'src/gear.js': '//\n',
    'spec/gear.spec.js': "require('../src/gear');\n",
    [T('legacy')]: "require('../src/gear');\n",
  }, { coveringTests: { testGlob: 'spec/**/*.spec.js', pins: [] } });
  // Only spec/ is searched: the file under tests/ that also names the module is not a test here.
  assert.deepStrictEqual(f.list('--files', 'src/gear.js'), ['spec/gear.spec.js']);
});

test('the docs root is the configured one: prose there is named by path, not by every stem', (t) => {
  const f = world(t, { 'manual/setup.js': '//\n', [T('reads-setup')]: "read('manual/setup.js');\n", [T('stem-only')]: "require('../manual/setup');\n" },
    { project: { name: 'fixture', docsRoot: 'manual' } });
  assert.deepStrictEqual(f.list('--files', 'manual/setup.js'), sorted(PINS.concat(T('reads-setup'))));
});

test('the default base is the merge-base with the source branch; output is sorted, unique, one per line', (t) => {
  const f = world(t, { 'src/gear.js': '//\n', 'src/cog.js': '//\n', [T('both')]: '// src/gear src/cog\n' });
  f.put('src/gear.js', '// 1\n');
  f.put('src/cog.js', '// 2\n');
  f.git('commit', '-q', '-am', 'change');
  const r = f.run();
  assert.strictEqual(r.status, 0, r.err);
  assert.strictEqual(r.out, sorted(PINS.concat(T('both'))).join('\n') + '\n');
});

test('the source branch comes from project.sourceBranch when it is stated', (t) => {
  const f = world(t, { 'src/gear.js': '//\n', [T('reader')]: "require('../src/gear');\n" },
    { project: { name: 'fixture', sourceBranch: 'trunk' } });
  f.git('update-ref', 'refs/remotes/origin/trunk', f.base);
  f.git('update-ref', '-d', 'refs/remotes/origin/main');
  f.put('src/gear.js', '// 1\n');
  assert.deepStrictEqual(f.list(), sorted(PINS.concat(T('reader'))));
});

test('no source branch to diff against is a refusal naming the way out', (t) => {
  const f = world(t, { 'src/gear.js': '//\n' }, { project: { name: 'fixture', sourceBranch: 'trunk' } });
  f.put('src/gear.js', '// 1\n');
  refused(f.run(), /no source branch to diff against.*--base/);
});

test('--json carries the base, the changed files and the reasons', (t) => {
  const f = world(t, { 'src/gear.js': '//\n' });
  f.put('src/gear.js', '// 1\n');
  const j = JSON.parse(f.run('--base', f.base, '--json').out);
  assert.strictEqual(j.base, f.base);
  assert.deepStrictEqual(j.changed, ['src/gear.js']);
  assert.deepStrictEqual(j.tests, sorted(PINS).map((file) => ({ file, why: ['pin'] })));
});

test('an empty list is refused: nothing on stdout, exit 2', (t) => {
  const f = repo({ 'src/gear.js': '//\n', [T('unrelated')]: '//\n' }, { coveringTests: { pins: [], migrations: null } });
  t.after(f.done);
  refused(f.run('--files', 'src/gear.js'), /covering list is empty/);
  refused(f.run('--files', 'src/gear.js', '--json'), /covering list is empty/);
});

test('a missing pin is warned about by name', (t) => {
  const f = world(t, { 'src/gear.js': '//\n' });
  fs.rmSync(path.join(f.root, PINS[0]));
  const r = f.run('--files', 'src/gear.js');
  assert.strictEqual(r.status, 0, r.err);
  assert.ok(r.err.includes('pinned test ' + PINS[0] + ' is missing'), r.err);
});

test('a slipped input is refused, never turned into a pins-only list', (t) => {
  const f = world(t, {});
  refused(f.run('--files', ''), /--files needs a value/);
  refused(f.run('--files', ' , ,'), /names no file/);
  refused(f.run('--files'), /--files needs a value/);
  refused(f.run('--base', f.base), /nothing changed/);
  refused(f.run('--base', 'no-such-ref'), /git merge-base/);
  refused(f.run('--base', f.base, '--files', 'a.js'), /not both/);
  refused(f.run('--fles', 'a.js'), /unknown argument/);
});

test('a config that is missing or wrong is a refusal, not a list from the defaults', (t) => {
  const none = repo({ [T('a')]: '//\n' }, { noConfig: true });
  t.after(none.done);
  refused(none.run('--files', 'src/x.js'), /harness\.config\.json/);
  const bad = repo({ [T('a')]: '//\n' }, { raw: '{ "project": }' });
  t.after(bad.done);
  refused(bad.run('--files', 'src/x.js'), /not valid JSON/);
  const pattern = repo({ [T('a')]: '//\n' }, { coveringTests: { migrations: { dir: 'db', tablePattern: 'create table \\w+' } } });
  t.after(pattern.done);
  refused(pattern.run('--files', 'src/x.js'), /tablePattern needs a capture group/);
});

test('outside a git repository it refuses rather than guessing a tree', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'covering-bare-')));
  try {
    const r = spawnSync(process.execPath, [BIN, '--files', 'a.js'], { cwd: dir, encoding: 'utf8', env: Object.assign(cleanEnv(), { GIT_CEILING_DIRECTORIES: path.dirname(dir) }) });
    refused({ status: r.status, out: r.stdout, err: r.stderr }, /git rev-parse/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
