/**
 * The day's clock: one pass over the stops in order, every leg priced for
 * the hour it is driven. The Route screen shows these times and lock-plan.ts
 * plans with them, so an order planned to keep a locked time shows it kept.
 */
import type { CalendarHold } from "./calendar";
import { pushToOpenWindow } from "./hours";
import { likelyDriveMinutes } from "./traffic";
import { lunchDue, type DriveLeg, type RouteSchedulePrefs, type RouteStopView } from "./types";

export function minutesOfDay(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (Number.isFinite(h) ? h : 9) * 60 + (Number.isFinite(m) ? m : 30);
}

export type ScheduleRow = { arrive: number; leave: number; stay: number };
export type Schedule = {
  rows: ScheduleRow[];
  finish: number;
  toFirst: DriveLeg | null;
  end: DriveLeg | null;
  priced: DriveLeg[];
  /** When the day leaves: the saved time, or, when the first stop has a
   *  locked time, its drive before that lock. */
  depart: number;
  missedAnchors: Set<string>;
  closedToday: Set<string>;
  /** Where the day's Lunch stop goes, after the stop at this index, while
   *  the day has none yet (RouteDay then places it there). */
  lunch: { after: number } | null;
};

/** Priced forward, one pass: a leg's cost depends on when it departs, and
 *  that depends on every leg before it. Anchors (a stated time) and business
 *  hours (a hard constraint) both only ever push the clock FORWARD, never
 *  rewind it, and a stop that cannot be reached open is named rather than
 *  scheduled anyway. */
export function buildSchedule(
  stops: RouteStopView[],
  legs: DriveLeg[],
  hasStart: boolean,
  hasEnd: boolean,
  prefs: RouteSchedulePrefs,
  dayISO: string,
  anchors: Record<string, string>,
  lunchOff: boolean,
  /** The whole day, done stops too: a Lunch already eaten still counts. */
  dayStops: RouteStopView[] = stops,
  /** Calendar time with no place: no stop is put inside it. */
  holds: CalendarHold[] = [],
  /** Today: the day cannot leave before now. */
  notBefore = 0,
): Schedule {
  const price = (leg: DriveLeg | undefined, atMinutes: number): DriveLeg | null => {
    if (!leg) return null;
    const at = new Date(`${dayISO}T00:00:00`);
    at.setMinutes(at.getMinutes() + atMinutes);
    return { ...leg, minutes: likelyDriveMinutes(leg.freeFlowMinutes, at) };
  };

  const priced: DriveLeg[] = new Array(legs.length);
  let depart = minutesOfDay(prefs.depart);
  // A locked first stop sets the leave time: out the door its drive before
  // the lock (priced for that hour), so the first stop of the day is on time.
  const firstLock = stops[0] ? anchors[stops[0].id] : undefined;
  if (hasStart && legs[0] && firstLock && /^\d{1,2}:\d{2}$/.test(firstLock)) {
    const at = minutesOfDay(firstLock);
    const guess = price(legs[0], at - legs[0].minutes)?.minutes ?? 0;
    const lead = price(legs[0], at - guess)?.minutes ?? guess;
    let leave = Math.floor(at - lead);
    // The traffic curve moves with the hour: step back until the drive lands on time.
    for (let k = 0; k < 15 && leave + (price(legs[0], leave)?.minutes ?? 0) > at + 0.49; k++) leave--;
    depart = Math.max(notBefore, leave);
  }
  const toFirst = hasStart ? price(legs[0], depart) : null;
  if (hasStart && toFirst) priced[0] = toFirst;

  const betweenOffset = hasStart ? 1 : 0;
  const between = legs.slice(betweenOffset, legs.length - (hasEnd ? 1 : 0));

  const rows: ScheduleRow[] = [];
  const missedAnchors = new Set<string>();
  const closedToday = new Set<string>();
  let t = depart + (toFirst?.minutes ?? 0);
  const lunchStop = lunchOff || dayStops.some((s) => s.type === "custom" && s.custom.kind === "lunch");
  let lunch: Schedule["lunch"] = null;

  stops.forEach((s, i) => {
    if (i > 0) {
      const hop = price(between[i - 1], t);
      if (hop) priced[betweenOffset + i - 1] = hop;
      t += hop?.minutes ?? 0;
    }
    // Lunch follows the route unless a time was stated for it ("noon in the valley").
    const anchor = anchors[s.id];
    if (anchor) {
      const at = minutesOfDay(anchor);
      // Whole minutes, as the card shows them: a stop locked at its own 2:12
      // is on time when the drive lands at 2:12 and a few seconds.
      if (at >= Math.round(t)) t = at;
      else missedAnchors.add(s.id);
    }
    if (s.type === "account" && s.account.business_hours) {
      const push = pushToOpenWindow(s.account.business_hours, dayISO, t);
      if (push.state === "pushed") t = push.to;
      else if (push.state === "closed_today") closedToday.add(s.id);
    }
    const kind = s.type === "custom" ? s.custom.kind : null;
    const stay =
      s.type === "custom" && typeof s.custom.minutes === "number"
        ? s.custom.minutes
        : kind === "lunch"
          ? prefs.lunchMinutes
          : kind === "hotel"
            ? 0
            : prefs.dwellMinutes;
    // A stop with a stated time is where that time is spent (the noon call
    // taken at the valley lunch), so a hold never pushes it.
    if (kind !== "event" && !anchor) {
      for (const h of holds) if (t < h.end && t + stay > h.start) t = h.end;
    }
    rows.push({ arrive: t, leave: t + stay, stay });
    t += stay;
    if (!lunch && !lunchStop && prefs.lunchMinutes > 0 && lunchDue(t)) {
      lunch = { after: i };
      t += prefs.lunchMinutes;
    }
  });

  const endLeg = hasEnd ? price(legs[legs.length - 1], t) : null;
  if (hasEnd && endLeg) priced[legs.length - 1] = endLeg;
  for (let i = 0; i < legs.length; i++) if (!priced[i]) priced[i] = legs[i];

  return { rows, finish: t + (endLeg?.minutes ?? 0), toFirst, end: endLeg, priced, depart, missedAnchors, closedToday, lunch };
}
