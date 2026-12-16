/**
 * The route, as one JSON snapshot a home-screen widget can render. Ported
 * from the NutriBiotic OS (portfolio/src/app/nutribiotic/api/widget/route.ts).
 * A mirror of the route screen's own draft, never a second source: nothing
 * here recomputes, reorders or optimizes anything.
 *
 * The public origin comes from NB_PUBLIC_ORIGIN, never a hard-coded domain,
 * per the port brief.
 */
import {
  getHomeEndpoint,
  getLastLocation,
  getRouteEndpointsByDay,
  getRouteMileageByDay,
  getRouteSchedulePrefs,
  getRouteStateByDay,
  isConfigured,
  listOwnerAccounts,
  listVisitedAccountIds,
  setLastLocation,
} from "../../../lib/features/route/dal";
import { routeDriveLegs } from "../../../lib/features/route/drive";
import { defaultActiveDay, laTodayIso, planningHorizonDates } from "../../../lib/features/route/field-week";
import { likelyDriveMinutes } from "../../../lib/features/route/traffic";
import { DEPART_KEY, LUNCH_OFF, lunchDue, movedToSdr, type CustomStopKind, type RouteAccount, type Tier } from "../../../lib/features/route/types";
import { hasAccess } from "../../../lib/core/devices";
import { hasWidgetToken } from "../../../lib/features/route/widget-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function origin(): string {
  return process.env.NB_PUBLIC_ORIGIN ?? "";
}

function nowMinutesLA(): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return h * 60 + m;
}

