// A preload for scripts/test-categorize-worker.mjs (node --import <this file>):
// the process believes it is FAKE_NOW (ISO, UTC), and its clock advances in real
// time. It lets a child-process run of the worker take the nightly in-window
// path (no --outside-window) at any hour. The database clock stays real.
const target = Date.parse(process.env.FAKE_NOW ?? "");
if (!Number.isNaN(target)) {
  const RealDate = Date;
  const offset = target - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = FakeDate;
}
