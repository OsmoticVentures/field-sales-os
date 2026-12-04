/**
 * Data access for Prospecting Agents (/prospect). The only place this
 * feature touches Supabase, same raw-fetch PostgREST pattern as
 * lib/core/devices.ts and the source app's lib/dal.ts. Reads the same
 * tables the NutriBiotic OS's SDR screen reads: nb_accounts, nb_contacts
 * (written by the Mac-side headhunter, unchanged, this only reads what it
 * wrote), nb_activities, nb_orders/nb_order_lines, nb_sdr_schedule, plus the
 * territory-area and priority views.
 *
 * SCOPE NOTE for m9 (see this agent's handback): this is a feature-local
 * slice, not the full 5,243-line source lib/dal.ts. It ports every read/
 * write the Prospect screen actually needs (schedule, account panel,
 * search, quick enrich) and leaves out what depends on shared pipelines not
 * yet ported to this repo (the touchpoint capture/logging box, the route
 * draft, and the hide-chains/practices/prospects toggles all live on
 * nb_ui_prefs and touchpoint.ts, shared with Route Planner and Visit
 * Logger). Marking done/skipped here works standalone, the same "done by
 * hand, no activity id" case the source app already supports.
 */
import "server-only";
import type { PurchaseLine, PurchaseOrder } from "./purchases";
import { isLiterature } from "./purchases";
import type { CallContextInput } from "./call-context";
import { statesCardFact } from "./angle";
import { DEFAULT_USER, currentUser, myOwnerId } from "../../core/user";

const SB_URL = process.env.NB_SUPABASE_URL ?? "";
const SB_KEY = process.env.NB_SUPABASE_SERVICE_ROLE_KEY ?? "";

export const isConfigured = (): boolean => Boolean(SB_URL && SB_KEY);

/** Juan's HubSpot owner id, the one territory this whole app scopes to. */

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    throw err instanceof Error && err.name === "AbortError"
      ? new Error(`Request to ${url} timed out after ${timeoutMs}ms.`)
      : err;
  } finally {
    clearTimeout(timer);
  }
}

