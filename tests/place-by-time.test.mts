import assert from "node:assert/strict";
import { placeByTime } from "../src/lib/features/route/calendar.ts";

// Wednesday Dec 2: out of Simi Valley at 8:50, Alchepharma Orcutt locked at 10:00.
const pts: Record<string, { lat: number; lng: number }> = {
  merit: { lat: 34.2723726, lng: -118.5005605 }, // Granada Hills
  orcutt: { lat: 34.8635488, lng: -120.418235 },
  parrots: { lat: 34.1682138, lng: -118.6094632 }, // Woodland Hills
  stalzer: { lat: 34.1696878, lng: -118.6130551 },
  nipomo: { lat: 35.0350067, lng: -120.4868388 },
};
const start = { lat: 34.2834055, lng: -118.7813079 };
const pointOf = (e: unknown) => pts[e as string] ?? null;

// A lock no slot can reach goes first: the leave time moves back to meet it.
let got = placeByTime(["merit", "parrots", "stalzer", "nipomo"], [{ entry: "orcutt", at: 600 }], pointOf, start, 530, 30);
assert.deepEqual(got, ["orcutt", "merit", "parrots", "stalzer", "nipomo"]);

// A lock late in the day goes in the latest slot that still reaches it,
// the drive into it counted.
got = placeByTime(["merit", "parrots", "stalzer"], [{ entry: "orcutt", at: 15 * 60 }], pointOf, start, 530, 30);
assert.equal(got.indexOf("orcutt") > 0, true);
assert.deepEqual(got.filter((e) => e !== "orcutt"), ["merit", "parrots", "stalzer"]);

// Never ahead of a stop held earlier, never behind one held later.
const held: Record<string, number> = { merit: 9 * 60 + 30, nipomo: 17 * 60 };
const timeOf = (e: unknown) => held[e as string] ?? null;
got = placeByTime(["merit", "parrots", "nipomo"], [{ entry: "orcutt", at: 10 * 60 }], pointOf, start, 530, 30, timeOf);
assert.equal(got.indexOf("orcutt") > got.indexOf("merit"), true);
assert.equal(got.indexOf("orcutt") < got.indexOf("nipomo"), true);

// Local stops a lock can follow stay ahead of it.
got = placeByTime(["parrots", "stalzer"], [{ entry: "merit", at: 11 * 60 }], pointOf, start, 530, 30);
assert.deepEqual(got, ["parrots", "stalzer", "merit"]);

console.log("place-by-time ok");
