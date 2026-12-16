import assert from "node:assert/strict";
import { placeByTime } from "../src/lib/features/route/calendar.ts";
import { haversineMatrix, haversineMiles, optimizedStopOrder } from "../src/lib/features/route/route-optimize.ts";
import { keepLocks, optimizeDay, placeStop, scheduleOf, type DayPlan, type Pt } from "../src/lib/features/route/lock-plan.ts";
import type { DriveLeg, RouteStopView } from "../src/lib/features/route/types.ts";

// Wednesday Dec 16, 11:40 AM, leaving Santa Barbara with one stop made. The
// road minutes are the network's own for these places.
const at: Record<string, Pt> = {
  here: { lat: 34.35, lng: -119.45 },
  vasari: { lat: 34.2831242, lng: -119.3034647 },
  tacos: { lat: 34.2758781, lng: -119.2905097 },
  earth: { lat: 34.0534593, lng: -118.462863 },
  mccarthy: { lat: 34.0522713, lng: -118.4736083 },
  home: { lat: 33.8845071, lng: -118.3977038 },
};
const road: Record<string, [number, number]> = {
  "here>vasari": [13, 12], "here>tacos": [16, 13], "here>earth": [84, 71], "here>mccarthy": [84, 71],
  "vasari>tacos": [6, 2], "tacos>vasari": [6, 2],
  "vasari>earth": [74, 61], "earth>vasari": [76, 61], "vasari>mccarthy": [75, 60], "mccarthy>vasari": [76, 61],
  "tacos>earth": [74, 60], "earth>tacos": [75, 60], "tacos>mccarthy": [75, 59], "mccarthy>tacos": [75, 59],
  "earth>mccarthy": [2, 1], "mccarthy>earth": [2, 1],
  "earth>home": [22, 16], "mccarthy>home": [23, 17], "vasari>home": [90, 77], "tacos>home": [90, 76],
};
const nameOf = (p: Pt) => Object.keys(at).find((k) => at[k].lat === p.lat && at[k].lng === p.lng)!;
const leg = (a: Pt, b: Pt): DriveLeg => {
  const [free, miles] = nameOf(a) === nameOf(b) ? [0, 0] : (road[`${nameOf(a)}>${nameOf(b)}`] ?? road[`${nameOf(b)}>${nameOf(a)}`]);
  return { freeFlowMinutes: free, minutes: free * 1.35, miles };
};
const account = (id: string, hours: [string, string] = ["07:00", "18:00"], more: object = {}): RouteStopView =>
  ({ id, ...(at[id] ?? { lat: 34, lng: -118 }), type: "account", account: { id, tier: null, business_hours: { wed: [hours] }, trailing_12m_revenue: null, lifetime_revenue: null, ...more } }) as unknown as RouteStopView;
const tacos = { id: "tacos", ...at.tacos, type: "custom", custom: { id: "tacos", kind: "lunch", label: "Beach House Tacos", address: "", ...at.tacos } } as RouteStopView;
const vasari = account("vasari", ["08:00", "16:00"]);
const earth = account("earth");
const mccarthy = account("mccarthy");
const ids = (o: RouteStopView[]) => o.map((s) => s.id);
const day = [vasari, tacos, earth, mccarthy];
const plan = (over: Partial<DayPlan> = {}): DayPlan => ({
  leg, start: at.here, end: at.home, prefs: { depart: "11:40", dwellMinutes: 30, lunchMinutes: 45 }, dayISO: "2026-12-16",
  times: { mccarthy: "14:30" }, lunchOff: false, dayStops: day, holds: [], notBefore: 700, ...over,
});
const late = (o: RouteStopView[], p: DayPlan) => [...scheduleOf(o, p).missedAnchors].sort();

// What he saw: the old Optimize ordered by distance from the morning's 9:00
// leave time on a straight-line clock, and the screen showed the lock late.
{
  const santaBarbara = { lat: 34.418, lng: -119.6999 };
  const rest = [vasari, tacos, earth];
  const o = optimizedStopOrder(haversineMatrix([santaBarbara, ...rest, at.home]), 3, true, true).map((i) => rest[i].id);
  const old = placeByTime(o, [{ entry: "mccarthy", at: 870 }], (e) => at[e as string], santaBarbara, 540, 30) as string[];
  const order = old.map((id) => day.find((s) => s.id === id)!);
  assert.deepEqual(late(order, plan()), ["mccarthy"], "the old order breaks the lock on the screen's clock");
}

