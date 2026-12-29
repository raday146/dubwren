// `just check-memory` must fail on a run that measured nothing real.
import assert from "node:assert/strict";
import { test } from "node:test";

import { faults } from "../../spikes/webaudio-sync/mix/verdict.mjs";

const good = { format: 7, appFormat: 7, errors: [], peakMb: 800, limitMb: 1200 };

test("a clean run under the limit has no fault", () => {
  assert.deepEqual(faults(good), []);
});

test("an error on a screen is a fault, also at a small peak", () => {
  const found = faults({ ...good, peakMb: 39, errors: ["Could not open the song."] });
  assert.equal(found.length, 1);
  assert.match(found[0], /Could not open the song/);
});

test("a project format other than the app's is a fault", () => {
  assert.match(faults({ ...good, format: 6 })[0], /format 6.*format 7/);
  assert.match(faults({ ...good, format: undefined })[0], /never opened/);
});

test("a peak over the limit, or none measured, is a fault", () => {
  assert.match(faults({ ...good, peakMb: 1201 })[0], /1201/);
  assert.equal(faults({ ...good, peakMb: 0 }).length, 1);
});
