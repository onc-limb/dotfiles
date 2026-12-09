// Replays a step path through TAKT's own CycleDetector and prints the index of
// the first transition the loop monitors stop (or null), for
// takt/tests/test_workflows.py.
//
//   node cycle-probe.mjs <takt package dir> '<monitors JSON>' '<[[step, next], ...] JSON>'
const [pkg, monitors, path] = process.argv.slice(2);
const { CycleDetector } = await import(`${pkg}/dist/core/workflow/engine/cycle-detector.js`);
const detector = new CycleDetector(JSON.parse(monitors));
let stopped = null;
JSON.parse(path).some(([step, next], index) => {
  if (detector.recordAndCheck(step, next).triggered) {
    stopped = index;
    return true;
  }
  return false;
});
console.log(JSON.stringify(stopped));
