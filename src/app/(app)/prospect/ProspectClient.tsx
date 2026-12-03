"use client";

/**
 * Prospect. A scored call list you work down with one thumb: tap a row,
 * the account opens below with its contacts, opening hours, and Angle
 * panel, call with one tap, mark it done, move on.
 *
 * Ported from the NutriBiotic OS's sdr-ui.tsx
 * (portfolio/src/app/nutribiotic/lib/sdr-ui.tsx). Every write goes through
 * an /api/prospect/* route handler with an Idempotency-Key, never a Server
 * Action (PORTING.md).
 *
 * NOT PORTED IN THIS PASS (see this agent's handback for why): the shared
 * five-section filter bar and chains/practices/prospects hide toggles
 * (nb_ui_prefs, also read by Route Planner's map), "add to route"
 * (nb_ui_prefs.route_draft, Route Planner's own draft), and the inline
 * call-logging capture box (the touchpoint pipeline, shared with Visit
 * Logger, not yet in this repo). Marking a call done stands alone, the same
 * "done by hand, no logged call" case the source app already supports.
 */

import { WarmthPicker } from "../../../lib/features/clients/WarmthPicker";
import { collapseEmailSignature } from "@/lib/shared/email-signature";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import Link from "next/link";
import { apiFetch } from "../../../lib/core/api";
import { useUndoWindow } from "../../../lib/core/undo";
import { Card, Ico, SuccessNote, ghostBtn, inputCls, primaryBtn } from "../../../lib/core/ui";
import { FindContacts } from "../../../lib/features/enrich/ui";
import { TouchpointCapture } from "../../../lib/features/visit/ui";
import { dayLabel as routeDayLabel, workingDayIso } from "../../../lib/features/route/field-week";
import { useAddToRoute } from "../../../lib/features/route/use-add-to-route";
import { useFlag } from "../../../lib/core/me";
import { SdrStopButton, type QueuedSdr } from "../route/StopOutreach";
import { fmtRanges, hoursStatus, laTodayKey, weekOrderedHours, type BusinessHours } from "../../../lib/features/prospect/hours";
import { orderWindowLabel } from "../../../lib/features/prospect/purchases";
import { HUBSPOT_COMPANY_URL, daysAgo, dueInDays, exactDaysAgo, fullAddress, googleMapsUrl, money } from "../../../lib/features/prospect/format";
import { withinTrailing12mo } from "../../../lib/features/clients/ui";
import { FoldBody, FoldHeader, FoldSection, useFolded } from "../../../lib/features/prospect/folds";

// ---------------------------------------------------------------------------
// Types (mirror the /api/prospect/schedule and /api/prospect/account shapes)
// ---------------------------------------------------------------------------

type SdrPriority = "low" | "mid" | "high";

type ScheduleItem = {
  id: string;
  account_id: string | null;
  prospect_name: string | null;
  prospect_phone: string | null;
  kind: "call" | "visit";
  scheduled_date: string;
  status: "pending" | "done" | "skipped";
  priority: SdrPriority | null;
  rescheduled_at: string | null;
  displayName: string;
  displayPhone: string | null;
  area: string | null;
  businessHours: BusinessHours | null;
  priorityScore: number | null;
  priorityReason: string | null;
  priorityBand: "now" | "soon" | "later" | "unscored" | null;
  /** "Set up Wed": why this call is on the list, from the queue row's notes. */
  callReason?: string | null;
  /** The queue row's full note, shown as Why today above the log box. */
  notes?: string | null;
  /** "Buys GSE Liquid Concentrate · Met Oct 28" */
  buying?: string | null;
};

type AreaGroup = { id: string; label: string; color: string; prospects: number };

type AccountPanelData = {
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
  leadStatus: string | null;
  potentialJuan: string | null;
  readiness: "urgent" | "hot" | "normal" | "cold" | null;
  quirks: string | null;
  currentState: string | null;
  futureState: string | null;
  impact: string | null;
  lastOrderAt: string | null;
  lifetimeRevenue: number | null;
  expectedReorderAt: string | null;
  purchases: { orderCount: number; since: string | null; topItems: { name: string; qty: number; revenueCents: number; last3Qty: number; last: string | null }[]; smallItems: { name: string; qty: number; revenueCents: number; last3Qty: number; last: string | null }[] } | null;
  businessHours: BusinessHours | null;
  hubspotCompanyId: string | null;
  contacts: { id: string; name: string; title: string | null; phone: string | null; email: string | null; isDecisionMaker: boolean }[];
  activities: { at: string; kind: string; detail: string | null }[];
};

type SearchHit = { accountId: string; accountName: string; city: string | null; phone: string | null; area: string | null; contactName: string | null; contactTitle: string | null };

// ---------------------------------------------------------------------------
// Shared style tokens (16px text / 44px targets, per PORTING.md)
// ---------------------------------------------------------------------------

// primaryBtn, ghostBtn, inputCls come from lib/core/ui (PORTING.md); this
// feature only extends them for the two shapes core doesn't cover.
const callBtn =
  "inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-[#8A2E2E] px-4 text-[14px] font-medium text-white transition-transform active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100";
const iconBtn =
  "flex h-11 w-11 shrink-0 items-center justify-center rounded-md border text-[#5B6560] transition-transform active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100";

/** A day's calls in three lists, then any row without a tier. */
const TIERS: { key: SdrPriority | null; label: string | null }[] = [
  { key: "high", label: "High" },
  { key: "mid", label: "Med" },
  { key: "low", label: "Low" },
  { key: null, label: null },
];

function addDaysIso(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function dayLabel(iso: string, todayIso: string): string {
  const diffDays = Math.round((new Date(`${iso}T00:00:00`).getTime() - new Date(`${todayIso}T00:00:00`).getTime()) / 86_400_000);
  const d = new Date(`${iso}T00:00:00`);
  const md = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  if (diffDays === 0) return `Today, ${md}`;
  if (diffDays === 1) return `Tomorrow, ${md}`;
  return `${d.toLocaleDateString("en-US", { weekday: "short" })}, ${md}`;
}

function quickDayLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  return `${d.toLocaleDateString("en-US", { weekday: "short" })} ${d.getDate()}`;
}

function nextDays(todayIso: string, count: number): string[] {
  const out: string[] = [];
  for (let n = 1; out.length < count; n++) out.push(addDaysIso(todayIso, n));
  return out;
}

/** Monday of the work week that `iso` falls in, same YYYY-MM-DD shape. */
function mondayOfIso(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = date.getUTCDay(); // 0 Sun .. 6 Sat
  const sinceMonday = (dow + 6) % 7;
  date.setUTCDate(date.getUTCDate() - sinceMonday);
  return date.toISOString().slice(0, 10);
}

/** "Oct 15-19", the Monday-Friday span of the work week `n` weeks after
 *  today's own work week, so "push back" always lands on a real calendar
 *  range instead of a relative "1 week" label. */
function pushBackWeeks(todayIso: string, count: number): { iso: string; label: string }[] {
  const thisMonday = mondayOfIso(todayIso);
  const out: { iso: string; label: string }[] = [];
  for (let n = 1; n <= count; n++) {
    const mon = addDaysIso(thisMonday, n * 7);
    const fri = addDaysIso(mon, 4);
    const monD = new Date(`${mon}T00:00:00`);
    const friD = new Date(`${fri}T00:00:00`);
    const monMonth = monD.toLocaleDateString("en-US", { month: "short" });
    const friMonth = friD.toLocaleDateString("en-US", { month: "short" });
    const label = monMonth === friMonth ? `${monMonth} ${monD.getDate()}-${friD.getDate()}` : `${monMonth} ${monD.getDate()}-${friMonth} ${friD.getDate()}`;
    out.push({ iso: mon, label });
  }
  return out;
}

