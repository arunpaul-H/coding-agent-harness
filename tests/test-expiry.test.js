'use strict';
/* test-expiry.test.js — the expiry gate, driven as a real process in a throwaway git repo.
   Every skip token below is built by concatenation, so this file is not itself a test file
   carrying an undated skip. */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'harness', 'test-expiry.js');
const SKIP = 'it.sk' + 'ip(';
const TODAY = '2027-01-10';

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'expiry-'));
  const git = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '-q');
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  }
  git('add', '-A');
  return dir;
}
const run = (dir, ...args) => spawnSync(process.execPath, [SCRIPT, '--today', TODAY, ...args], { cwd: dir, encoding: 'utf8', windowsHide: true });
const last = (r) => r.stdout.trim().split('\n').pop();

describe('test-expiry', () => {
  test('a clean tree is three passing checks', () => {
    const r = run(repo({ 'tests/a.test.js': 'test("a", () => {});\n', 'src/a.js': SKIP + '"not a test file")\n' }));
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.strictEqual(last(r), 'GATE test-expiry pass=3 fail=0 skipped=0');
  });

  test('an expired marker is red and names the line', () => {
    const r = run(repo({ 'tests/a.test.js': '// @expires 2027-01-01 pin until the v2 header ships\ntest("pin", () => {});\n' }));
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /EXPIRED[\s\S]*tests\/a\.test\.js:1/);
    assert.strictEqual(last(r), 'GATE test-expiry pass=2 fail=1 skipped=0');
  });

  test('deleting the expired test turns it green with the SAME total', () => {
    const r = run(repo({ 'tests/b.test.js': 'test("kept", () => {});\n' }));
    assert.strictEqual(last(r), 'GATE test-expiry pass=3 fail=0 skipped=0');
  });

  test('an undated unconditional skip is red; a dated one and a conditional one are not', () => {
    const red = run(repo({ 'tests/a.test.js': SKIP + '"later", () => {});\n' }));
    assert.strictEqual(red.status, 1);
    assert.match(red.stdout, /UNDATED SKIP[\s\S]*tests\/a\.test\.js:1/);
    const dated = run(repo({ 'tests/a.test.js': '// @expires 2027-06-01 flaky on the shared runner\n' + SKIP + '"later", () => {});\n' }));
    assert.strictEqual(dated.status, 0, dated.stdout);
    const cond = run(repo({ 'tests/a.test.js': 'test("x", { sk' + 'ip: process.platform === "win32" }, () => {});\n' }));
    assert.strictEqual(cond.status, 0, cond.stdout);
  });

  test('a marker with no reason is malformed', () => {
    const r = run(repo({ 'test/x_test.py': '# @expires 2028-01-01\ndef test_x(): pass\n' }));
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /MALFORMED/);
  });

  test('a marker due within 14 days warns and stays green', () => {
    const r = run(repo({ 'tests/a.test.js': '// @expires 2027-01-15 remove after the cut-over\n' }));
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /within 14 days/);
  });

  test('bad arguments exit 2 and run nothing', () => {
    const dir = repo({ 'tests/a.test.js': '' });
    assert.strictEqual(spawnSync(process.execPath, [SCRIPT, '--today', '2027-02-30'], { cwd: dir, encoding: 'utf8' }).status, 2);
    const r = spawnSync(process.execPath, [SCRIPT, '--bogus'], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(r.status, 2);
    assert.doesNotMatch(r.stdout, /GATE/);
  });
});
