/**
 * The order of a day around its locked times. A locked time is a hard
 * limit: no order is returned that makes a locked stop late when one that
 * keeps it exists, and the time itself is never touched. Everything else on
 * the day moves around it.
 *
 * Every candidate order is priced by buildSchedule, the clock the screen
 * shows, so a plan that keeps a lock reads as kept. Pure: no fetch, no state.
 */
import { optimizedStopOrder, type Matrix } from "./route-optimize";
import { buildSchedule, minutesOfDay, type Schedule } from "./schedule";
import { LUNCH_FROM_MINUTES, LUNCH_UNTIL_MINUTES, type DriveLeg, type RouteSchedulePrefs, type RouteStopView } from "./types";
import type { CalendarHold } from "./calendar";

export type Pt = { lat: number; lng: number };

export type DayPlan = {
  /** The road leg between two points. */
  leg: (a: Pt, b: Pt) => DriveLeg;
  start: Pt | null;
  end: Pt | null;
  prefs: RouteSchedulePrefs;
  dayISO: string;
  /** Stop id to its locked "HH:MM". */
  times: Record<string, string>;
  lunchOff: boolean;
  /** The whole day, done stops too. */
  dayStops: RouteStopView[];
  holds: CalendarHold[];
  /** Today: now, in minutes. Zero on a planned day. */
  notBefore: number;
};

export const lockOf = (times: Record<string, string>, id: string): number | null =>
  /^\d{1,2}:\d{2}$/.test(times[id] ?? "") ? minutesOfDay(times[id]) : null;

/** What an order costs, most important first: locked stops late, minutes
 *  late, stops reached closed, then the length of the day. */
type Cost = [late: number, lateBy: number, closed: number, day: number];

const less = (a: Cost, b: Cost) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i] - 1e-6) return true;
    if (a[i] > b[i] + 1e-6) return false;
  }
  return false;
};
const isLunch = (s: RouteStopView) => s.type === "custom" && s.custom.kind === "lunch";
const isHotel = (s: RouteStopView | undefined) => s?.type === "custom" && s.custom.kind === "hotel";

export function scheduleOf(order: RouteStopView[], plan: DayPlan): Schedule {
  // A Lunch with no place picked sits at the stop before it.
  const at: Pt[] = [];
  order.forEach((s, i) => at.push(i > 0 && s.type === "custom" && s.custom.pending && isLunch(s) ? at[i - 1] : { lat: s.lat, lng: s.lng }));
  const points = [...(plan.start ? [plan.start] : []), ...at, ...(plan.end ? [plan.end] : [])];
  const legs = points.slice(1).map((p, i) => plan.leg(points[i], p));
  return buildSchedule(
    order,
    legs,
    plan.start !== null,
    plan.end !== null,
    plan.prefs,
    plan.dayISO,
    plan.times,
    plan.lunchOff,
    plan.dayStops,
    plan.holds,
    plan.notBefore,
  );
}

function costOf(order: RouteStopView[], plan: DayPlan): Cost {
  const s = scheduleOf(order, plan);
  let lateBy = 0;
  let lunchOffHour = 0;
  order.forEach((stop, i) => {
    if (s.missedAnchors.has(stop.id)) lateBy += s.rows[i].arrive - (lockOf(plan.times, stop.id) ?? 0);
    if (isLunch(stop)) lunchOffHour += Math.max(0, LUNCH_FROM_MINUTES - s.rows[i].arrive, s.rows[i].arrive - LUNCH_UNTIL_MINUTES);
  });
  const miles = s.priced.reduce((t, l) => t + l.miles, 0);
  return [s.missedAnchors.size, lateBy, s.closedToday.size, s.finish + miles / 2 + lunchOffHour / 2];
}

const without = (order: RouteStopView[], s: RouteStopView) => order.filter((x) => x.id !== s.id);
const withAt = (order: RouteStopView[], i: number, s: RouteStopView) => [...order.slice(0, i), s, ...order.slice(i)];
/** The night's hotel closes the day: nothing goes in behind it. */
const lastSlot = (order: RouteStopView[]) => (isHotel(order[order.length - 1]) ? order.length - 1 : order.length);

/** The cheapest slot for one stop, never ahead of `from`. */
function insertBest(order: RouteStopView[], s: RouteStopView, plan: DayPlan, from = 0): RouteStopView[] {
  let best: RouteStopView[] | null = null;
  let bestCost: Cost | null = null;
  for (let i = Math.min(from, lastSlot(order)); i <= lastSlot(order); i++) {
    const next = withAt(order, i, s);
    const cost = costOf(next, plan);
    if (!bestCost || less(cost, bestCost)) {
      best = next;
      bestCost = cost;
    }
  }
  return best ?? [...order, s];
}

