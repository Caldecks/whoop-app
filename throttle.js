// Run a job at most once every `everyMs`, and always once more after the last request.
// Used to keep screen redraws and log saving from running on every Bluetooth packet
// (about 40 a second during a sync), which made the phone hot (2026-12-21).
//
// throttle.request() - "something changed, redraw soon"
// throttle.flush()   - run now if a request is waiting (e.g. when the app is closing)
export function makeThrottle(job, everyMs, { now = () => Date.now(), later = setTimeout } = {}) {
  let lastRun = -Infinity;
  let waiting = false; // a run is planned
  let pending = false; // something changed since the last run

  function run() {
    waiting = false;
    if (!pending) return;
    pending = false;
    lastRun = now();
    job();
  }

  return {
    request() {
      pending = true;
      if (waiting) return;
      waiting = true;
      const wait = Math.max(0, lastRun + everyMs - now());
      later(run, wait);
    },
    flush() {
      if (pending) run();
    },
  };
}
