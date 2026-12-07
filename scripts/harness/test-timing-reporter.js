'use strict';
/* A second node:test reporter, run BESIDE the primary one a `node --test` gate's verdict
   is read from (scripts/harness/gates.js, `--slow-files`). It writes one `<ms>\t<file>`
   row per test file to its own --test-reporter-destination, so the runner can print the
   slowest files without touching the stream the verdict is read from. Zero dependencies.

   A file's figure is the sum of its TOP-LEVEL tests' duration_ms: the time its tests ran,
   not the time node took to load and spawn the file. Good enough to find the slow ones,
   which is all it is for. It never fails the run: a bad event is skipped, not thrown,
   because a display aid that can turn a green suite red is a gate nobody declared. */
module.exports = async function* testTimingReporter(source) {
  const perFile = new Map();
  for await (const event of source) {
    try {
      if ((event.type !== 'test:pass' && event.type !== 'test:fail') || !event.data) continue;
      const d = event.data;
      if (d.nesting !== 0 || !d.file) continue;
      const ms = d.details && typeof d.details.duration_ms === 'number' ? d.details.duration_ms : 0;
      perFile.set(d.file, (perFile.get(d.file) || 0) + ms);
    } catch (e) { /* a malformed event must not turn a green run red */ }
  }
  for (const [file, ms] of perFile) yield ms.toFixed(1) + '\t' + file + '\n';
};