function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return Math.random().toString(36).slice(2, 10);
}

/** Plain refresh glyph for "Enrich further" (the banned sparkle icon is gone from core ui;
 *  feature-local since lib/core was out of
 *  scope for this pass). Matches Ico's own stroke weight and viewBox. */
function RefreshIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M12.8 8.4A4.8 4.8 0 1 1 11.3 4.7" />
      <path d="M12.8 3.4v3.4h-3.4" />
    </svg>
  );
}

const noopSubscribe = () => () => {};

/** False in the server HTML and during hydration, true once on the phone, so
 *  anything read from the clock renders after mount and never mismatches. */
function useMounted(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false);
}

function OpenBadge({ businessHours, closedOnly = false }: { businessHours: BusinessHours | null | undefined; closedOnly?: boolean }) {
  const mounted = useMounted();
  const status = mounted ? hoursStatus(businessHours) : null;
  if (!status || (closedOnly && status.open)) return null;
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[12px] font-medium ${status.open ? "bg-[#E3EFE6] text-[#3D6B4A]" : "bg-[#ECEAE1] text-[#8A928C]"}`}>
      <span className={`h-[6px] w-[6px] rounded-full ${status.open ? "bg-[#3D6B4A]" : "bg-[#B7ACA0]"}`} />
      {status.label}
    </span>
  );
}

function Fact({ label, value, href }: { label: string; value: string | null; href?: string }) {
  if (!value) return null;
  return (
    <div className="flex items-baseline gap-1.5 text-[14px]">
      <span className="text-[#8A928C]">{label}</span>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="text-[#3D6B4A] hover:underline">
          {value}
        </a>
      ) : (
        <span className="text-[#3D4A44]">{value}</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function GlobalSearch({ todayIso, onView, onAdded }: { todayIso: string; onView: (hit: SearchHit) => void; onAdded: (item: ScheduleItem) => void }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [pending, startTransition] = useTransition();
  const [addingFor, setAddingFor] = useState<string | null>(null);
  const [dateValue, setDateValue] = useState(() => workingDayIso());

  function search(q: string) {
    setQuery(q);
    setAddingFor(null);
    if (q.trim().length < 2) {
      setHits([]);
      return;
    }
    startTransition(async () => {
      const res = await apiFetch(`/api/prospect/search?q=${encodeURIComponent(q)}`);
      const j = await res.json();
      setHits(j.ok ? j.hits : []);
    });
  }

  function confirmAdd(hit: SearchHit) {
    startTransition(async () => {
      const res = await apiFetch("/api/prospect/schedule", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": newId() },
        body: JSON.stringify({ account_id: hit.accountId, kind: "call", scheduled_date: dateValue }),
      });
      const j = await res.json();
      if (!j.ok) return;
      onAdded({
        ...j.result,
        displayName: hit.accountName,
        displayPhone: hit.phone,
        area: hit.area,
        businessHours: null,
        priorityScore: null,
        priorityReason: null,
        priorityBand: null,
      });
      setAddingFor(null);
      setQuery("");
      setHits([]);
    });
  }

  return (
    <div className="relative">
      <div className="relative">
        <input value={query} onChange={(e) => search(e.target.value)} placeholder="Search your accounts and contacts" autoComplete="off" className={`${inputCls} pl-10`} />
        <div className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[#8A928C]">
          <Ico name="search" size={15} />
        </div>
      </div>
      {query.trim().length >= 2 && (
        <div className="absolute z-20 mt-1.5 w-full rounded-md border border-[#E2DFD5] bg-white shadow-sm">
          {pending && hits.length === 0 ? (
            <div className="px-3 py-3 text-[14px] text-[#8A928C]">Searching</div>
          ) : hits.length === 0 ? (
            <div className="px-3 py-3 text-[14px] text-[#8A928C]">No match in your book.</div>
          ) : (
            hits.map((hit) => (
              <div key={hit.accountId} className="flex flex-wrap items-center justify-between gap-2 border-b border-[#F0EEE6] p-2.5 last:border-b-0">
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-medium text-[#14201B]">
                    {hit.contactName ? `${hit.contactName}${hit.contactTitle ? `, ${hit.contactTitle}` : ""}, ${hit.accountName}` : hit.accountName}
                  </div>
                  <div className="text-[12.5px] text-[#8A928C]">{[hit.city, hit.phone].filter(Boolean).join(", ") || " "}</div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {addingFor === hit.accountId ? (
                    <>
                      <input type="date" value={dateValue} onChange={(e) => setDateValue(e.target.value)} className={`${inputCls} w-[150px]`} />
                      <button onClick={() => confirmAdd(hit)} disabled={pending} className={primaryBtn}>
                        Add
                      </button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => { setAddingFor(hit.accountId); setDateValue(workingDayIso()); }} className={ghostBtn}>
                        Add to day
                      </button>
                      <button onClick={() => onView(hit)} className={ghostBtn}>
                        View
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add to a day
// ---------------------------------------------------------------------------

function AddToDayForm({ date, onAdded }: { date: string; onAdded: (item: ScheduleItem) => void }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"account" | "prospect">("account");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ id: string; name: string; city: string | null; phone: string | null; area: string | null }[]>([]);
  const [picked, setPicked] = useState<{ id: string; name: string; city: string | null; phone: string | null; area: string | null } | null>(null);
  const [prospectName, setProspectName] = useState("");
  const [prospectPhone, setProspectPhone] = useState("");
  const [pending, startTransition] = useTransition();

  function search(q: string) {
    setQuery(q);
    setPicked(null);
    if (q.trim().length < 2) {
      setHits([]);
      return;
    }
    startTransition(async () => {
      const res = await apiFetch(`/api/prospect/search?q=${encodeURIComponent(q)}`);
      const j = await res.json();
      setHits(j.ok ? j.hits.map((h: SearchHit) => ({ id: h.accountId, name: h.accountName, city: h.city, phone: h.phone, area: h.area })) : []);
    });
  }

  function reset() {
    setQuery("");
    setHits([]);
    setPicked(null);
    setProspectName("");
    setProspectPhone("");
    setOpen(false);
  }

  function submit() {
    if (mode === "account" && !picked) return;
    if (mode === "prospect" && !prospectName.trim()) return;
    startTransition(async () => {
      const res = await apiFetch("/api/prospect/schedule", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": newId() },
        body: JSON.stringify({
          account_id: mode === "account" ? picked!.id : null,
          prospect_name: mode === "prospect" ? prospectName.trim() : null,
          prospect_phone: mode === "prospect" ? prospectPhone.trim() || null : null,
          kind: "call",
          scheduled_date: date,
        }),
      });
      const j = await res.json();
      if (!j.ok) return;
      onAdded({
        ...j.result,
        displayName: mode === "account" ? picked!.name : prospectName.trim(),
        displayPhone: mode === "account" ? picked!.phone : prospectPhone.trim() || null,
        area: mode === "account" ? picked!.area : null,
        businessHours: null,
        priorityScore: null,
        priorityReason: null,
        priorityBand: null,
      });
      reset();
    });
  }

  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-[#D8D4C8] text-[13.5px] font-medium text-[#8A928C] transition-colors hover:border-[#B8B3A4] hover:text-[#5B6560]">
        <Ico name="plus" size={13} />
        Add to this day
      </button>
    );
  }

  return (
    <div className="rounded-md border border-[#E2DFD5] bg-[#FAF9F5] p-3">
      <div className="mb-2 flex gap-1.5">
        <button onClick={() => setMode("account")} className={`min-h-11 rounded-md px-2.5 py-2 text-[13px] font-medium ${mode === "account" ? "bg-[#14201B] text-[#F7F6F1]" : "bg-[#ECEAE1] text-[#5B6560]"}`}>
          Existing account
        </button>
        <button onClick={() => setMode("prospect")} className={`min-h-11 rounded-md px-2.5 py-2 text-[13px] font-medium ${mode === "prospect" ? "bg-[#14201B] text-[#F7F6F1]" : "bg-[#ECEAE1] text-[#5B6560]"}`}>
          New prospect
        </button>
      </div>

      {mode === "account" ? (
        <div className="relative">
          <input value={picked ? picked.name : query} onChange={(e) => search(e.target.value)} placeholder="Search your accounts by name" className={inputCls} />
          {hits.length > 0 && !picked && (
            <div className="absolute z-10 mt-1 w-full rounded-md border border-[#E2DFD5] bg-white shadow-sm">
              {hits.map((h) => (
                <button key={h.id} onClick={() => { setPicked(h); setHits([]); }} className="block min-h-[44px] w-full px-3 text-left text-[14px] hover:bg-[#F7F6F1]">
                  {h.name}
                  {h.city ? <span className="text-[#8A928C]"> , {h.city}</span> : null}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">
          <input value={prospectName} onChange={(e) => setProspectName(e.target.value)} placeholder="Business or contact name" autoComplete="name" className={inputCls} />
          <input value={prospectPhone} onChange={(e) => setProspectPhone(e.target.value)} placeholder="Phone" type="tel" inputMode="tel" autoComplete="tel" className={`${inputCls} sm:w-40`} />
        </div>
      )}

      <div className="mt-2.5 flex justify-end gap-2">
        <button onClick={reset} className={ghostBtn}>
          Cancel
        </button>
        <button onClick={submit} disabled={pending || (mode === "account" ? !picked : !prospectName.trim())} className={primaryBtn}>
          {pending ? "Adding" : "Add"}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One row
// ---------------------------------------------------------------------------

function ScheduleRow({
  item, active, onSelect, onDone, onReschedule, todayIso, statusError, showSuccess, onUndo,
}: {
  item: ScheduleItem;
  active: boolean;
  onSelect: () => void;
  onDone: () => void;
  onReschedule: (date: string) => void;
  todayIso: string;
  statusError?: string;
  showSuccess?: boolean;
  onUndo?: () => void;
}) {
  const done = item.status === "done";
  const skipped = item.status === "skipped";
  const [moving, setMoving] = useState(false);

  if (showSuccess) {
    return (
      <li className={`rounded-md border p-2.5 ${active ? "border-[#14201B] bg-[#FAF9F5]" : "border-[#E2DFD5]"}`}>
        <SuccessNote title="Done" onUndo={onUndo} />
      </li>
    );
  }

  return (
    <li className={`flex flex-col gap-1.5 rounded-md border p-2.5 ${active ? "border-[#14201B] bg-[#FAF9F5]" : "border-[#E2DFD5]"} ${done ? "opacity-60" : ""} ${skipped ? "opacity-40" : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <button onClick={onSelect} className="min-w-[150px] flex-1 text-left">
          <div className="flex items-baseline gap-1.5">
            {item.priorityScore !== null && (
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums ${item.priorityBand === "now" ? "bg-[#F3E3C6] text-[#8A6D2F]" : "bg-[#ECEAE1] text-[#5B6560]"}`}>
                {item.priorityScore}
              </span>
            )}
            <div className="line-clamp-2 min-w-0 text-[14.5px] leading-snug font-medium break-words text-[#14201B]">{item.displayName}</div>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] tracking-[0.06em] text-[#8A928C] uppercase">
            <span>{item.kind}</span>
            {item.status !== "pending" && <span>, {item.status}</span>}
          </div>
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {item.displayPhone && (
            <a href={`tel:${item.displayPhone.replace(/[^0-9+]/g, "")}`} className={`${iconBtn} border-[#8A2E2E] bg-[#8A2E2E] text-white`} title={`Call ${item.displayPhone}`}>
              <Ico name="phone" size={15} />
            </a>
          )}
          {!done && !skipped && (
            <button onClick={() => setMoving((v) => !v)} title="Move to another day" className={`${iconBtn} ${moving ? "border-[#14201B]" : "border-[#E2DFD5]"}`}>
              <Ico name="clock" size={15} />
            </button>
          )}
          {!done && !skipped && (
            <button onClick={onDone} title="Mark done" className={`${iconBtn} border-[#E2DFD5]`}>
              <Ico name="check" size={15} />
            </button>
          )}
        </div>
      </div>

      {(item.callReason || item.buying || item.businessHours) && (
        <button onClick={onSelect} className="flex min-w-0 flex-col gap-0.5 text-left">
          {(item.callReason || item.businessHours) && (
            <span className="flex min-w-0 items-start gap-1.5">
              {item.businessHours && <OpenBadge businessHours={item.businessHours} closedOnly />}
              {item.callReason && (
                <span className="line-clamp-2 min-w-0 text-[13.5px] leading-snug font-medium text-[#14201B]" title={item.callReason}>
                  {item.callReason}
                </span>
              )}
            </span>
          )}
          {item.buying && (
            <span className="min-w-0 truncate text-[12.5px] leading-snug text-[#5B6560]" title={item.buying}>
              {item.buying}
            </span>
          )}
        </button>
      )}

      {statusError && (
        <div className="flex items-center gap-1.5 text-[12px] text-[#8A6D2F]">
          <Ico name="alert" size={12} />
          <span>{statusError}</span>
        </div>
      )}

      {moving && (
        <div className="flex w-full flex-col gap-1.5 border-t border-[#EFEDE5] pt-2">
          <div className="grid grid-cols-4 gap-1">
            {nextDays(todayIso, 4).map((iso, i) => (
              <button key={iso} type="button" onClick={() => { setMoving(false); onReschedule(iso); }} className="min-h-11 rounded-md border border-[#E2DFD5] bg-white px-1.5 text-[12px] font-medium text-[#3D4A44] hover:bg-[#FAF9F5]">
                {i === 0 ? "Tomorrow" : quickDayLabel(iso)}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-3 gap-1">
            {pushBackWeeks(todayIso, 3).map((w) => (
              <button key={w.iso} type="button" onClick={() => { setMoving(false); onReschedule(w.iso); }} className="min-h-11 rounded-md border border-[#E2DFD5] bg-white px-1.5 text-[12px] font-medium text-[#3D4A44] hover:bg-[#FAF9F5]">
                {w.label}
              </button>
            ))}
          </div>
          <input
            type="date"
            defaultValue={item.scheduled_date}
            onChange={(e) => {
              const v = e.target.value;
              if (!v || v === item.scheduled_date) return;
              setMoving(false);
              onReschedule(v);
            }}
            className={inputCls}
          />
        </div>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Account panel: contacts, hours, the Angle, purchases
// ---------------------------------------------------------------------------

const SDR_POTENTIAL_LETTERS = ["A", "B", "C", "D", "E"] as const;

function PotentialGradeInline({ accountId, value: initial }: { accountId: string; value: string | null }) {
  const [value, setValue] = useState<string | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <span className="text-[11.5px] tracking-[0.06em] text-[#8A928C] uppercase">Potential</span>
        <div className="flex flex-wrap gap-1">
          {SDR_POTENTIAL_LETTERS.map((t) => {
            const active = value === t;
            return (
              <button
                key={t}
                type="button"
                disabled={pending}
                onClick={() => {
                  const prev = value;
                  const next = active ? null : t;
                  setValue(next);
                  setError(null);
                  startTransition(async () => {
                    try {
                      const res = await apiFetch("/api/prospect/account-fact", {
                        method: "POST",
                        headers: { "content-type": "application/json", "Idempotency-Key": newId() },
                        body: JSON.stringify({ account_id: accountId, field: "potential_juan", value: next }),
                      });
                      const j = await res.json();
                      if (!j.ok) throw new Error();
                    } catch {
                      setValue(prev);
                      setError("Couldn't save. Try again.");
                    }
                  });
                }}
                className={`h-11 w-11 rounded text-[12px] font-semibold transition-colors ${active ? "bg-[#14201B] text-[#F7F6F1]" : "bg-[#ECEAE1] text-[#3D4A44] hover:bg-[#E2DFD5]"}`}
              >
                {t}
              </button>
            );
          })}
        </div>
      </div>
      {error && (
        <span className="inline-flex items-center gap-1.5 text-[12px] text-[#8A6D2F]">
          <Ico name="alert" size={12} />
          {error}
        </span>
      )}
    </div>
  );
}

function PhoneEditable({ accountId, phone }: { accountId: string; phone: string | null }) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(phone);
  const [value, setValue] = useState(phone ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (editing) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1.5">
          <input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="+13105551234" className={`${inputCls} w-[170px]`} />
          <button
            type="button"
            disabled={pending || !value.trim()}
            onClick={() => {
              const next = value.trim();
              startTransition(async () => {
                try {
                  const res = await apiFetch("/api/prospect/account-fact", {
                    method: "POST",
                    headers: { "content-type": "application/json", "Idempotency-Key": newId() },
                    body: JSON.stringify({ account_id: accountId, field: "phone", value: next }),
                  });
                  const j = await res.json();
                  if (!j.ok) throw new Error();
                  setSaved(next);
                  setEditing(false);
                  setError(null);
                } catch {
                  setError("Couldn't save. Try again.");
                }
              });
            }}
            className={primaryBtn}
          >
            {pending ? "Saving" : "Save"}
          </button>
          <button type="button" onClick={() => { setEditing(false); setError(null); }} className={ghostBtn}>
            Cancel
          </button>
        </div>
        {error && (
          <span className="inline-flex items-center gap-1.5 text-[12px] text-[#8A6D2F]">
            <Ico name="alert" size={12} />
            {error}
          </span>
        )}
      </div>
    );
  }
  return (
    <button type="button" onClick={() => { setValue(saved ?? ""); setEditing(true); }} title="Correct this number" className="flex min-h-11 items-center gap-1.5 text-[14.5px] font-medium text-[#3D4A44] hover:text-[#14201B]">
      {saved}
      <Ico name="edit" size={13} />
    </button>
  );
}

/** Add to route on the call card: a tap opens the planning horizon's days,
 *  a pick appends this client to that day. Once on a day it names the day;
 *  with the move switch a tap opens the same days to move it (one server
 *  write, /api/route/move, the same path the Route screen and the client
 *  panel use), with Route one tap away. */
function AddToRouteButton({ accountId }: { accountId: string }) {
  const { days, scheduledDay, busy, failed, add, move } = useAddToRoute(accountId);
  const [open, setOpen] = useState(false);
  const canMove = useFlag("prospect-card-sdr-move");
  if (scheduledDay && canMove) {
    const on = routeDayLabel(scheduledDay);
    return (
      <div className="relative">
        <button type="button" onClick={() => setOpen((o) => !o)} disabled={busy} aria-expanded={open} aria-label={`Move from ${on.weekday} ${on.short}`} className={`${ghostBtn} inline-flex items-center gap-1.5 whitespace-nowrap`}>
          <Ico name="check" size={13} />
          {busy ? "Moving" : `On route ${on.weekday} ${on.short}`}
        </button>
        {open && (
          <div className="absolute top-full left-0 z-20 mt-2 flex max-h-[60vh] min-w-[220px] flex-col gap-1 overflow-auto rounded-lg border border-[#E2DFD5] bg-white p-2 shadow-[0_8px_24px_rgba(20,32,27,0.12)]">
            {days.map((d) => {
              const { weekday, short } = routeDayLabel(d);
              const current = d === scheduledDay;
              return (
                <button
                  key={d}
                  type="button"
                  disabled={current}
                  aria-current={current ? "date" : undefined}
                  onClick={() => {
                    setOpen(false);
                    void move(d);
                  }}
                  className={`flex min-h-11 items-center justify-between gap-3 rounded-md px-2 text-left text-[13px] ${current ? "bg-[#EEECE3] font-semibold text-[#14201B]" : "text-[#14201B] hover:bg-[#F2F0E8]"}`}
                >
                  {weekday}
                  <span className="text-[11.5px] tabular-nums text-[#8A928C]">{short}</span>
                </button>
              );
            })}
            <Link href="/route" className="flex min-h-11 items-center rounded-md border-t border-[#ECEAE1] px-2 text-[13px] font-medium text-[#3D6B4A] hover:bg-[#F2F0E8]">
              Open Route
            </Link>
          </div>
        )}
        {failed && <p className="absolute top-full left-0 mt-1 text-[12px] whitespace-nowrap text-[#8A2E2E]">Not moved. Try again.</p>}
      </div>
    );
  }
  if (scheduledDay) {
    const { weekday, short } = routeDayLabel(scheduledDay);
    return (
      <Link href="/route" className={`${ghostBtn} inline-flex items-center gap-1.5 whitespace-nowrap`}>
        <Ico name="check" size={13} />
        On route {weekday} {short}
      </Link>
    );
  }
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)} disabled={busy} aria-expanded={open} className={`${ghostBtn} inline-flex items-center gap-1.5 whitespace-nowrap`}>
        <Ico name="route" size={13} />
        {busy ? "Adding" : "Add to route"}
      </button>
      {open && (
        <div className="absolute top-full right-0 z-20 mt-2 flex max-h-[60vh] min-w-[200px] flex-col gap-1 overflow-auto rounded-lg border border-[#E2DFD5] bg-white p-2 shadow-[0_8px_24px_rgba(20,32,27,0.12)]">
          {days.map((d) => {
            const { weekday, short } = routeDayLabel(d);
            return (
              <button
                key={d}
                type="button"
                onClick={() => {
                  setOpen(false);
                  void add(d);
                }}
                className="flex min-h-11 items-center justify-between gap-3 rounded-md px-2 text-left text-[13px] text-[#14201B] hover:bg-[#F2F0E8]"
              >
                {weekday}
                <span className="text-[11.5px] tabular-nums text-[#8A928C]">{short}</span>
              </button>
            );
          })}
        </div>
      )}
      {failed && <p className="absolute top-full right-0 mt-1 text-[12px] whitespace-nowrap text-[#8A2E2E]">Not saved. Try again.</p>}
    </div>
  );
}

/** Add to SDR on the call card, the same urgency-then-day picker the route
 *  stops use, writing the same SDR queue. An account already queued shows
 *  its chip, and a tap moves that call instead of queuing a second. */
function ProspectSdrButton({ accountId, title }: { accountId: string; title: string }) {
  const [queued, setQueued] = useState<{ for: string; q: QueuedSdr | null } | null>(null);
  useEffect(() => {
    let live = true;
    apiFetch(`/api/prospect/schedule?accounts=${encodeURIComponent(accountId)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { items?: { id: string; account_id: string | null; scheduled_date: string; priority: QueuedSdr["priority"] | null }[] }) => {
        if (!live) return;
        const r = (j.items ?? []).find((x) => x.account_id === accountId);
        setQueued({ for: accountId, q: r ? { id: r.id, priority: r.priority, day: r.scheduled_date } : null });
      })
      .catch(() => live && setQueued({ for: accountId, q: null }));
    return () => {
      live = false;
    };
  }, [accountId]);
  if (queued?.for !== accountId) return null;
  return <SdrStopButton key={accountId} accountId={accountId} title={title} initial={queued.q} label="SDR" icon="plus" className={`${ghostBtn} inline-flex items-center gap-1 whitespace-nowrap !px-3`} />;
}

function AccountPanel({ item, areas, onDone, showSuccess, onUndo }: { item: ScheduleItem; areas: AreaGroup[]; onDone: () => void; showSuccess?: boolean; onUndo?: () => void }) {
  const mounted = useMounted();
  const [panel, setPanel] = useState<AccountPanelData | null>(null);
  const [loading, startTransition] = useTransition();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enriching, setEnriching] = useState(false);
  const [enrichResult, setEnrichResult] = useState<{ ok: boolean; error?: string; wroteHours?: boolean; wroteSummary?: boolean } | null>(null);
  /* The account on screen right now. Every reply that lands after the rep
     moved to another client checks this first, so a slow answer about the
     last client can never repaint the panel of the next one. */
  const showing = useRef(item.account_id);
  useLayoutEffect(() => {
    showing.current = item.account_id;
  }, [item.account_id]);

  /* A new account clears the last one's panel in the same render, before
     its own load starts. */
  const [panelFor, setPanelFor] = useState(item.account_id);
  if (panelFor !== item.account_id) {
    setPanelFor(item.account_id);
    setPanel(null);
    setEnrichResult(null);
    setLoadError(null);
  }

  /* A finished look-up says so briefly, then gets out of the way. A failure
     stays until the next try. */
  useEffect(() => {
    if (!enrichResult?.ok) return;
    const id = setTimeout(() => setEnrichResult(null), 1100);
    return () => clearTimeout(id);
  }, [enrichResult]);

  /** The account's people as HubSpot has them now, merges followed. Asked for
   *  after the panel paints, so a slow portal never holds up the account. */
  async function liveContacts(accountId: string) {
    try {
      const res = await apiFetch(`/api/prospect/account/${accountId}/contacts`);
      const j = await res.json();
      if (!j.ok || showing.current !== accountId) return;
      setPanel((p) => (p && p.id === accountId ? { ...p, contacts: j.contacts } : p));
    } catch {
      // best effort: the panel already shows what the OS had
    }
  }

  useEffect(() => {
    if (!item.account_id) return;
    const accountId = item.account_id;
    let cancelled = false;
    startTransition(async () => {
      try {
        const res = await apiFetch(`/api/prospect/account/${accountId}`);
        const j = await res.json();
        if (cancelled) return;
        if (j.ok) setPanel(j.account);
        else setLoadError("Couldn't load this account.");
        if (j.ok) void liveContacts(accountId);
      } catch {
        if (!cancelled) setLoadError("Couldn't load this account.");
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.account_id]);

  /** Find Contacts writes straight to the OS; this is how its panel gets
   *  back into the call card without a full page reload. Best effort: the
   *  Find Contacts panel already shows what it did even if this refetch
   *  itself fails. */
  async function refreshPanel() {
    const accountId = item.account_id;
    if (!accountId) return;
    try {
      const res = await apiFetch(`/api/prospect/account/${accountId}`);
      const j = await res.json();
      if (j.ok && showing.current === accountId) setPanel(j.account);
    } catch {
      // best effort
    }
  }

  async function handleEnrich() {
    const accountId = item.account_id;
    if (!accountId || enriching) return;
    setEnriching(true);
    setEnrichResult(null);
    try {
      const res = await apiFetch("/api/prospect/enrich", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": newId() },
        body: JSON.stringify({ account_id: item.account_id }),
      });
      const j = await res.json().catch(() => null);
      // A failed look-up changes nothing and says nothing; the button is back.
      if (!j?.ok || !j.result?.ok || showing.current !== accountId) return;
      const result = j.result;
      setEnrichResult(result);
      if (result.ok && (result.wroteHours || result.wroteSummary)) {
        setPanel((p) =>
          p
            ? {
                ...p,
                businessHours: result.wroteHours ? result.businessHours : p.businessHours,
                currentState: result.wroteSummary ? result.currentState : p.currentState,
                futureState: result.wroteSummary ? result.futureState : p.futureState,
                impact: result.wroteSummary ? result.impact : p.impact,
              }
            : p,
        );
      }
    } catch {
      // No signal: quiet, the button is ready for another try.
    } finally {
      setEnriching(false);
    }
  }

  const phone = panel?.phone ?? item.displayPhone;
  const sdrOnCard = useFlag("prospect-card-sdr-move");
  const address = panel ? fullAddress({ street: panel.street, city: panel.city, state: panel.state, postal: panel.postal }) : null;
  const area = panel?.area ? (areas.find((a) => a.id === panel.area) ?? null) : null;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-[14rem] flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              <div className="text-[20px] leading-tight font-semibold tracking-[-0.01em] break-words text-[#14201B]">{item.displayName}</div>
              {panel?.businessHours && <OpenBadge businessHours={panel.businessHours} />}
              {area && (
                <span className="inline-flex items-center gap-1.5 text-[13px] text-[#5B6560]">
                  
                  {area.label}
                </span>
              )}
            </div>
            {panel && panel.channel !== "unknown" && <div className="mt-0.5 text-[13.5px] text-[#5B6560]">{panel.channel.replace(/_/g, " ")}</div>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {phone && (
              <a href={`tel:${phone.replace(/[^0-9+]/g, "")}`} className={callBtn}>
                <Ico name="phone" size={14} />
                Call {phone}
              </a>
            )}
            {item.account_id && sdrOnCard && <ProspectSdrButton accountId={item.account_id} title={item.displayName} />}
            {item.account_id && <AddToRouteButton accountId={item.account_id} />}
            {item.account_id && (
              <button type="button" onClick={handleEnrich} disabled={enriching} className={`${ghostBtn} whitespace-nowrap`}>
                <RefreshIcon size={13} />
                {enriching ? "Enriching" : "Enrich further"}
              </button>
            )}
          </div>
        </div>

        {panel && panel.contacts.length > 0 && (
          <FoldSection id="contacts" label="Contacts">
          <div className="flex flex-col divide-y divide-[#ECEAE1]">
            {panel.contacts.map((c) => (
              <div key={c.id} className="flex flex-col gap-0.5 py-2.5 text-[13.5px] first:pt-0 last:pb-0">
                <span className="flex items-center gap-2 font-medium text-[#3D4A44]">
                  <span className="min-w-0">{c.name}</span>
                  {c.isDecisionMaker && <span className="shrink-0 rounded bg-[#ECEAE1] px-1.5 py-0.5 text-[10.5px] font-medium tracking-wide text-[#3D4A44] uppercase">Decision maker</span>}
                </span>
                {c.title && <span className="text-[13px] text-[#5B6560]">{c.title}</span>}
                {(c.phone || c.email) && (
                  <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                    {c.phone && (
                      <a href={`tel:${c.phone.replace(/[^0-9+]/g, "")}`} className="text-[13.5px] font-medium text-[#3D6B4A] hover:underline">
                        {c.phone}
                      </a>
                    )}
                    {c.email && (
                      <a href={`mailto:${c.email}`} className="break-all text-[13.5px] text-[#5B6560] hover:underline">
                        {c.email}
                      </a>
                    )}
                  </span>
                )}
              </div>
            ))}
          </div>
          </FoldSection>
        )}

        {item.account_id && (
          <FoldSection id="find-contacts" label="Find contacts">
            <FindContacts key={item.account_id} accountId={item.account_id} onUpdated={refreshPanel} />
          </FoldSection>
        )}

        {panel && item.account_id && (
          <FoldSection id="grade" label="Grade and warmth">
          <div className="flex flex-wrap items-center gap-4">
            <PotentialGradeInline key={`grade-${panel.id}`} accountId={panel.id} value={panel.potentialJuan} />
            <WarmthPicker key={`warmth-${panel.id}`} accountId={panel.id} value={panel.readiness} />
            <PhoneEditable key={`phone-${panel.id}`} accountId={panel.id} phone={panel.phone} />
          </div>
          </FoldSection>
        )}

        {loading && <div className="mt-3 text-[13.5px] text-[#8A928C]">Loading account</div>}

        {loadError && !loading && (
          <div className="mt-3 text-[13.5px] text-[#5B6560]">Couldn&rsquo;t load this account. You can still call and mark it done.</div>
        )}

        {panel && (
          <>
            {/* The Angle: current state, future state, impact. Real for an
                account already in the book; a brand-new business renders
                absent instead of a guess (no fabricated opening line). */}
            {(panel.currentState || panel.futureState || panel.impact) && (
              <FoldSection id="angle" label="Angle">
              <div className="rounded-md border border-[#E2DFD5] bg-[#FAF9F5] p-3 text-[14px] leading-relaxed text-[#3D4A44]">
                <div className="flex flex-col gap-1">
                  {panel.currentState && <div>{panel.currentState}</div>}
                  {panel.futureState && <div>{panel.futureState}</div>}
                  {panel.impact && <div>{panel.impact}</div>}
                </div>
              </div>
              </FoldSection>
            )}

            <FoldSection id="summary" label="Summary">
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-md border border-[#E2DFD5] p-3 text-[14px]">
              <Fact label="Last purchase" value={exactDaysAgo(panel.lastOrderAt)} />
              <Fact label="Due purchase" value={dueInDays(panel.expectedReorderAt)} />
              <Fact label="Lifetime value" value={panel.lifetimeRevenue != null ? money(panel.lifetimeRevenue) : null} />
              <Fact label="Status" value={panel.leadStatus} />
            </div>
            </FoldSection>

            {enrichResult?.ok && !enriching && (
              <div className="mt-2.5">
                <SuccessNote title={enrichResult.wroteHours || enrichResult.wroteSummary ? "Updated" : "Nothing new"} />
              </div>
            )}

            {panel.purchases && (
              <FoldSection id="purchases" label="Main purchases">
                <div className="mb-1.5 text-[12px] text-[#8A928C]">{orderWindowLabel(panel.purchases)}</div>
                <ul className="flex flex-col divide-y divide-[#EDEBE3]">
                  {[...panel.purchases.topItems, ...panel.purchases.smallItems].map((it) => (
                    <li key={it.name} className="flex items-baseline justify-between gap-3 py-1.5 text-[14px]">
                      <span className="flex min-w-0 items-baseline gap-1.5">
                        <span className="min-w-0 truncate">{it.name}</span>
                        {withinTrailing12mo(it.last) && (
                          <span className="shrink-0 rounded-full bg-[#B3452C] px-1.5 py-0.5 text-[9.5px] font-semibold tracking-wide text-white uppercase">Recent</span>
                        )}
                      </span>
                      <span className="shrink-0 tabular-nums text-[#5B6560]">
                        x{it.qty} <span className="text-[#8A928C]">, {money(it.revenueCents / 100)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </FoldSection>
            )}

            {panel.businessHours && (
              <FoldSection id="hours" label="Hours">
              <div className="flex flex-col gap-1">
                {weekOrderedHours(panel.businessHours).map(([day, ranges]) => {
                  const isToday = mounted && day === laTodayKey();
                  return (
                    <div key={day} className={`flex items-baseline justify-between gap-3 text-[14px] ${isToday ? "font-medium" : ""}`}>
                      <span className={`capitalize ${isToday ? "text-[#14201B]" : "text-[#8A928C]"}`}>
                        {day}
                        {isToday ? " (today)" : ""}
                      </span>
                      <span className={`tabular-nums ${isToday ? "text-[#14201B]" : "text-[#3D4A44]"}`}>{ranges.length ? fmtRanges(ranges) : "closed"}</span>
                    </div>
                  );
                })}
              </div>
              </FoldSection>
            )}

            <FoldSection id="links" label="Address and links">
            {address && <div className="text-[14px] text-[#3D4A44]">{address}</div>}
            <div className="flex flex-wrap items-center gap-x-4">
              {panel.website && (
                <a href={panel.website.startsWith("http") ? panel.website : `https://${panel.website}`} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center gap-1.5 text-[13.5px] font-medium text-[#3D6B4A] hover:underline">
                  <Ico name="globe" size={13} />
                  Open website
                </a>
              )}
              <a
                href={googleMapsUrl({ name: panel.name, address: fullAddress({ street: panel.street, city: panel.city, state: panel.state, postal: panel.postal }), lat: panel.lat, lng: panel.lng })}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center gap-1.5 text-[13.5px] font-medium text-[#3D6B4A] hover:underline"
              >
                <Ico name="pin" size={13} />
                Open in Google Maps
              </a>
              <Link prefetch={false} href={`/account/${panel.id}`} className="inline-flex min-h-[44px] items-center gap-1.5 text-[13.5px] font-medium text-[#5B6560] hover:text-[#14201B]">
                <Ico name="book" size={13} />
                Client view
              </Link>
              {panel.hubspotCompanyId && (
                <a href={HUBSPOT_COMPANY_URL(panel.hubspotCompanyId)} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center gap-1.5 text-[13.5px] font-medium text-[#5B6560] hover:text-[#14201B]">
                  <Ico name="hubspot" size={13} />
                  Open in HubSpot
                </a>
              )}
            </div>
            </FoldSection>

            {panel.activities.length > 0 && (
              <FoldSection id="activities" label="Meetings and calls">
              <div className="flex flex-col gap-2">
                {panel.activities.map((act, i) => (
                  <div key={`${act.at}-${i}`} className="rounded-md bg-[#FAF9F5] p-2.5 text-[13.5px] text-[#5B6560]">
                    <span className="font-medium text-[#3D4A44] capitalize">{act.kind.replace(/_/g, " ")}</span> <span className="text-[#8A928C]">{daysAgo(act.at)}</span>
                    {act.detail && <div className="mt-0.5 whitespace-pre-wrap">{collapseEmailSignature(act.kind, act.detail)}</div>}
                  </div>
                ))}
              </div>
              </FoldSection>
            )}

          </>
        )}
      </Card>

      {item.notes?.trim() && (
        <Card className="py-2!">
          <FoldSection id="why-today" label="Why today" className="">
            <div className="text-[14.5px] leading-relaxed whitespace-pre-wrap text-[#14201B]">{item.notes.trim()}</div>
          </FoldSection>
        </Card>
      )}

      {item.account_id && (
        <div id="sdr-notes" className="scroll-mt-3">
        <Card>
          <div className="mb-2 text-[11.5px] tracking-[0.1em] text-[#8A928C] uppercase">{item.kind === "visit" ? "Log this visit" : "Log this call"}</div>
          {/* Keyed per account so the opening line is right for whoever is
              open. No autofocus: tapping a prospect to look must not raise
              the keyboard over the account. */}
          <TouchpointCapture
            key={item.account_id}
            accountIdHint={item.account_id}
            defaultKind={item.kind === "visit" ? "meeting" : "call"}
            kindPrefix={{
              call: "Called",
              meeting: item.kind === "visit" ? "Visited" : "Went to",
            }}
            initialText={`${item.kind === "visit" ? "Visited" : "Called"} ${item.displayName} and spoke with: `}
            autoFocus={false}
            onFiled={() => {
              if (item.status === "pending" && !item.id.startsWith("unscheduled:")) onDone();
            }}
          />
        </Card>
        </div>
      )}

      {showSuccess ? (
        <SuccessNote title="Done" onUndo={onUndo} />
      ) : (
        item.status === "pending" &&
        !item.id.startsWith("unscheduled:") && (
          <button onClick={onDone} className={primaryBtn}>
            <Ico name="check" size={14} />
            Mark done
          </button>
        )
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

/** One day of calls, folded by tapping its date. */
function DayFold({ iso, label, count, children }: { iso: string; label: string; count: number; children: React.ReactNode }) {
  const [folded, toggle] = useFolded(`day:${iso}`);
  return (
    <div className="rounded-lg border border-[#E2DFD5] bg-white px-3 pt-1 pb-3">
      <FoldHeader folded={folded} onToggle={toggle} count={count || undefined} className="text-[12.5px] font-semibold tracking-[0.06em] text-[#5B6560] uppercase">
        {label}
      </FoldHeader>
      <FoldBody folded={folded}>{children}</FoldBody>
    </div>
  );
}

/** A High/Med/Low list inside a day, folded by tapping its label. Rows
 *  without a tier have no label and stay open. */
function TierFold({ id, label, count, children }: { id: string; label: string | null; count: number; children: React.ReactNode }) {
  const [folded, toggle] = useFolded(id);
  if (!label) return <div className="mt-2 first:mt-0">{children}</div>;
  return (
    <div className="mt-1 first:mt-0">
      <FoldHeader folded={folded} onToggle={toggle} count={count} className="text-[12px] font-medium text-[#5B6560]">
        {label}
      </FoldHeader>
      <FoldBody folded={folded}>{children}</FoldBody>
    </div>
  );
}

/** Focus the note box and keep the call notes at the top of the screen while the account above
 *  them is still loading in, until the rep touches or scrolls the page or a
 *  few seconds pass. Without notes (a prospect with no account), the
 *  account itself. Returns the cleanup. */
function holdOnNotes(panel: HTMLElement | null): () => void {
  const target = () => document.getElementById("sdr-notes") ?? panel;
  const land = () => target()?.scrollIntoView({ behavior: "auto", block: "start" });
  let stopped = false;
  const ro = typeof ResizeObserver !== "undefined" && panel ? new ResizeObserver(() => !stopped && land()) : null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    ro?.disconnect();
    clearTimeout(timer);
    window.removeEventListener("touchstart", stop);
    window.removeEventListener("wheel", stop);
    window.removeEventListener("keydown", stop);
  };
  const timer = setTimeout(stop, 4000);
  window.addEventListener("touchstart", stop, { passive: true });
  window.addEventListener("wheel", stop, { passive: true });
  window.addEventListener("keydown", stop);
  if (panel) ro?.observe(panel);
  requestAnimationFrame(() => {
    land();
    // Ready to type: the caret waits in the note box.
    document.querySelector<HTMLTextAreaElement>("#sdr-notes textarea")?.focus({ preventScroll: true });
  });
  return stop;
}

/** The card to open for a focused account: its pending card from the
 *  schedule, else an unscheduled call card when the name is known. */
function focusTarget(
  initialItems: ScheduleItem[],
  todayIso: string,
  focusAccountId: string | null | undefined,
  focusAccountName: string | null | undefined,
  focusAccountPhone: string | null | undefined,
  focus: FocusRecord = {},
  focusCallId?: string | null,
): ScheduleItem | null {
  const byCall = focusCallId ? initialItems.find((it) => it.id === focusCallId) : undefined;
  if (byCall) return byCall;
  if (!focusAccountId) return null;
  const existing = initialItems.find((it) => it.account_id === focusAccountId && it.status === "pending");
  if (existing) return existing;
  if (!focusAccountName) return null;
  return {
    id: `unscheduled:${focusAccountId}`,
    account_id: focusAccountId,
    prospect_name: null,
    prospect_phone: null,
    kind: "call",
    scheduled_date: todayIso,
    status: "pending",
    priority: null,
    rescheduled_at: null,
    displayName: focusAccountName,
    displayPhone: focusAccountPhone ?? null,
    area: focus.area ?? null,
    businessHours: focus.hours ?? null,
    priorityScore: focus.priority?.score ?? null,
    priorityReason: focus.priority?.reason ?? null,
    priorityBand: focus.priority?.band ?? null,
  };
}

/** What the account record itself says about a focused, unscheduled card. */
type FocusRecord = {
  area?: string | null;
  hours?: BusinessHours | null;
  priority?: { score: number | null; reason: string | null; band: ScheduleItem["priorityBand"] } | null;
};


export function ProspectClient({
  initialItems, todayIso, days, areas, focusAccountId, focusAccountName, focusAccountPhone, focusAccountArea, focusAccountHours, focusAccountPriority, focusCallId, scrollTo,
}: {
  initialItems: ScheduleItem[];
  todayIso: string;
  days: number;
  areas: AreaGroup[];
  focusAccountId?: string | null;
  focusAccountName?: string | null;
  focusAccountPhone?: string | null;
  focusAccountArea?: string | null;
  focusAccountHours?: BusinessHours | null;
  focusAccountPriority?: FocusRecord["priority"];
  /** The queue row to open (the widget's call id), ahead of the account. */
  focusCallId?: string | null;
  /** "notes": land on the call notes rather than the top of the account. */
  scrollTo?: "notes" | null;
}) {
  const focusRecord: FocusRecord = { area: focusAccountArea, hours: focusAccountHours, priority: focusAccountPriority };
  const [items, setItems] = useState(initialItems);
  const [active, setActive] = useState<ScheduleItem | null>(() =>
    focusTarget(initialItems, todayIso, focusAccountId, focusAccountName, focusAccountPhone, focusRecord, focusCallId),
  );
  const panelRef = useRef<HTMLDivElement>(null);
  /* Opened at the notes (the widget's name tap): the first card lands there
     instead of at the top of the account. */
  const notesFor = useRef(scrollTo === "notes" ? (active?.id ?? null) : null);

  useEffect(() => {
    if (!active) return;
    if (notesFor.current === active.id) return holdOnNotes(panelRef.current);
    notesFor.current = null;
    panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);


  /* The account the page was opened on (?account=) becomes the active card,
     set during render when the focus changes so the panel opens with it. */
  const [focusedFor, setFocusedFor] = useState(focusAccountId);
  if (focusedFor !== focusAccountId) {
    setFocusedFor(focusAccountId);
    const target = focusTarget(initialItems, todayIso, focusAccountId, focusAccountName, focusAccountPhone, focusRecord, focusCallId);
    if (target) setActive(target);
  }

  const dayIsos = useMemo(() => {
    const out: string[] = [];
    for (let i = 0; i < days; i++) out.push(addDaysIso(todayIso, i));
    return out;
  }, [todayIso, days]);

  function addItem(item: ScheduleItem) {
    setItems((prev) => [...prev, item]);
  }

  const [statusErrors, setStatusErrors] = useState<Record<string, string>>({});
  const [doneNotice, setDoneNotice] = useState<Record<string, "held" | "sent">>({});
  const { arm, undo } = useUndoWindow();

  function clearStatusError(id: string) {
    setStatusErrors((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  /** The note shows at once with Undo; the write goes out after the window. */
  function markDone(id: string) {
    if (id.startsWith("unscheduled:") || doneNotice[id]) return;
    if (!items.some((it) => it.id === id)) return;
    clearStatusError(id);
    setDoneNotice((prev) => ({ ...prev, [id]: "held" }));
    arm(id, () => void commitDone(id));
  }

  function undoDone(id: string) {
    if (!undo(id)) return;
    setDoneNotice((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  async function commitDone(id: string) {
    setDoneNotice((prev) => (prev[id] ? { ...prev, [id]: "sent" } : prev));
    try {
      const res = await apiFetch("/api/prospect/status", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": newId() },
        body: JSON.stringify({ id, status: "done" }),
      });
      const j = await res.json();
      if (!j.ok) throw new Error();
      // Success beat stays a moment, then the row leaves the list.
      setTimeout(() => {
        setItems((prev) => prev.filter((it) => it.id !== id));
        setDoneNotice((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        setActive((cur) => (cur?.id === id ? null : cur));
      }, 900);
    } catch {
      setDoneNotice((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setStatusErrors((prev) => ({ ...prev, [id]: "Couldn't save that. Try again." }));
    }
  }

  function reschedule(id: string, date: string) {
    const prevItem = items.find((it) => it.id === id);
    if (!prevItem) return;
    const prevDate = prevItem.scheduled_date;
    const prevRescheduledAt = prevItem.rescheduled_at;
    const nowIso = new Date().toISOString();
    clearStatusError(id);
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, scheduled_date: date, rescheduled_at: nowIso } : it)));
    setActive((cur) => (cur?.id === id ? { ...cur, scheduled_date: date, rescheduled_at: nowIso } : cur));
    (async () => {
      try {
        const res = await apiFetch("/api/prospect/reschedule", {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": newId() },
          body: JSON.stringify({ id, scheduled_date: date }),
        });
        const j = await res.json();
        if (!j.ok) throw new Error();
      } catch {
        setItems((prev) => prev.map((it) => (it.id === id ? { ...it, scheduled_date: prevDate, rescheduled_at: prevRescheduledAt } : it)));
        setActive((cur) => (cur?.id === id ? { ...cur, scheduled_date: prevDate, rescheduled_at: prevRescheduledAt } : cur));
        setStatusErrors((prev) => ({ ...prev, [id]: "Couldn't move that. Try again." }));
      }
    })();
  }

  function viewHit(hit: SearchHit) {
    const existing = items.find((it) => it.account_id === hit.accountId && it.status === "pending");
    if (existing) {
      setActive(existing);
      return;
    }
    setActive({
      id: `unscheduled:${hit.accountId}`,
      account_id: hit.accountId,
      prospect_name: null,
      prospect_phone: null,
      kind: "call",
      scheduled_date: todayIso,
      status: "pending",
      priority: null,
      rescheduled_at: null,
      displayName: hit.accountName,
      displayPhone: hit.phone,
      area: hit.area,
      businessHours: null,
      priorityScore: null,
      priorityReason: null,
      priorityBand: null,
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <GlobalSearch todayIso={todayIso} onView={viewHit} onAdded={addItem} />

      <div className="@container">
      <div className="flex flex-col gap-6 @min-[720px]:grid @min-[720px]:grid-cols-[minmax(0,320px)_minmax(0,1fr)] @min-[720px]:items-start @min-[720px]:[grid-template-areas:'days_panel'] @min-[1000px]:grid-cols-[360px_minmax(0,1fr)]">
        <div className="order-2 flex w-full min-w-0 flex-col gap-4 @min-[720px]:[grid-area:days]">
          {dayIsos.map((iso) => {
            const dayItems = items
              .filter((it) => it.scheduled_date === iso && it.status === "pending")
              .sort((a, b) => {
                const rank: Record<SdrPriority, number> = { high: 3, mid: 2, low: 1 };
                const pd = (b.priority ? rank[b.priority] : 0) - (a.priority ? rank[a.priority] : 0);
                if (pd !== 0) return pd;
                return (b.priorityScore ?? -1) - (a.priorityScore ?? -1);
              });
            return (
              <DayFold key={iso} iso={iso} label={dayLabel(iso, todayIso)} count={dayItems.length}>
                {TIERS.map((tier) => {
                  const tierItems = dayItems.filter((it) => (it.priority ?? null) === tier.key);
                  if (tierItems.length === 0) return null;
                  return (
                <TierFold key={tier.label ?? "none"} id={`day:${iso}:${tier.key ?? "none"}`} label={tier.label} count={tierItems.length}>
                <ul className="flex flex-col gap-1.5">
                  {tierItems.map((it) => (
                    <ScheduleRow
                      key={it.id}
                      item={it}
                      active={active?.id === it.id}
                      onSelect={() => setActive(it)}
                      onDone={() => markDone(it.id)}
                      onReschedule={(date) => reschedule(it.id, date)}
                      todayIso={todayIso}
                      statusError={statusErrors[it.id]}
                      showSuccess={!!doneNotice[it.id]}
                      onUndo={doneNotice[it.id] === "held" ? () => undoDone(it.id) : undefined}
                    />
                  ))}
                </ul>
                </TierFold>
                  );
                })}
                <div className="mt-2">
                  <AddToDayForm date={iso} onAdded={addItem} />
                </div>
              </DayFold>
            );
          })}
        </div>

        <div ref={panelRef} className="order-3 min-w-0 scroll-mt-3 @min-[720px]:[grid-area:panel]">
          {active ? (
            <AccountPanel item={active} areas={areas} onDone={() => markDone(active.id)} showSuccess={!!doneNotice[active.id]} onUndo={doneNotice[active.id] === "held" ? () => undoDone(active.id) : undefined} />
          ) : (
            <div className="h-40 rounded-lg border border-dashed border-[#D8D4C8]" />
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