/** The locked stops alone: as many as the day can keep, in time order. One
 *  that cannot be kept goes as early as it can without costing another. */
function lockChain(locks: RouteStopView[], tail: RouteStopView[], plan: DayPlan): RouteStopView[] {
  const at = (s: RouteStopView) => lockOf(plan.times, s.id) ?? 0;
  const sorted = [...locks].sort((a, b) => at(a) - at(b));
  let kept: RouteStopView[] = sorted;
  if (costOf([...sorted, ...tail], plan)[0] > 0 && sorted.length <= 10) {
    let bestKept: RouteStopView[] = [];
    for (let mask = 1; mask < 1 << sorted.length; mask++) {
      const some = sorted.filter((_, i) => mask & (1 << i));
      if (some.length > bestKept.length && costOf([...some, ...tail], plan)[0] === 0) bestKept = some;
    }
    kept = bestKept;
  }
  let order = [...kept, ...tail];
  for (const s of sorted) if (!kept.includes(s)) order = insertBest(order, s, plan);
  return order;
}

const MAX_PASSES = 40;

/** Moves, swaps and reversals, each taken only when it lowers the cost, so
 *  the result is never later on a lock than where it began. */
function improve(seed: RouteStopView[], plan: DayPlan): { order: RouteStopView[]; cost: Cost } {
  let order = seed;
  let cost = costOf(order, plan);
  const take = (next: RouteStopView[]) => {
    const c = costOf(next, plan);
    if (!less(c, cost)) return false;
    order = next;
    cost = c;
    return true;
  };
  for (let pass = 0, moved = true; moved && pass < MAX_PASSES; pass++) {
    moved = false;
    const n = lastSlot(order);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const s = order[i];
        if (take(withAt(without(order, s), j, s))) moved = true;
      }
    }
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        if (take([...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)])) moved = true;
        const swapped = [...order];
        [swapped[i], swapped[j]] = [swapped[j], swapped[i]];
        if (take(swapped)) moved = true;
      }
    }
  }
  return { order, cost };
}

/** Two minutes in hand when the day has them, so a lock is not planned to
 *  the last second. A day too tight for that is planned to the minute. */
const SPARE_MINUTES = 2;
function spared(plan: DayPlan): DayPlan {
  const times: Record<string, string> = { ...plan.times };
  for (const s of plan.dayStops) {
    const at = lockOf(times, s.id);
    if (at === null || at < SPARE_MINUTES) continue;
    const m = at - SPARE_MINUTES;
    times[s.id] = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  }
  return { ...plan, times };
}

/** The shortest road order when nothing is locked. */
function shortest(stops: RouteStopView[], plan: DayPlan): RouteStopView[] {
  const points: Pt[] = [...(plan.start ? [plan.start] : []), ...stops, ...(plan.end ? [plan.end] : [])];
  const matrix: Matrix = points.map((a) => points.map((b) => (a === b ? 0 : plan.leg(a, b).miles)));
  return optimizedStopOrder(matrix, stops.length, plan.start !== null, plan.end !== null).map((i) => stops[i]);
}

/** Optimize: the best order of the day that keeps its locked times. */
export function optimizeDay(stops: RouteStopView[], plan: DayPlan): RouteStopView[] {
  const locks = stops.filter((s) => lockOf(plan.times, s.id) !== null);
  if (locks.length === 0) return shortest(stops, plan);
  const run = (p: DayPlan) => {
    const tail = isHotel(stops[stops.length - 1]) && !locks.includes(stops[stops.length - 1]) ? [stops[stops.length - 1]] : [];
    const free = stops.filter((s) => !locks.includes(s) && !tail.includes(s));
    const chain = lockChain(locks, tail, p);
    const behind = [...chain.slice(0, lastSlot(chain)), ...shortest(free, { ...p, start: chain[0] ?? p.start }), ...chain.slice(lastSlot(chain))];
    let woven = chain;
    for (const s of free) woven = insertBest(woven, s, p);
    const a = improve(behind, p);
    const b = improve(woven, p);
    return less(a.cost, b.cost) ? a.order : b.order;
  };
  const tight = run(plan);
  const easy = run(spared(plan));
  const [t, e] = [costOf(tight, plan), costOf(easy, plan)];
  return e[0] < t[0] || (e[0] === t[0] && e[1] <= t[1] + 1e-6) ? easy : tight;
}

