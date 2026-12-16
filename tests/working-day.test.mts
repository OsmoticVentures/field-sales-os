import assert from "node:assert/strict";
import { workingDayIso } from "../src/lib/features/route/field-week.ts";

// Summer, PDT (UTC-7): 5:59 PM in Los Angeles is 00:59Z the next day.
assert.equal(workingDayIso(new Date("2026-07-15T00:59:00Z")), "2026-07-14");
assert.equal(workingDayIso(new Date("2026-07-15T01:00:00Z")), "2026-07-15");
// Winter, PST (UTC-8): 5:59 PM in Los Angeles is 01:59Z the next day.
assert.equal(workingDayIso(new Date("2026-12-01T01:59:00Z")), "2026-11-30");
assert.equal(workingDayIso(new Date("2026-12-01T02:00:00Z")), "2026-12-01");
// A morning read stays on its own day.
assert.equal(workingDayIso(new Date("2026-10-14T16:00:00Z")), "2026-10-14");
// Year rollover.
assert.equal(workingDayIso(new Date("2027-01-01T02:00:00Z")), "2027-01-01");