async function sbGet<T>(table: string, params: URLSearchParams): Promise<T[]> {
  if (!isConfigured()) return [];
  const res = await fetchWithTimeout(`${SB_URL}/rest/v1/${table}?${params}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, Accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Supabase ${table} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T[];
}

async function sbWrite<T>(table: string, method: "POST" | "PATCH", body: unknown, params?: URLSearchParams): Promise<T[]> {
  if (!isConfigured()) throw new Error(`Cannot write to "${table}": no data source configured.`);
  const qs = params ? `?${params}` : "";
  const res = await fetchWithTimeout(`${SB_URL}/rest/v1/${table}${qs}`, {
    method,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Supabase ${table} ${method} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  return text ? (JSON.parse(text) as T[]) : [];
}

/** Our id shape throughout this schema: '<prefix>_<6 hex>'. */
function randId(prefix: string): string {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function todayStartLA(): string {
  const iso = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  return `${iso}T00:00:00`;
}

// ---------------------------------------------------------------------------
// Account, contacts, activities, purchases (the account panel)
// ---------------------------------------------------------------------------

export type Account = {
  id: string;
  name: string;
  channel: string;
  area: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  postal: string | null;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  website: string | null;
  lifecycle: string;
  last_order_at: string | null;
  lifetime_revenue: number | null;
  trailing_12m_revenue: number | null;
  expected_reorder_at: string | null;
  quirks: string | null;
  current_state: string | null;
  future_state: string | null;
  impact: string | null;
  business_hours: Record<string, string[][]> | null;
  enrichment_status: Record<string, { source_tier?: string; [k: string]: unknown }> | null;
  hubspot_company_id: string | null;
  potential_juan: string | null;
  readiness: "urgent" | "hot" | "normal" | "cold" | null;
  lead_status: string | null;
};

export async function getAccount(id: string): Promise<Account | null> {
  const rows = await sbGet<Account>("nb_accounts", new URLSearchParams({ select: "*", id: `eq.${id}`, limit: "1" }));
  return rows[0] ?? null;
}

export async function setAccountPhone(accountId: string, phone: string): Promise<void> {
  await sbWrite("nb_accounts", "PATCH", { phone }, new URLSearchParams({ id: `eq.${accountId}` }));
}

export async function setAccountPotentialJuan(accountId: string, grade: string | null): Promise<void> {
  await sbWrite("nb_accounts", "PATCH", { potential_juan: grade }, new URLSearchParams({ id: `eq.${accountId}` }));
}

export type FitVerdict = "good_fit" | "not_fit";

/**
 * My own call on a dormant account's fit, the one-tap undo for the Mac-side
 * pass (bridges/nutribiotic/dormant_fit.py), which tags
 * enrichment_status.dormant_fit and sets do_not_visit on a not-a-fit so the
 * priority book and the planner leave it off route. The call is stored as
 * `override`, which every later pass keeps. do_not_visit is cleared only when
 * the fit pass (or this button) set it: a flag set by hand stays the hand's.
 * Scope: the signed-in rep's own book, checked on the live row.
 */
export async function setDormantFit(accountId: string, verdict: FitVerdict): Promise<{ do_not_visit: boolean }> {
  const owner = await myOwnerId();
  const rows = await sbGet<{ do_not_visit: boolean | null; enrichment_status: Record<string, unknown> | null }>(
    "nb_accounts",
    new URLSearchParams({ select: "do_not_visit,enrichment_status", id: `eq.${accountId}`, hubspot_owner_id: `eq.${owner}`, limit: "1" }),
  );
  const row = rows[0];
  if (!row) throw new Error("Not an account in your book.");
  const ledger = { ...(row.enrichment_status ?? {}) };
  const prev = (ledger.dormant_fit ?? {}) as Record<string, unknown>;
  const owns = Boolean(prev.set_do_not_visit);
  let dnv = Boolean(row.do_not_visit);
  let ownsNext = owns;
  if (verdict === "not_fit" && !dnv) {
    dnv = true;
    ownsNext = true;
  } else if (verdict === "good_fit" && dnv && owns) {
    dnv = false;
    ownsNext = false;
  }
  const day = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" });
  ledger.dormant_fit = {
    ...prev,
    verdict,
    reason: `My call in the app, ${day}`,
    reason_by_jev: prev.reason_by_jev ?? prev.reason ?? null,
    set_do_not_visit: ownsNext,
    override: { verdict, at: new Date().toISOString(), by: "app" },
  };
  await sbWrite(
    "nb_accounts",
    "PATCH",
    { enrichment_status: ledger, do_not_visit: dnv },
    new URLSearchParams({ id: `eq.${accountId}`, hubspot_owner_id: `eq.${owner}` }),
  );
  invalidatePriorityBook();
  return { do_not_visit: dnv };
}

export type Contact = {
  id: string;
  account_id: string;
  first_name: string | null;
  last_name: string | null;
  title: string | null;
  is_decision_maker: boolean;
  email: string | null;
  phone: string | null;
  role_tag?: string | null;
};

/** Who matters most, first: decision makers, then owner, buyer, manager, the
 *  rest, and staff with no say (clerk) last. */
const ROLE_RANK: Record<string, number> = { owner: 0, buyer: 1, manager: 2, other: 3, clerk: 5 };
const roleRank = (c: Contact) => ROLE_RANK[c.role_tag ?? ""] ?? 4;

/** Named people at an account, as the Mac-side headhunter (bridges/
 *  nutribiotic/headhunter.py) wrote them from the business's own site. This
 *  app never runs the headhunter itself, only reads what it filed. */
export async function listContacts(accountId: string): Promise<Contact[]> {
  const rows = await sbGet<Contact>(
    "nb_contacts",
    new URLSearchParams({ select: "*", account_id: `eq.${accountId}`, order: "is_decision_maker.desc,last_name.asc" }),
  );
  return rows.sort((a, b) => Number(b.is_decision_maker) - Number(a.is_decision_maker) || roleRank(a) - roleRank(b));
}

/** A contact as the account panel shows it. One shape for both the panel's
 *  first load and its live HubSpot refresh, so the two can never disagree. */
export function panelContact(c: Contact) {
  return {
    id: c.id,
    name: [c.first_name, c.last_name].filter(Boolean).join(" ") || c.title || "Contact",
    title: c.first_name || c.last_name ? c.title : null,
    phone: c.phone,
    email: c.email,
    isDecisionMaker: c.is_decision_maker,
  };
}

export type Activity = { id: number; account_id: string; at: string; kind: string; detail: string | null; origin: string };

/** Calls and meetings only, most recent first: the enrichment pipeline's own
 *  system notes (a geocode pass, e.g.) are filtered out so this never reads
 *  as if something happened with the client that didn't. Read through the
 *  effective view: a retracted capture (a test filing, a re-say) is gone, and
 *  a corrected one shows under its corrected kind. */
export async function listActivities(accountId: string, limit = 30): Promise<Activity[]> {
  const rows = await sbGet<Activity>(
    "nb_v_activities_effective",
    new URLSearchParams({ select: "id,account_id,at,kind:effective_kind,detail,origin", account_id: `eq.${accountId}`, retracted: "is.false", order: "at.desc", limit: String(limit) }),
  );
  return rows.filter((a) => a.origin !== "enriched" && (a.kind === "call" || a.kind === "meeting"));
}

export type { PurchaseOrder, PurchaseLine, PurchaseSummary, PurchaseSummaryItem } from "./purchases";
export { summarizePurchases } from "./purchases";

export async function listPurchases(accountId: string): Promise<{ orders: PurchaseOrder[]; lines: PurchaseLine[] }> {
  const [orders, lines] = await Promise.all([
    sbGet<PurchaseOrder>(
      "nb_orders",
      new URLSearchParams({ select: "id,ordered_at,revenue_cents", account_id: `eq.${accountId}`, order: "ordered_at.desc", limit: "500" }),
    ),
    sbGet<PurchaseLine>(
      "nb_order_lines",
      new URLSearchParams({ select: "order_id,part_code,product_name,qty,line_revenue_cents,general_category", account_id: `eq.${accountId}` }),
    ),
  ]);
  if (orders.length === 0) return { orders: [], lines: [] };
  const orderIds = new Set(orders.map((o) => o.id));
  return { orders, lines: lines.filter((l) => orderIds.has(l.order_id)) };
}

// ---------------------------------------------------------------------------
// SDR schedule: the call list itself
// ---------------------------------------------------------------------------

export type SdrPriority = "low" | "mid" | "high";

export type SdrScheduleItem = {
  id: string;
  account_id: string | null;
  prospect_name: string | null;
  prospect_phone: string | null;
  kind: "call" | "visit";
  scheduled_date: string;
  status: "pending" | "done" | "skipped";
  notes: string | null;
  completed_activity_id: number | null;
  created_at: string;
  rescheduled_at: string | null;
  priority: SdrPriority | null;
};

/** From today through `days` out, oldest first. */
export async function listSdrSchedule(days = 6): Promise<SdrScheduleItem[]> {
  const from = todayStartLA().slice(0, 10);
  const to = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const rows = await sbGet<SdrScheduleItem>(
    "nb_sdr_schedule",
    new URLSearchParams({ select: "*", scheduled_date: `gte.${from}`, order: "scheduled_date.asc,created_at.asc", limit: "500" }),
  );
  const inWindow = rows.filter((r) => r.scheduled_date <= to);
  /* Only calls on the signed-in rep's own accounts. A row with no account
     predates the second rep and is Juan's. */
  const me = await currentUser();
  const ids = [...new Set(inWindow.map((r) => r.account_id).filter((v): v is string => Boolean(v)))];
  const mine = new Set<string>();
  for (let i = 0; i < ids.length; i += 150) {
    const chunk = await sbGet<{ id: string }>(
      "nb_accounts",
      new URLSearchParams({ select: "id", id: `in.(${ids.slice(i, i + 150).join(",")})`, hubspot_owner_id: `eq.${me.ownerId}` }),
    );
    for (const r of chunk) mine.add(r.id);
  }
  return inWindow.filter((r) => (r.account_id ? mine.has(r.account_id) : me.id === DEFAULT_USER));
}

/** The account's open SDR queue entries, soonest first. */
export async function listAccountSdrQueue(accountId: string): Promise<SdrScheduleItem[]> {
  if (!isConfigured()) return [];
  return sbGet<SdrScheduleItem>(
    "nb_sdr_schedule",
    new URLSearchParams({
      select: "*",
      account_id: `eq.${accountId}`,
      status: "eq.pending",
      order: "scheduled_date.asc",
      limit: "5",
    }),
  );
}

/** Pending calls from today on for these accounts, soonest first. The
 *  route reads it so a stop already on SDR shows where, and moves that call. */
export async function listPendingSdrFor(accountIds: string[]): Promise<SdrScheduleItem[]> {
  const ids = [...new Set(accountIds.filter((v) => /^[\w-]+$/.test(v)))].slice(0, 60);
  if (!isConfigured() || !ids.length) return [];
  return sbGet<SdrScheduleItem>(
    "nb_sdr_schedule",
    new URLSearchParams({
      select: "id,account_id,scheduled_date,priority",
      account_id: `in.(${ids.join(",")})`,
      status: "eq.pending",
      scheduled_date: `gte.${todayStartLA().slice(0, 10)}`,
      order: "scheduled_date.asc",
      limit: "120",
    }),
  );
}

export type NewSdrScheduleItem = {
  account_id?: string | null;
  prospect_name?: string | null;
  prospect_phone?: string | null;
  kind: "call" | "visit";
  scheduled_date: string;
  notes?: string | null;
  priority?: SdrPriority | null;
};

/** Scope is asserted here: an account_id must be in Juan's own book. A
 *  prospect row (account_id null) belongs to nobody's book yet. */
export async function insertSdrScheduleItem(input: NewSdrScheduleItem): Promise<SdrScheduleItem> {
  if (input.account_id) {
    const owned = await sbGet<{ id: string }>(
      "nb_accounts",
      new URLSearchParams({ select: "id", id: `eq.${input.account_id}`, hubspot_owner_id: `eq.${await myOwnerId()}`, limit: "1" }),
    );
    if (!owned[0]) throw new Error("That account is not in Juan's book, nothing was scheduled.");
  }
  const [row] = await sbWrite<SdrScheduleItem>("nb_sdr_schedule", "POST", {
    id: randId("sdr"),
    account_id: input.account_id ?? null,
    prospect_name: input.prospect_name ?? null,
    prospect_phone: input.prospect_phone ?? null,
    kind: input.kind,
    scheduled_date: input.scheduled_date,
    notes: input.notes ?? null,
    priority: input.priority ?? null,
    status: "pending",
    origin: "manual",
  });
  return row;
}

export async function rescheduleSdrScheduleItem(id: string, scheduledDate: string, priority?: SdrPriority | null): Promise<SdrScheduleItem> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate)) throw new Error("Not a date.");
  const patch: Record<string, unknown> = { scheduled_date: scheduledDate, rescheduled_at: new Date().toISOString() };
  if (priority === "high" || priority === "mid" || priority === "low") patch.priority = priority;
  const [row] = await sbWrite<SdrScheduleItem>(
    "nb_sdr_schedule",
    "PATCH",
    patch,
    new URLSearchParams({ id: `eq.${id}` }),
  );
  return row;
}

export async function setSdrScheduleStatus(
  id: string,
  status: "pending" | "done" | "skipped",
  completedActivityId?: number | null,
): Promise<SdrScheduleItem> {
  const patch: Record<string, unknown> = { status };
  if (completedActivityId !== undefined) patch.completed_activity_id = completedActivityId;
  const [row] = await sbWrite<SdrScheduleItem>("nb_sdr_schedule", "PATCH", patch, new URLSearchParams({ id: `eq.${id}` }));
  return row;
}

// ---------------------------------------------------------------------------
// SDR widget: one call's result from the home screen, and the day's tally
// ---------------------------------------------------------------------------

/** UTC instant of 00:00 in Los Angeles on `iso` (YYYY-MM-DD), DST-correct. */
export function laMidnightUtc(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d, 12));
  const name = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "shortOffset" })
    .formatToParts(probe)
    .find((p) => p.type === "timeZoneName")?.value ?? "GMT-8";
  const hours = Number(name.replace("GMT", "") || "0");
  return new Date(Date.UTC(y, m - 1, d, -hours)).toISOString();
}

export type SdrTally = { callsToday: number; reachedToday: number; reachedWeek: number };

/**
 * What the widget counts. A call made today is a call activity the rep
 * logged today, or a row scheduled today that was checked off by hand with
 * no activity behind it (the app's bare checkmark). Reached is the logged
 * outcome, today and since Monday. Two narrow reads, a few hundred bytes.
 */
export async function getSdrTally(dayIso: string): Promise<SdrTally> {
  const me = await currentUser();
  const [y, m, d] = dayIso.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
  const monday = new Date(Date.UTC(y, m - 1, d - ((dow + 6) % 7))).toISOString().slice(0, 10);
  const [acts, checked] = await Promise.all([
    sbGet<{ id: number; at: string; outcome: string | null }>(
      "nb_activities",
      new URLSearchParams({ select: "id,at,outcome", kind: "eq.call", actor: `eq.${me.id}`, at: `gte.${laMidnightUtc(monday)}` }),
    ),
    sbGet<{ id: string; account_id: string | null }>(
      "nb_sdr_schedule",
      new URLSearchParams({ select: "id,account_id", kind: "eq.call", status: "eq.done", scheduled_date: `eq.${dayIso}`, completed_activity_id: "is.null" }),
    ),
  ]);
  const start = laMidnightUtc(dayIso);
  const end = laMidnightUtc(new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10));
  const today = acts.filter((a) => a.at >= start && a.at < end);
  /* A hand-checked row is the rep's only when its account is in their book. */
  const ids = checked.map((r) => r.account_id).filter((v): v is string => Boolean(v));
  let mineChecked = checked.filter((r) => !r.account_id && me.id === DEFAULT_USER).length;
  if (ids.length > 0) {
    const owned = await sbGet<{ id: string }>(
      "nb_accounts",
      new URLSearchParams({ select: "id", id: `in.(${ids.join(",")})`, hubspot_owner_id: `eq.${me.ownerId}` }),
    );
    mineChecked += owned.length;
  }
  return {
    callsToday: today.length + mineChecked,
    reachedToday: today.filter((a) => a.outcome === "reached").length,
    reachedWeek: acts.filter((a) => a.outcome === "reached" && a.at < end).length,
  };
}

export async function getSdrScheduleItem(id: string): Promise<SdrScheduleItem | null> {
  const rows = await sbGet<SdrScheduleItem>("nb_sdr_schedule", new URLSearchParams({ select: "*", id: `eq.${id}`, limit: "1" }));
  return rows[0] ?? null;
}

/** True when `accountId` is in the signed-in rep's book. */
export async function isInMyBook(accountId: string): Promise<boolean> {
  const rows = await sbGet<{ id: string }>(
    "nb_accounts",
    new URLSearchParams({ select: "id", id: `eq.${accountId}`, hubspot_owner_id: `eq.${await myOwnerId()}`, limit: "1" }),
  );
  return Boolean(rows[0]);
}

/**
 * Claim a pending row for one result, atomically. The PATCH only matches a
 * row still pending on the date the caller saw, so of two taps racing on the
 * same call exactly one gets the row back; the other gets null and writes
 * nothing. `patch` is the done or the moved-date write.
 */
export async function claimPendingSdrRow(id: string, seenDate: string, patch: Record<string, unknown>): Promise<SdrScheduleItem | null> {
  const [row] = await sbWrite<SdrScheduleItem>(
    "nb_sdr_schedule",
    "PATCH",
    patch,
    new URLSearchParams({ id: `eq.${id}`, status: "eq.pending", scheduled_date: `eq.${seenDate}` }),
  );
  return row ?? null;
}

/** Put a claimed row back exactly as it was, when the filing behind the
 *  claim failed. */
export async function restoreSdrRow(id: string, prior: Pick<SdrScheduleItem, "status" | "scheduled_date" | "rescheduled_at">): Promise<void> {
  await sbWrite("nb_sdr_schedule", "PATCH", prior, new URLSearchParams({ id: `eq.${id}` }));
}

export type AccountCallCard = {
  name: string;
  phone: string | null;
  area: string | null;
  businessHours: Record<string, string[][]> | null;
};

export async function getAccountCallCards(ids: string[]): Promise<Record<string, AccountCallCard>> {
  if (ids.length === 0) return {};
  const rows = await sbGet<{ id: string; name: string; phone: string | null; area: string | null; business_hours: Record<string, string[][]> | null }>(
    "nb_accounts",
    // The signed-in rep's book only: a card opened by id (?account=) never shows another rep's client.
    new URLSearchParams({ select: "id,name,phone,area,business_hours", id: `in.(${ids.join(",")})`, hubspot_owner_id: `eq.${await myOwnerId()}` }),
  );
  return Object.fromEntries(
    rows.map((a) => [a.id, { name: a.name, phone: a.phone, area: a.area, businessHours: a.business_hours }]),
  );
}

/** What a call card needs to say what they buy and when we last touched:
 *  top products by units, the last order date, the latest real touchpoint.
 *  Three narrow reads for the whole week's list, not one per card. */
export async function getCallContexts(ids: string[]): Promise<Record<string, CallContextInput>> {
  if (ids.length === 0 || !isConfigured()) return {};
  const inIds = `in.(${ids.join(",")})`;
  const [accounts, lines, acts] = await Promise.all([
    sbGet<{ id: string; last_order_at: string | null }>(
      "nb_accounts",
      new URLSearchParams({ select: "id,last_order_at", id: inIds, hubspot_owner_id: `eq.${await myOwnerId()}` }),
    ),
    sbGet<{ account_id: string; product_name: string | null; qty: number | null; line_revenue_cents: number; general_category: string | null }>(
      "nb_order_lines",
      new URLSearchParams({ select: "account_id,product_name,qty,line_revenue_cents,general_category", account_id: inIds, limit: "5000" }),
    ),
    sbGet<{ account_id: string; at: string; kind: string; origin: string }>(
      "nb_v_activities_effective",
      new URLSearchParams({
        select: "account_id,at,kind:effective_kind,origin",
        account_id: inIds,
        retracted: "is.false",
        effective_kind: "in.(call,meeting,visit,email_out,email_in)",
        order: "at.desc",
        limit: "1000",
      }),
    ),
  ]);
  const out: Record<string, CallContextInput> = {};
  for (const a of accounts) out[a.id] = { topProducts: [], lastOrderAt: a.last_order_at, lastTouch: null };
  const units = new Map<string, Map<string, number>>();
  for (const l of lines) {
    if (!out[l.account_id] || !l.product_name) continue;
    if (isLiterature({ ...l, order_id: "" })) continue;
    const m = units.get(l.account_id) ?? new Map<string, number>();
    m.set(l.product_name, (m.get(l.product_name) ?? 0) + (l.qty ?? 0));
    units.set(l.account_id, m);
  }
  for (const [id, m] of units) {
    out[id].topProducts = [...m.entries()].filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  }
  for (const act of acts) {
    const c = out[act.account_id];
    if (c && !c.lastTouch && act.origin !== "enriched") c.lastTouch = { at: act.at, kind: act.kind };
  }
  return out;
}

/** A light, single-account-name-search picker, filtered server-side. */
export async function searchOwnedAccounts(
  nameQuery: string,
  limit = 8,
): Promise<{ id: string; name: string; city: string | null; phone: string | null; area: string | null }[]> {
  const q = nameQuery.trim().replace(/[%,]/g, "");
  if (!q) return [];
  return sbGet(
    "nb_accounts",
    new URLSearchParams({
      select: "id,name,city,phone,area",
      hubspot_owner_id: `eq.${await myOwnerId()}`,
      closed_at: "is.null",
      name: `ilike.*${q}*`,
      order: "name.asc",
      limit: String(limit),
    }),
  );
}

/** A person-name search across Juan's owned, open accounts. */
export async function searchOwnedContacts(
  nameQuery: string,
  limit = 8,
): Promise<{ id: string; name: string; title: string | null; account_id: string; account_name: string; city: string | null; phone: string | null }[]> {
  const q = nameQuery.trim().replace(/[%,]/g, "");
  if (!q) return [];
  const hits = await sbGet<{ id: string; first_name: string | null; last_name: string | null; title: string | null; phone: string | null; account_id: string }>(
    "nb_contacts",
    new URLSearchParams({ select: "id,first_name,last_name,title,phone,account_id", or: `(first_name.ilike.*${q}*,last_name.ilike.*${q}*)`, limit: String(limit * 3) }),
  );
  if (hits.length === 0) return [];
  const accountIds = [...new Set(hits.map((h) => h.account_id))];
  const accounts = await sbGet<{ id: string; name: string; city: string | null; phone: string | null }>(
    "nb_accounts",
    new URLSearchParams({ select: "id,name,city,phone", id: `in.(${accountIds.join(",")})`, hubspot_owner_id: `eq.${await myOwnerId()}`, closed_at: "is.null" }),
  );
  const byId = new Map(accounts.map((a) => [a.id, a]));
  return hits
    .map((h) => {
      const a = byId.get(h.account_id);
      if (!a) return null;
      const name = [h.first_name, h.last_name].filter(Boolean).join(" ") || h.title || "Contact";
      return { id: h.id, name, title: h.first_name || h.last_name ? h.title : null, account_id: a.id, account_name: a.name, city: a.city, phone: h.phone ?? a.phone };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Territory areas and the priority book
// ---------------------------------------------------------------------------

export type TerritoryArea = { id: string; label: string; color: string };

export async function listAreas(): Promise<TerritoryArea[]> {
  return sbGet<TerritoryArea>("nb_territory_areas", new URLSearchParams({ select: "id,label,color", order: "display_order.asc" }));
}

import {
  areaProspectCounts,
  buildSignals,
  byOriginThenPriority,
  computePriority,
  CORP_PREFILTER,
  laDay,
  NOTE_PREFILTER,
  type PriorityInput,
  type PriorityResult,
  type RawNote,
  type RawOrder,
  type RawOrderEmail,
  type RawTouch,
  TOUCH_KINDS,
  type Readiness,
} from "./priority";

export type PriorityBook = {
  byId: Map<string, PriorityResult>;
  ranked: { account: PriorityInput; result: PriorityResult }[];
  areaProspects: Map<string, number>;
  /** LA day (YYYY-MM-DD) of the last visit, call or email, per account. */
  lastTouch: Map<string, string>;
};

/**
 * The book is a handful of reads, about 515 KB together (measured
 * 2026-10-02: accounts 198 KB, potential 35 KB, orders ~105 KB, touches 87 KB,
 * notes prefiltered in Postgres 85 KB, corporate notes 1 KB), and it changes
 * on the scale of visits, not seconds, yet Prospect, the Route map and every client
 * view ask for it. One copy per warm server for ten minutes, shared by
 * concurrent callers; a write that moves a score drops it
 * (invalidatePriorityBook).
 */
const BOOK_TTL_MS = 10 * 60 * 1000;
/* One memo per rep: each rep's book is a different book. */
const bookMemos = new Map<string, { at: number; p: Promise<PriorityBook> }>();

export function invalidatePriorityBook(): void {
  bookMemos.clear();
}

export async function getPriorityBook(): Promise<PriorityBook> {
  const owner = await myOwnerId();
  const hit = bookMemos.get(owner);
  if (hit && Date.now() - hit.at < BOOK_TTL_MS) return hit.p;
  const memo = { at: Date.now(), p: readPriorityBook() };
  bookMemos.set(owner, memo);
  memo.p.catch(() => {
    if (bookMemos.get(owner) === memo) bookMemos.delete(owner);
  });
  return memo.p;
}

/** PostgREST caps a response at 1,000 rows; page until a short page. */
async function sbGetAll<T>(table: string, params: URLSearchParams): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const p = new URLSearchParams(params);
    p.set("limit", "1000");
    p.set("offset", String(offset));
    const page = await sbGet<T>(table, p);
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

/** Ids per `in.(...)` filter: about 3 KB of URL, well under the gateway's limit. */
const IN_CHUNK = 300;

/** sbGetAll scoped to `column` in `ids`, a chunk of ids per request, all at once. */
async function sbGetAllIn<T>(table: string, params: URLSearchParams, column: string, ids: string[]): Promise<T[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) chunks.push(ids.slice(i, i + IN_CHUNK));
  const pages = await Promise.all(
    chunks.map((chunk) => {
      const p = new URLSearchParams(params);
      p.set(column, `in.(${chunk.join(",")})`);
      return sbGetAll<T>(table, p);
    }),
  );
  return pages.flat();
}

async function readPriorityBook(): Promise<PriorityBook> {
  const empty: PriorityBook = { byId: new Map(), ranked: [], areaProspects: new Map(), lastTouch: new Map() };
  if (!isConfigured()) return empty;

  const since = new Date(Date.now() - 121 * 86_400_000).toISOString().slice(0, 10);
  // The rep's accounts first; every other read is scoped to their ids, so the
  // book carries only the rows it scores (it used to read every rep's).
  const accounts = await sbGetAll<{
    id: string;
    name: string;
    lifecycle: string | null;
    phone: string | null;
    trailing_12m_revenue: number | null;
    lifetime_revenue: number | null;
    first_order_at: string | null;
    last_order_at: string | null;
    expected_reorder_days: number | null;
    places_status: string | null;
    closed_at: string | null;
    do_not_visit: boolean | null;
    area: string | null;
    readiness: Readiness | null;
    channel: string | null;
    origin: string | null;
    store_type: string | null;
    potential_juan: string | null;
    potential_hq: string | null;
    locations_count: number | null;
    places_rating_count: number | null;
  }>(
    "nb_accounts",
    new URLSearchParams({
      select:
        "id,name,lifecycle,phone,area,trailing_12m_revenue,lifetime_revenue,first_order_at,last_order_at,expected_reorder_days,places_status,closed_at,do_not_visit,readiness,channel,origin,store_type,potential_juan,potential_hq,locations_count,places_rating_count",
      hubspot_owner_id: `eq.${await myOwnerId()}`,
      lifecycle: "neq.waypoint",
      closed_at: "is.null",
      chain_excluded: "eq.false",
      order: "id.asc",
    }),
  );
  const ids = accounts.map((a) => a.id);
  const [grades, drafts, orders, touches, notes, corpNotes, orderEmails] = await Promise.all([
    sbGetAllIn<{ account_id: string; potential_grade: string | null }>(
      "nb_v_account_potential",
      new URLSearchParams({ select: "account_id,potential_grade", order: "account_id.asc" }),
      "account_id",
      ids,
    ),
    sbGet<{ account_id: string | null; urgency: number | null; urgency_reason: string | null }>(
      "nb_outbound_drafts",
      new URLSearchParams({ select: "account_id,urgency,urgency_reason", status: "eq.pending", limit: "500" }),
    ),
    sbGetAllIn<RawOrder>("nb_orders", new URLSearchParams({ select: "account_id,ordered_at,revenue_cents", order: "id.asc" }), "account_id", ids),
    sbGetAllIn<RawTouch>(
      "nb_v_activities_effective",
      new URLSearchParams({
        select: "account_id,at,effective_kind,outcome",
        retracted: "is.false",
        effective_kind: `in.(${TOUCH_KINDS.join(",")})`,
        order: "id.asc",
      }),
      "account_id",
      ids,
    ),
    sbGetAllIn<RawNote>(
      "nb_v_activities_effective",
      new URLSearchParams({ select: "account_id,at,detail", retracted: "is.false", at: `gte.${since}`, detail: `imatch.${NOTE_PREFILTER}`, order: "id.asc" }),
      "account_id",
      ids,
    ),
    sbGetAllIn<RawNote>(
      "nb_v_activities_effective",
      new URLSearchParams({ select: "account_id,at,detail", retracted: "is.false", detail: `imatch.${CORP_PREFILTER}`, order: "id.asc" }),
      "account_id",
      ids,
    ),
    sbGetAllIn<RawOrderEmail>("nb_order_emails", new URLSearchParams({ select: "account_id,no_charge", order: "id.asc" }), "account_id", ids),
  ]);

  const gradeById = new Map(grades.map((g) => [g.account_id, g.potential_grade]));
  const urgencyById = new Map<string, { urgency: number | null; urgency_reason: string | null }>();
  for (const d of drafts) {
    if (!d.account_id) continue;
    const prev = urgencyById.get(d.account_id);
    if (!prev || (d.urgency ?? -1) > (prev.urgency ?? -1)) urgencyById.set(d.account_id, d);
  }

  const signals = buildSignals({ orders, touches, notes, corpNotes, orderEmails }, laDay(new Date()));
  const inputs: PriorityInput[] = accounts.map((a) => ({
    ...a,
    tier: gradeById.get(a.id) ?? null,
    urgency: urgencyById.get(a.id)?.urgency ?? null,
    urgency_reason: urgencyById.get(a.id)?.urgency_reason ?? null,
  }));

  const byId = computePriority(inputs, signals);
  // A store whose buying is decided at corporate and that is not buying from
  // me now is corporate work, not a field prospect, same as the action lists.
  const ranked = inputs
    .map((account) => ({ account, result: byId.get(account.id)! }))
    .filter((r) => r.result.score !== null)
    .filter((r) => !(r.result.corporate && !isBuying(r.account, signals)))
    .sort(byOriginThenPriority);

  const lastTouch = new Map<string, string>();
  for (const [id, s] of signals) if (s.lastTouch) lastTouch.set(id, s.lastTouch);

  return { byId, ranked, areaProspects: areaProspectCounts(inputs, byId), lastTouch };
}

/** Buying now, the action lists' test: ERP revenue in the window, an order
 *  through me, or a last ERP order on or after 2025-07-01. */
function isBuying(a: PriorityInput, signals: ReturnType<typeof buildSignals>): boolean {
  const s = signals.get(a.id);
  return Boolean((s && (s.rev12 > 0 || s.ordersMe > 0)) || (a.last_order_at && a.last_order_at.slice(0, 10) >= "2025-07-01"));
}

// ---------------------------------------------------------------------------
// Quick enrichment write (see quick-enrich.ts for the model call itself)
// ---------------------------------------------------------------------------

const HOURS_TIER_RANK: Record<string, number> = { manual_note: 0, website: 1, places: 2 };

export type QuickEnrichPatch = {
  business_hours: Record<string, string[][]> | null;
  hours_source_tier: "website" | "places" | null;
  hours_found_by: string | null;
  current_state: string | null;
  future_state: string | null;
  impact: string | null;
  gap_summary_found_by: string | null;
  /** The newest call/meeting the Angle was written from. */
  inputs_at: string | null;
};

export type QuickEnrichReport = {
  business_hours: { status: "filled" | "updated" | "skipped_stronger_tier" } | null;
  gap_summary: { status: "filled" } | null;
};

/** A stronger hours tier already on file is never demoted by a weaker one.
 *  The Angle is written where it is blank, where it restates a card fact
 *  (angle.ts), or where a call or meeting has landed since it was written:
 *  blank-fill only is how an Angle from September kept describing a clinic
 *  after Juan found a private house in October. */
export async function applyQuickEnrichment(accountId: string, patch: QuickEnrichPatch): Promise<QuickEnrichReport> {
  const report: QuickEnrichReport = { business_hours: null, gap_summary: null };
  const row = await getAccount(accountId);
  if (!row) return report;

  const dbPatch: Record<string, unknown> = {};
  const status = { ...(row.enrichment_status || {}) };

  if (patch.business_hours && patch.hours_source_tier) {
    const existingTier = row.enrichment_status?.business_hours?.source_tier as string | undefined;
    const existingRank = existingTier ? (HOURS_TIER_RANK[existingTier] ?? 99) : 99;
    const newRank = HOURS_TIER_RANK[patch.hours_source_tier];
    const same = JSON.stringify(row.business_hours ?? null) === JSON.stringify(patch.business_hours);
    if (same) {
      // The same hours again: nothing to write, nothing to report.
    } else if (newRank <= existingRank) {
      dbPatch.business_hours = patch.business_hours;
      status.business_hours = { source_tier: patch.hours_source_tier, found_by: patch.hours_found_by ?? "prospect_quick_enrich", at: new Date().toISOString() };
      report.business_hours = { status: row.business_hours ? "updated" : "filled" };
    } else {
      report.business_hours = { status: "skipped_stronger_tier" };
    }
  }

  const gs = (row.enrichment_status?.gap_summary ?? {}) as { at?: string; inputs_at?: string };
  const blank = !row.current_state && !row.future_state && !row.impact;
  const restatesCard = [row.current_state, row.future_state, row.impact].some(statesCardFact);
  const stale = !!patch.inputs_at && patch.inputs_at > (gs.inputs_at ?? gs.at ?? "");
  // A complete angle or none: a lone sentence never replaces a whole one.
  if ((blank || restatesCard || stale) && patch.current_state && patch.future_state) {
    dbPatch.current_state = patch.current_state;
    dbPatch.future_state = patch.future_state;
    dbPatch.impact = patch.impact;
    const at = new Date().toISOString();
    status.gap_summary = { source_tier: "prospect_quick_enrich", found_by: patch.gap_summary_found_by ?? "prospect_quick_enrich", at, inputs_at: patch.inputs_at ?? at };
    report.gap_summary = { status: "filled" };
  }

  if (Object.keys(dbPatch).length > 0) {
    dbPatch.enrichment_status = status;
    await sbWrite("nb_accounts", "PATCH", dbPatch, new URLSearchParams({ id: `eq.${accountId}` }));
  }
  return report;
}