/** How much a stop costs to put behind an appointment: the lunch first, then
 *  the lowest potential account, a stop the rep added by hand last. */
function weight(s: RouteStopView): number {
  if (s.type === "custom") return s.custom.kind === "lunch" ? (s.custom.pending ? 0 : 1) : 20;
  const a = s.account;
  const tier = a.tier ? "ABCDEFG".indexOf(a.tier) : 7;
  const bought = (a.trailing_12m_revenue ?? 0) + (a.lifetime_revenue ?? 0) / 10;
  return 1 + (7 - tier) + bought / (bought + 10_000);
}

/** Above this many stops ahead of a lock, they are put behind it one at a
 *  time instead of trying every combination. */
const MAX_TRIED = 10;

/**
 * Keep the locked times in the order the day already has: the fewest stops
 * that make a lock late go behind it, the rest stay as they are. A lock that
 * cannot be made even when driven to directly goes next. `moved` is the stop
 * the rep just dragged, the last one to be put behind. Returns the same array
 * when nothing has to move.
 */
export function keepLocks(stops: RouteStopView[], plan: DayPlan, moved?: string | null): RouteStopView[] {
  const at = (s: RouteStopView) => lockOf(plan.times, s.id);
  const isLate = (order: RouteStopView[], s: RouteStopView) => scheduleOf(order, plan).missedAnchors.has(s.id);
  // A time already past holds nothing ahead of it.
  const ahead = (s: RouteStopView) => (at(s) ?? -1) > plan.notBefore;
  const locks = stops.filter(ahead).sort((a, b) => at(a)! - at(b)!);
  const missed = scheduleOf(stops, plan).missedAnchors;
  if (!locks.some((s) => missed.has(s.id))) return stops;

  // Locked stops in time order, in the places locked stops already hold.
  let k = 0;
  let order = stops.map((s) => (ahead(s) ? locks[k++] : s));

  for (const lock of locks) {
    if (!isLate(order, lock)) continue;
    const here = order.findIndex((s) => s.id === lock.id);
    const free = order.slice(0, here).filter((s) => at(s) === null);
    const before = costOf(order, plan);
    const putBehind = (gone: RouteStopView[]) => {
      let next = order.filter((s) => !gone.includes(s));
      for (const s of gone) next = insertBest(next, s, plan, next.findIndex((x) => x.id === lock.id) + 1);
      return next;
    };
    const cost = (s: RouteStopView) => weight(s) + (s.id === moved ? 100 : 0);

    let pick: { order: RouteStopView[]; rank: [number, number] } | null = null;
    if (free.length <= MAX_TRIED) {
      const sets = Array.from({ length: (1 << free.length) - 1 }, (_, m) => free.filter((_, i) => (m + 1) & (1 << i)));
      for (let size = 1; size <= free.length && !pick; size++) {
        for (const gone of sets.filter((g) => g.length === size)) {
          if (isLate(order.filter((s) => !gone.includes(s)), lock)) continue;
          const next = putBehind(gone);
          const c = costOf(next, plan);
          if (isLate(next, lock) || c[0] >= before[0]) continue;
          const rank: [number, number] = [c[2], gone.reduce((t, s) => t + cost(s), 0)];
          if (!pick || rank[0] < pick.rank[0] || (rank[0] === pick.rank[0] && rank[1] < pick.rank[1])) pick = { order: next, rank };
        }
      }
    } else {
      const gone: RouteStopView[] = [];
      for (const s of [...free].sort((a, b) => cost(a) - cost(b))) {
        gone.push(s);
        if (!isLate(order.filter((x) => !gone.includes(x)), lock)) break;
      }
      const next = putBehind(gone);
      if (!isLate(next, lock)) pick = { order: next, rank: [0, 0] };
    }
    if (pick) {
      order = pick.order;
      continue;
    }
    // Late even driven to directly: next, unless that costs another lock.
    const direct = putBehind(free);
    const best = insertBest(without(direct, lock), lock, plan);
    order = less(costOf(best, plan), costOf(direct, plan)) ? best : direct;
  }
  return order.every((s, i) => s.id === stops[i].id) ? stops : order;
}

/** One stop, new to the day or newly locked, in the best slot that keeps
 *  every lock, its own too. Others move only when no slot does. */
export function placeStop(order: RouteStopView[], stop: RouteStopView, plan: DayPlan): RouteStopView[] {
  return keepLocks(insertBest(without(order, stop), stop, plan), plan);
}