// Optimize keeps 2:30 and leaves the lock itself alone.
{
  const p = plan();
  const frozen = JSON.stringify(p.times);
  const got = optimizeDay(day, p);
  assert.deepEqual(late(got, p), []);
  assert.deepEqual(ids(got), ["vasari", "mccarthy", "earth", "tacos"]);
  assert.equal(JSON.stringify(p.times), frozen);
  const row = scheduleOf(got, p).rows[1];
  assert.equal(row.arrive, 870);
}

// The same rule without Optimize (drag, add, mark done), lunch included.
{
  const p = plan();
  const got = keepLocks(day, p);
  assert.deepEqual(late(got, p), []);
  assert.equal(got.length, day.length);
  assert.equal(keepLocks(got, p), got, "a day that keeps its locks is left as it is");
  // Dragged behind everything, the locked stop comes back.
  assert.deepEqual(late(keepLocks([tacos, vasari, earth, mccarthy], p), p), []);
  // An added stop never lands where it makes the lock late.
  const added = placeStop([vasari, mccarthy, tacos], earth, p);
  assert.deepEqual(late(added, p), []);
  assert.equal(added.length, 4);
}

// The stop he dragged ahead stays ahead when another one can give way.
{
  const near = (id: string) => ({ ...account(id), ...at.vasari }) as RouteStopView;
  const [a, b] = [near("a"), near("b")];
  const short = { lunchOff: true, prefs: { depart: "11:40", dwellMinutes: 25, lunchMinutes: 45 } };
  const p = plan({ ...short, dayStops: [a, b, mccarthy] });
  assert.deepEqual(late([a, b, mccarthy], p), []);
  const c = near("c");
  const q = plan({ ...short, dayStops: [a, b, c, mccarthy] });
  const got = keepLocks([c, a, b, mccarthy], q, "c");
  assert.deepEqual(late(got, q), []);
  assert.equal(ids(got)[0], "c");
}

// Several locks: all kept, in time order, from any order the day was in.
{
  const p = plan({ times: { tacos: "12:30", mccarthy: "15:00", earth: "15:45" } });
  for (const o of [day, [mccarthy, earth, tacos, vasari], [earth, vasari, mccarthy, tacos]]) {
    for (const got of [optimizeDay(o, p), keepLocks(o, p)]) {
      assert.deepEqual(late(got, p), [], ids(o).join());
      assert.deepEqual(ids(got).filter((i) => i !== "vasari"), ["tacos", "mccarthy", "earth"]);
    }
  }
}

// Out of reach even driven to directly: it goes next, its time untouched.
{
  const p = plan({ times: { mccarthy: "12:30" } });
  for (const got of [optimizeDay(day, p), keepLocks(day, p)]) {
    assert.equal(ids(got)[0], "mccarthy");
    assert.deepEqual(late(got, p), ["mccarthy"]);
    assert.equal(got.length, 4);
  }
  assert.equal(p.times.mccarthy, "12:30");
  // It never costs a lock that can be kept.
  const two = plan({ times: { vasari: "12:15", mccarthy: "12:45" } });
  assert.deepEqual(late(optimizeDay(day, two), two), ["mccarthy"]);
  assert.deepEqual(late(keepLocks(day, two), two), ["mccarthy"]);
}

// Against every order there is: no lock is late when some order keeps it.
{
  const perms = <T,>(a: T[]): T[][] => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((r) => [x, ...r])));
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const rough = (a: Pt, b: Pt): DriveLeg => {
    const miles = haversineMiles(a, b) * 1.28;
    return { miles, freeFlowMinutes: miles * 1.6, minutes: miles * 2.1 };
  };
  let kept = 0;
  for (let run = 0; run < 120; run++) {
    const stops = Array.from({ length: 6 }, (_, i) => ({ ...account(`s${i}`), lat: 34 + rnd() * 0.5, lng: -118.6 + rnd() * 0.8 }) as RouteStopView);
    const times: Record<string, string> = {};
    for (let i = 0; i < 1 + (run % 3); i++) times[`s${i}`] = `${String(10 + Math.floor(rnd() * 5)).padStart(2, "0")}:${rnd() < 0.5 ? "00" : "30"}`;
    const p = plan({ leg: rough, start: { lat: 34.2, lng: -118.3 }, times, dayStops: stops, prefs: { depart: "09:00", dwellMinutes: 30, lunchMinutes: 45 }, notBefore: 540 });
    const fewest = Math.min(...perms(stops).map((o) => late(o, p).length));
    assert.equal(late(optimizeDay(stops, p), p).length, fewest, `optimize, run ${run}`);
    const k = keepLocks(stops, p);
    assert.deepEqual([...ids(k)].sort(), [...ids(stops)].sort());
    if (fewest === 0) {
      kept++;
      assert.deepEqual(late(k, p), [], `keep, run ${run}`);
    }
  }
  assert.ok(kept > 30);
}

console.log("lock-plan ok");