function haversineMiles(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 3958.8;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function appleMapsUrl(p: { address?: string | null; lat: number; lng: number }): string {
  const daddr = p.address ? encodeURIComponent(p.address) : `${p.lat},${p.lng}`;
  return `https://maps.apple.com/?daddr=${daddr}`;
}

type DayState = "not_started" | "in_progress" | "ready_to_end" | "ended" | "ahead";

type Stop = {
  n: number;
  id: string;
  type: "account" | "custom";
  kind: CustomStopKind | null;
  name: string;
  address: string | null;
  city: string | null;
  lat: number;
  lng: number;
  tier: Tier | null;
  phone: string | null;
  website: string | null;
  hubspot_url: string | null;
  last_order_at: string | null;
  trailing_12m_revenue: number | null;
  lifetime_revenue: number | null;
  straight_line_miles_from_prev: number | null;
  done: boolean;
  /** The time stated for this stop on the route screen (a lunch at noon, a
   *  calendar event), "HH:MM"; the clock waits for it. */
  locked_at: string | null;
  /** Rough arrival, "HH:MM", for a stop still to make. */
  eta: string | null;
  /** Rough drive to it from the stop before (or from where the rep is). */
  drive_minutes: number | null;
  maps_url: string;
  call_url: string | null;
  account_url: string | null;
};

export async function GET(request: Request) {
  if (!(await hasWidgetToken(request)) && !(await hasAccess())) {
    return Response.json({ ok: false, error: "Sign in again." }, { status: 401 });
  }
  if (!isConfigured()) {
    return Response.json({ ok: false, error: "No data source configured." }, { status: 500 });
  }

  const [state, accounts, prefs, mileageByDay, lastLocation, home, endpoints] = await Promise.all([
    getRouteStateByDay(),
    listOwnerAccounts(),
    getRouteSchedulePrefs(),
    getRouteMileageByDay(),
    getLastLocation(),
    getHomeEndpoint(),
    getRouteEndpointsByDay(),
  ]);
  const byId = new Map(accounts.map((a) => [a.id, a]));

  /* The widget sends its own location fix with each refresh. It is where
     the next drive starts, and it is saved so the route screen and the
     next refresh know it too. */
  const q = new URL(request.url).searchParams;
  const qLat = Number(q.get("lat"));
  const qLng = Number(q.get("lng"));
  const hereNow =
    q.has("lat") && q.has("lng") && Number.isFinite(qLat) && Number.isFinite(qLng) && Math.abs(qLat) <= 90 && Math.abs(qLng) <= 180
      ? { lat: qLat, lng: qLng, at: new Date().toISOString() }
      : null;
  if (hereNow) {
    const moved = !lastLocation || haversineMiles(lastLocation, hereNow) >= 0.1;
    const stale = !lastLocation || Date.now() - new Date(lastLocation.at).getTime() > 10 * 60_000;
    if (moved || stale) await setLastLocation(hereNow.lat, hereNow.lng).catch(() => {});
  }

  const days = planningHorizonDates();
  const requested = new URL(request.url).searchParams.get("day");
  const day = requested && days.includes(requested) ? requested : defaultActiveDay(state.draft, days);

  /* A day still to come (the working day after the evening rollover) is
     "ahead": no odometer prompts, so no reading is filed under a date that
     has not arrived, and a heading naming the day.

     Today is also over once its end odometer is taken or bypassed. Rather
     than an empty face, the widget rolls to the next day that has a route
     (or simply the next day). At midnight that day becomes today and asks
     for its start odometer as usual. An explicit ?day= is never rolled. */
  const today = laTodayIso();
  const comingUp = async (d: string) => ({ ...(await snapshot(d, true)), day_state: "ahead" as DayState, heading: headingFor(today, d) });
  let payload = !requested && day > today ? await comingUp(day) : await snapshot(day, false);
  if (!requested && payload.day_state === "ended") {
    const later = days.filter((d) => d > day);
    const next = later.find((d) => (state.draft[d]?.length ?? 0) > 0) ?? later[0];
    if (next) payload = await comingUp(next);
  }
  return Response.json(payload, { headers: { "cache-control": "no-store" } });

  async function snapshot(day: string, future: boolean) {
  const draft = state.draft[day] ?? [];
  const doneIds = new Set(state.done[day] ?? []);
  /* A visit or meeting already logged today takes the place off the list. It
     counts as done for the day's state, it just is not drawn. */
  const visited = await listVisitedAccountIds(day).catch(() => new Set<string>());
  const visitedCount = draft.filter((e) => typeof e === "string" && visited.has(e)).length;

  const calls = (state.calls[day] ?? []).map((c) => ({
    id: c.id,
    name: c.label,
    phone: c.phone,
    note: c.note ?? null,
    call_url: `tel:${c.phone.replace(/[^\d+]/g, "")}`,
    account_url: c.accountId ? `${origin()}/nb/route?focus=${c.accountId}` : null,
  }));

  const dayTimes = state.times[day] ?? {};
  const lockedOf = (id: string) => (/^\d{1,2}:\d{2}$/.test(dayTimes[id] ?? "") ? dayTimes[id] : null);
  const stops: Stop[] = [];
  for (const e of draft) {
    if (typeof e === "string" && visited.has(e)) continue;
    // Moved to the day's SDR list so a stated time could be kept: off the drive.
    if (movedToSdr(dayTimes, typeof e === "string" ? e : e.id)) continue;
    if (typeof e !== "string") {
      stops.push({
        n: stops.length + 1,
        id: e.id,
        type: "custom",
        kind: e.kind,
        name: e.label,
        address: e.address,
        city: null,
        lat: e.lat,
        lng: e.lng,
        tier: null,
        phone: null,
        website: null,
        hubspot_url: null,
        last_order_at: null,
        trailing_12m_revenue: null,
        lifetime_revenue: null,
        straight_line_miles_from_prev: null,
        done: doneIds.has(e.id),
        locked_at: lockedOf(e.id),
        eta: null,
        drive_minutes: null,
        maps_url: appleMapsUrl(e),
        call_url: null,
        account_url: null,
      });
      continue;
    }
    const a: RouteAccount | undefined = byId.get(e);
    if (!a) continue;
    stops.push({
      n: stops.length + 1,
      id: a.id,
      type: "account",
      kind: null,
      name: a.name,
      address: a.street,
      city: a.city,
      lat: a.lat,
      lng: a.lng,
      tier: a.tier,
      phone: a.phone,
      website: a.website,
      hubspot_url: a.hubspot_company_id ? `https://app.hubspot.com/contacts/company/${a.hubspot_company_id}` : null,
      last_order_at: a.last_order_at,
      trailing_12m_revenue: a.trailing_12m_revenue,
      lifetime_revenue: a.lifetime_revenue,
      straight_line_miles_from_prev: null,
      done: doneIds.has(a.id),
      locked_at: lockedOf(a.id),
      eta: null,
      drive_minutes: null,
      maps_url: appleMapsUrl({ address: [a.street, a.city, a.state].filter(Boolean).join(", "), lat: a.lat, lng: a.lng }),
      call_url: a.phone ? `tel:${a.phone.replace(/[^\d+]/g, "")}` : null,
      account_url: `${origin()}/nb/account/${a.id}`,
    });
  }

  let total = 0;
  for (let i = 1; i < stops.length; i++) {
    const miles = haversineMiles(stops[i - 1], stops[i]);
    stops[i].straight_line_miles_from_prev = Number(miles.toFixed(1));
    total += miles;
  }

  /* A live finish-time estimate, priced the way the route screen prices it:
     OSRM free-flow per leg, times traffic.ts's time-of-day curve. */
  const dayMileage = mileageByDay[day] ?? {};
  let schedule: { depart: string; finish_clock: string; live: boolean; rough: true } | null = null;
  if (home && stops.length > 0) {
    const [dy, dm2, dd] = day.split("-").map(Number);
    const dateAtMinutes = (mins: number): Date => {
      const wrapped = ((Math.round(mins) % 1440) + 1440) % 1440;
      return new Date(Date.UTC(dy, dm2 - 1, dd, Math.floor(wrapped / 60), wrapped % 60));
    };
    /* Only when the road network cannot be reached: a straight-line guess. */
    const CIRCUITY = 1.28;
    const roughFreeFlow = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
      const miles = haversineMiles(a, b) * CIRCUITY;
      return (miles / (miles >= 6 ? 42 : 21)) * 60;
    };
    const dayDepart = state.times[day]?.[DEPART_KEY] ?? prefs.depart;
    const [dh, dm] = dayDepart.split(":").map(Number);
    const departMin = (Number.isFinite(dh) ? dh : 9) * 60 + (Number.isFinite(dm) ? dm : 30);
    const nowMin = nowMinutesLA();

    let lastDoneIdx = -1;
    stops.forEach((s, i) => {
      if (s.done) lastDoneIdx = i;
    });
    const remaining = stops.filter((s) => !s.done);

    /* Where the rep is: the widget's own fix on this request first, else the
       last one saved within the window, else the last stop made. */
    const LOCATION_FRESH_MINUTES = 30;
    const freshLocation = hereNow
      ? hereNow
      : lastLocation && Date.now() - new Date(lastLocation.at).getTime() < LOCATION_FRESH_MINUTES * 60_000
        ? lastLocation
        : null;

    const startPos = future
      ? { lat: home.lat, lng: home.lng }
      : freshLocation
      ? { lat: freshLocation.lat, lng: freshLocation.lng }
      : lastDoneIdx >= 0
        ? { lat: stops[lastDoneIdx].lat, lng: stops[lastDoneIdx].lng }
        : { lat: home.lat, lng: home.lng };
    const dayStarted = !future && (Boolean(freshLocation) || lastDoneIdx >= 0 || Boolean(dayMileage.start));
    const finishAt = endpoints.end[day] ?? home;

    /* Road time over the real network, the same OSRM legs and time-of-day
       curve the route screen prices with, so both quote the same clock. */
    const path = [startPos, ...remaining, finishAt];
    const roads = await routeDriveLegs(path).catch(() => null);
    const freeFlow = path.slice(1).map((p, i) => roads?.[i]?.freeFlowMinutes ?? roughFreeFlow(path[i], p));
    const leg = (i: number, departAtMinutes: number) =>
      Math.max(roads ? 1 : 4, likelyDriveMinutes(freeFlow[i], dateAtMinutes(departAtMinutes)));

    let t = dayStarted ? nowMin : future ? departMin : Math.max(departMin, nowMin);
    // A first stop with a locked time sets the leave time: out the door its
    // drive before the lock, so it is on time (never earlier than now).
    const firstLock = !dayStarted ? remaining[0]?.locked_at : null;
    if (firstLock && /^\d{1,2}:\d{2}$/.test(firstLock)) {
      const [lh, lm] = firstLock.split(":").map(Number);
      const at = lh * 60 + lm;
      const lead = leg(0, at - leg(0, at - freeFlow[0]));
      t = future ? at - lead : Math.max(nowMin, at - lead);
    }
    const leaveAt = t;
    // A calendar event's stop stays as long as the event runs.
    const eventMinutes = new Map(
      draft.flatMap((e) => (typeof e !== "string" && typeof e.minutes === "number" ? [[e.id, e.minutes] as const] : [])),
    );
    // Lunch is a block on the day unless a Lunch stop is on it (RouteClient).
    let lunchTaken = stops.some((s) => s.kind === "lunch") || state.times[day]?.[LUNCH_OFF] === "off";
    const clock = (mins: number) => {
      const wrapped = ((Math.round(mins) % 1440) + 1440) % 1440;
      return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
    };
    remaining.forEach((s, i) => {
      const drive = leg(i, t);
      t += drive;
      if (s.locked_at) {
        const [lh, lm] = s.locked_at.split(":").map(Number);
        t = Math.max(t, lh * 60 + lm);
      }
      s.drive_minutes = Math.round(drive);
      s.eta = clock(t);
      const dwell =
        eventMinutes.get(s.id) ?? (s.kind === "lunch" ? prefs.lunchMinutes : s.kind === "hotel" ? 0 : prefs.dwellMinutes);
      t += dwell;
      if (!lunchTaken && lunchDue(t)) {
        t += prefs.lunchMinutes;
        lunchTaken = true;
      }
    });
    t += leg(remaining.length, t);
    schedule = {
      depart: dayStarted ? dayDepart : clock(leaveAt),
      finish_clock: clock(t),
      live: dayStarted,
      rough: true,
    };
  }

  /* Where the day ends: the end the route screen saved for this day (a
     hotel, say), else home. A personal anchor, never an account. Miles run
     from the last stop still to make. */
  const endPoint = endpoints.end[day] ?? home;
  const lastLeft = [...stops].reverse().find((s) => !s.done);
  const end = endPoint
    ? {
        label: endPoint.label,
        address: endPoint.address || null,
        lat: endPoint.lat,
        lng: endPoint.lng,
        straight_line_miles_from_prev: lastLeft ? Number(haversineMiles(lastLeft, endPoint).toFixed(1)) : null,
        maps_url: appleMapsUrl(endPoint),
      }
    : null;

  const accountStops = stops.filter((s) => s.type === "account");
  const allAccountStopsDone =
    (accountStops.length > 0 || visitedCount > 0) && accountStops.every((s) => s.done);
  const day_state: DayState = !dayMileage.start
    ? "not_started"
    : dayMileage.end
      ? "ended"
      : allAccountStopsDone
        ? "ready_to_end"
        : "in_progress";

  return {
      ok: true as const,
      heading: null as string | null,
      generated_at: new Date().toISOString(),
      day,
      days,
      count: stops.length,
      stops,
      end,
      calls,
      schedule,
      day_state: day_state as DayState,
      visited_count: visitedCount,
      mileage_error: dayMileage.fileError ?? null,
      total_straight_line_miles: stops.length > 1 ? Number(total.toFixed(1)) : null,
      maps_all_url: stops.length > 1 ? `https://maps.apple.com/?daddr=${stops.map((s) => `${s.lat},${s.lng}`).join("+to:")}` : null,
      route_url: `${origin()}/nb/route`,
    };
  }
}

/** "Tomorrow", or the weekday when the next route is further out. */
function headingFor(today: string, next: string): string {
  const [y, m, d] = today.split("-").map(Number);
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  if (next === tomorrow) return "Tomorrow";
  const [ny, nm, nd] = next.split("-").map(Number);
  return new Date(Date.UTC(ny, nm - 1, nd, 12)).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
}
