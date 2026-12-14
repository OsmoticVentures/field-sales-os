"use client";

import { fmtRanges, weekOrderedHours } from "../../../../lib/features/prospect/hours";
import { collapseEmailSignature } from "@/lib/shared/email-signature";
import Link from "next/link";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useOnPhone } from "@/lib/features/outbound/use-on-phone";
import { apiFetch } from "../../../../lib/core/api";
import { plainError } from "../../../../lib/core/plain-error";
import { patchAccount, refreshAccount } from "../../../../lib/core/phone-sync";
import { Card, Ico, SuccessNote, eyebrowCls } from "../../../../lib/core/ui";
import type { HqBrief } from "../../../../lib/features/clients/account-payload";
import type { ClientAccount, ClientActivity, ClientContact } from "../../../../lib/features/clients/dal";
import {
  OpenBadge as ClockOpenBadge,
  PhoneDisplay,
  TierChip,
  absoluteUrl,
  outlookCompose,
  prettyPhone,
  prettyUrl,
  realLifecycle,
  withinTrailing12mo,
} from "../../../../lib/features/clients/ui";
import { isLiterature, orderWindowLabel, summarizePurchases, type PurchaseLine, type PurchaseOrder } from "../../../../lib/features/prospect/purchases";
import { HUBSPOT_COMPANY_URL, daysAgo, money } from "../../../../lib/features/prospect/format";
import { angleField } from "../../../../lib/features/prospect/angle";
import { dayLabel, workingDayIso } from "../../../../lib/features/route/field-week";
import type { RouteDraftEntry } from "../../../../lib/features/route/types";
import { WarmthPicker } from "../../../../lib/features/clients/WarmthPicker";
import { CountSlots, countsOf, type CountField } from "../../../../lib/features/clients/CountSlots";
import { sees, useMe } from "../../../../lib/core/me";
import { CallsCard } from "../../../../lib/features/calls/ui";

const noopSubscribe = () => () => {};

/** The open/closed badge reads the clock, so it renders only once on the phone;
 *  the server HTML and hydration pass show nothing and never mismatch. */
function OpenBadge(props: Parameters<typeof ClockOpenBadge>[0]) {
  const mounted = useSyncExternalStore(noopSubscribe, () => true, () => false);
  return mounted ? <ClockOpenBadge {...props} /> : null;
}

const POTENTIAL_LETTERS = ["A", "B", "C", "D", "E"] as const;

const press = "transition-transform active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100";
const actionBtn = `inline-flex min-h-11 items-center gap-1.5 glass rounded-xl px-3.5 py-2 text-[14px] font-medium text-[#3D4A44] hover:bg-[#FAF9F5] hover:text-[#14201B] ${press}`;
const absentBtn = "inline-flex min-h-11 items-center gap-1.5 rounded-md border border-dashed border-[#E2DFD5] px-3.5 py-2 text-[14px] text-[#A9AFA9]";

async function postJson(path: string, body: unknown): Promise<void> {
  const res = await apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify(body),
  });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!res.ok || j.ok === false) throw new Error(j.error ?? "Could not save that.");
}

function PotentialGrade({ accountId, hq, juan, readiness }: { accountId: string; hq: string | null; juan: string | null; readiness: string | null }) {
  const [value, setValue] = useState<string | null>(juan);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const hqLetter = hq ? hq.split(" ")[0] || null : null;

  async function pick(t: string) {
    const prev = value;
    const next = value === t ? null : t;
    setValue(next);
    setPending(true);
    setFailed(false);
    try {
      await postJson("/api/prospect/account-fact", { account_id: accountId, field: "potential_juan", value: next });
      void refreshAccount(accountId);
    } catch {
      setValue(prev);
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <div className={`mb-2.5 ${eyebrowCls}`}>Potential</div>
      {hqLetter && (
        <div className="flex items-center justify-between gap-3 text-[13px]">
          <span className="text-[#5B6560]">HQ grade</span>
          <TierChip tier={hqLetter} scale="hq" />
        </div>
      )}
      <div className={`${hqLetter ? "mt-3 " : ""}flex flex-wrap items-center justify-between gap-2`}>
        <span className="text-[13px] text-[#5B6560]">Your read</span>
        <div className="flex gap-1">
          {POTENTIAL_LETTERS.map((t) => {
            const active = value === t;
            return (
              <button
                key={t}
                type="button"
                disabled={pending}
                aria-pressed={active}
                onClick={() => pick(t)}
                className={`h-8 w-8 rounded text-[12px] font-semibold ${press} ${
                  active ? "bg-[#14201B] text-[#F7F6F1]" : "bg-[#ECEAE1] text-[#3D4A44] hover:bg-[#E2DFD5]"
                }`}
              >
                {t}
              </button>
            );
          })}
        </div>
      </div>
      {failed && <p className="mt-2 text-[12px] text-[#8A928C]">Not saved. Tap again.</p>}
      <div className="mt-3">
        <WarmthPicker key={`readiness-${accountId}`} accountId={accountId} value={readiness} compact onSaved={() => void refreshAccount(accountId)} />
      </div>
    </Card>
  );
}

/** The door counts, saved on the account as each slot is left. */
/** HQ's net sales for this year and the two before, from the HQ dashboard mirror. Absent when HQ has no match. */
function hqSales(a: ClientAccount): [string, string][] {
  if (!a.hq_as_of) return [];
  const y = Number(a.hq_as_of.slice(0, 4));
  return [
    [`Sales ${y}`, money(a.hq_sales_cy)],
    [`Sales ${y - 1}`, money(a.hq_sales_cy1)],
    [`Sales ${y - 2}`, money(a.hq_sales_cy2)],
  ];
}

function StoreCounts({ account }: { account: ClientAccount }) {
  const [values, setValues] = useState(() => countsOf(account));
  const [saved, setSaved] = useState(() => countsOf(account));
  const [note, setNote] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A copy kept on the phone before the counts were in it: read it fresh once.
  useEffect(() => {
    if (!("shelf_units" in account)) void refreshAccount(account.id);
  }, [account]);

  async function commit(field: CountField) {
    const v = values[field];
    // A blank slot is no reading: it never clears a count already on file.
    if (v === "" || v === saved[field]) {
      if (v === "") setValues((p) => ({ ...p, [field]: saved[field] }));
      return;
    }
    setError(null);
    try {
      await postJson("/api/visit/account-read", { account_id: account.id, counts: { [field]: Number(v) } });
      setSaved((p) => ({ ...p, [field]: v }));
      setNote(true);
      setTimeout(() => setNote(false), 1000);
      void patchAccount(account.id, (p) => ({ ...p, account: { ...p.account, [field]: Number(v) } }));
    } catch (e) {
      setError(plainError(e));
    }
  }

  return (
    <Card>
      <div className={`mb-2.5 ${eyebrowCls}`}>Store size</div>
      <CountSlots values={values} onChange={(f, v) => setValues((p) => ({ ...p, [f]: v }))} onCommit={commit} />
      {note && (
        <div className="mt-2.5">
          <SuccessNote title="Saved" />
        </div>
      )}
      {error && <p className="mt-2 text-[12px] text-[#8A2E2E]">{error}</p>}
    </Card>
  );
}

/** A dormant account's fit, as the fit pass tagged it, with the one tap that
 *  reverses it: a not-a-fit is off route until "Back on route", and a good
 *  fit can be taken off with "Not a fit". */
function FitCard({ accountId, verdict, reason }: { accountId: string; verdict: string; reason: string | null }) {
  const [value, setValue] = useState(verdict);
  const [shownReason, setShownReason] = useState(reason);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const notFit = value === "not_fit";

  async function flip() {
    const next = notFit ? "good_fit" : "not_fit";
    setPending(true);
    setFailed(false);
    try {
      await postJson("/api/account/fit", { account_id: accountId, verdict: next });
      setNote(next === "good_fit" ? "Back on route" : "Off route");
      setTimeout(() => {
        setValue(next);
        setShownReason(null);
        setNote(null);
        void refreshAccount(accountId);
      }, 1000);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <Card>
      <div className={`mb-2 ${eyebrowCls}`}>Fit</div>
      <div className="text-[15px] font-semibold text-[#14201B]">{notFit ? "Not a fit" : "Good fit"}</div>
      {shownReason && <p className="mt-1 text-[13px] leading-relaxed text-[#5B6560]">{shownReason}</p>}
      <div className="mt-3">
        {note ? (
          <SuccessNote title={note} />
        ) : (
          <button type="button" disabled={pending} onClick={flip} className={actionBtn}>
            <Ico name={notFit ? "route" : "close"} size={14} />
            {notFit ? "Back on route" : "Not a fit"}
          </button>
        )}
      </div>
      {failed && <p className="mt-2 text-[12px] text-[#8A2E2E]">Not saved. Tap again.</p>}
    </Card>
  );
}

/** Which day (on the horizon) this account is already scheduled on, if any:
 *  scans every day, not just one, same reasoning as the source app's
 *  stopDayById (route-context.tsx). */
function scheduledRouteDay(accountId: string, days: string[], draftByDay: Record<string, RouteDraftEntry[]>): string | null {
  for (const day of days) {
    if ((draftByDay[day] ?? []).some((e) => (typeof e === "string" ? e : e.id) === accountId)) return day;
  }
  return null;
}

/**
 * Add to route, asking which day first (2026-09-23, porting the source
 * app's account-profile fix from commit aa9730c: a plain "Add to route"
 * button here would drop the stop onto whichever day this server render
 * happened to call "active", not necessarily the day Juan means for this
 * account). A tap opens a day picker over the same planning horizon Route
 * Planner itself uses; nothing is written until a day is picked. Once
 * scheduled, on any day, it goes inert and names the day, same one-tap rule
 * as the button it replaces.
 */
function AddToRoute({ accountId, days, draftByDay }: { accountId: string; days: string[]; draftByDay: Record<string, RouteDraftEntry[]> }) {
  // The draft arrives after the first paint (AccountClient reads it live),
  // so the day already on file is derived, not frozen into state.
  const initialDay = useMemo(() => scheduledRouteDay(accountId, days, draftByDay), [accountId, days, draftByDay]);
  const [addedDay, setAddedDay] = useState<string | null>(null);
  const scheduledDay = addedDay ?? initialDay;
  const [picking, setPicking] = useState(false);
  const [date, setDate] = useState(days[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (days.length === 0) return null;

  /** Adds on a free account; moves one already on a day. Both write on the
   *  server from the saved route, so a stale page never drops a stop. */
  async function save() {
    if (date === scheduledDay) {
      setPicking(false);
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      if (scheduledDay) await postJson("/api/route/move", { id: accountId, day: date });
      else await postJson("/api/route/add", { day: date, ids: [accountId] });
      setAddedDay(date);
      setPicking(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  if (scheduledDay && !picking) {
    const { weekday, short } = dayLabel(scheduledDay);
    return (
      <span className="inline-flex items-center gap-1.5">
        <Link href="/route" className={`inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#EEECE3] px-3.5 py-2 text-[14px] font-medium text-[#3D4A44] ${press}`}>
          <Ico name="check" size={14} />
          On the route &middot; {weekday} {short}
        </Link>
        <button
          type="button"
          onClick={() => {
            setDate(scheduledDay);
            setFailed(false);
            setPicking(true);
          }}
          className={`inline-flex min-h-11 items-center rounded-md border border-[#E2DFD5] bg-white px-3 py-2 text-[13.5px] font-medium text-[#3D4A44] hover:bg-[#FAF9F5] ${press}`}
        >
          Move
        </button>
      </span>
    );
  }

  if (!picking) {
    return (
      <button
        type="button"
        onClick={() => {
          setDate(days[0]);
          setFailed(false);
          setPicking(true);
        }}
        className={`inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#2C6A46] px-3.5 py-2 text-[14px] font-semibold text-white ${press}`}
      >
        <Ico name="route" size={14} />
        Add to route
      </button>
    );
  }

  const verb = scheduledDay ? "Move" : "Add";
  return (
    <div className="inline-flex flex-col gap-1">
      <div className="inline-flex items-center gap-1.5 rounded-md border border-[#E2DFD5] bg-white py-1 pr-1 pl-2.5">
        <select
          value={date}
          onChange={(e) => setDate(e.target.value)}
          aria-label="Route day"
          className="min-h-11 bg-transparent text-[13.5px] font-medium text-[#3D4A44] outline-none"
        >
          {days.map((d) => {
            const { weekday, short } = dayLabel(d);
            return (
              <option key={d} value={d}>
                {weekday} {short}
              </option>
            );
          })}
        </select>
        <button
          type="button"
          onClick={save}
          disabled={busy || date === scheduledDay}
          className={`min-h-11 rounded-md bg-[#2C6A46] px-3 py-1.5 text-[13px] font-semibold text-white disabled:opacity-60 ${press}`}
        >
          {busy ? (scheduledDay ? "Moving" : "Adding") : verb}
        </button>
        <button
          type="button"
          onClick={() => setPicking(false)}
          aria-label="Cancel"
          className={`min-h-11 rounded-md px-2 text-[#8A928C] hover:bg-[#ECEAE1] hover:text-[#14201B] ${press}`}
        >
          <Ico name="close" size={12} />
        </button>
      </div>
      {failed && <span className="text-[12px] text-[#8A2E2E]">Not saved. Try again.</span>}
    </div>
  );
}

/**
 * Add to SDR, same day-picker shape as AddToRoute just above (2026-09-23,
 * porting the source app's account-profile addition from commit aa9730c),
 * over Prospect's own scheduling shape: a plain date field, same as the
 * day-picker Prospect's own GlobalSearch/AddToDayForm already use to queue
 * a call for a day (ProspectClient.tsx), not a dropdown limited to a fixed
 * horizon. Writes straight to nb_sdr_schedule as a call, same route
 * (/api/prospect/schedule) that screen posts to. "On SDR" afterward is
 * session-local, since nothing here re-reads nb_sdr_schedule to know the
 * account was already queued from elsewhere, same limitation the source
 * app's own AddToSdrPicker documents.
 */
function AddToSdr({ accountId }: { accountId: string }) {
  const [picking, setPicking] = useState(false);
  const [date, setDate] = useState(() => workingDayIso());
  const [queuedFor, setQueuedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function add() {
    setBusy(true);
    setFailed(false);
    try {
      await postJson("/api/prospect/schedule", { account_id: accountId, kind: "call", scheduled_date: date });
      setQueuedFor(date);
      setPicking(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  if (queuedFor) {
    const { weekday, short } = dayLabel(queuedFor);
    return (
      <span className={`inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#EEECE3] px-3.5 py-2 text-[14px] font-medium text-[#3D4A44]`}>
        <Ico name="check" size={14} />
        On SDR &middot; {weekday} {short}
      </span>
    );
  }

  if (!picking) {
    return (
      <button
        type="button"
        onClick={() => {
          setDate(workingDayIso());
          setFailed(false);
          setPicking(true);
        }}
        className={actionBtn}
      >
        <Ico name="phone" size={14} />
        Add to SDR
      </button>
    );
  }

  return (
    <div className="inline-flex flex-col gap-1">
      <div className="inline-flex items-center gap-1.5 rounded-md border border-[#E2DFD5] bg-white py-1 pr-1 pl-2.5">
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          aria-label="SDR day"
          className="min-h-11 bg-transparent text-[13.5px] text-[#3D4A44] outline-none"
        />
        <button
          type="button"
          onClick={add}
          disabled={busy || !date}
          className={`min-h-11 glass-dark rounded-xl px-3 py-1.5 text-[13px] font-semibold disabled:opacity-60 ${press}`}
        >
          {busy ? "Adding" : "Add"}
        </button>
        <button
          type="button"
          onClick={() => setPicking(false)}
          aria-label="Cancel"
          className={`min-h-11 rounded-md px-2 text-[#8A928C] hover:bg-[#ECEAE1] hover:text-[#14201B] ${press}`}
        >
          <Ico name="close" size={12} />
        </button>
      </div>
      {failed && <span className="text-[12px] text-[#8A2E2E]">Not saved. Try again.</span>}
    </div>
  );
}

export type DraftPitchResult = { status: "drafted" | "already_queued" | "queued" | "not_written"; reason?: string };

/**
 * Draft outreach, on the spot. Ported from the NutriBiotic OS's account
 * profile (commit aa9730c, lib/account-detail.tsx's DraftOutreachButton):
 * one tap composes a pitch from this account's own Now/Opening/Impact
 * summary through the same grounded composer the map's Suggested returns
 * panel uses (lib/features/outbound/actions.ts's draftAccountPitch). A
 * missing email or phone never blocks the draft itself: the Outbound
 * screen's card offers Copy instead, meant for pasting into the store's own
 * website contact form.
 *
 * DEVIATION FROM THE SOURCE: the source opens Outbound in a new tab
 * (window.open) once the draft lands. This app never opens a tab on its
 * own, he taps it himself, so a successful draft instead shows a link he
 * can tap into Outbound, in this same tab, on his own time.
 */
/** The draft call, shared by the button below and the side panel's tile. */
export function useDraftOutreach(accountId: string) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<DraftPitchResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await apiFetch("/api/outbound/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ account_id: accountId }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: DraftPitchResult };
      if (!res.ok || j.ok === false || !j.result) throw new Error(j.error ?? "Could not draft that.");
      setResult(j.result);
    } catch (e) {
      setError(plainError(e, "Could not draft that. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return { busy, result, error, run };
}

function DraftOutreachButton({ accountId }: { accountId: string }) {
  const { busy, result, error, run } = useDraftOutreach(accountId);

  if (result?.status === "queued") {
    return (
      <span className={`inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#EEECE3] px-3.5 py-2 text-[14px] font-medium text-[#8A928C]`}>
        <Ico name="clock" size={14} />
        Queued
      </span>
    );
  }
  if (result?.status === "drafted" || result?.status === "already_queued") {
    return (
      <Link
        href={`/outbound?account=${accountId}`}
        className={`inline-flex min-h-11 items-center gap-1.5 rounded-md bg-[#EEECE3] px-3.5 py-2 text-[14px] font-medium text-[#3D4A44] ${press}`}
      >
        <Ico name="check" size={14} />
        {result.status === "already_queued" ? "Already queued, view in Outbound" : "Drafted, view in Outbound"}
      </Link>
    );
  }

  return (
    <div className="inline-flex flex-col gap-1">
      <button type="button" onClick={run} disabled={busy} className={`${actionBtn} disabled:opacity-60`}>
        <Ico name="mail" size={14} />
        {busy ? "Drafting" : "Draft outreach"}
      </button>
      {(result?.status === "not_written" && result.reason) || error ? (
        <span className="max-w-[36ch] text-[12px] text-[#8A928C]">{result?.reason ?? error}</span>
      ) : null}
    </div>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-07" -> "Jul 2026". Null for anything that is not a year-month. */
function monthYear(ym: string | null): string | null {
  const m = ym ? /^(\d{4})-(\d{2})/.exec(ym) : null;
  const name = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && name ? `${name} ${m[1]}` : null;
}

/** "2026-11-15" -> "Nov 15". */
function monthDay(iso: string | null | undefined): string | null {
  const m = iso ? /^\d{4}-(\d{2})-(\d{2})/.exec(iso) : null;
  const name = m ? MONTHS[Number(m[1]) - 1] : undefined;
  return m && name ? `${name} ${Number(m[2])}` : null;
}

/** HQ's own alert keys, in plain words: the visible text carries the meaning, a phone has no hover. */
const HQ_ALERTS: Record<string, string> = {
  inactive_3m: "Nothing in 3 months",
  quarter_drop_prev: "Down vs prior 3 months",
  quarter_drop_ly: "Down vs last year",
  month_drop: "Down this month",
  no_repeat_product: "Not reordered",
};

const hqGroupLabel = "text-[12px] text-[#8A928C]";
const hqRows = "mt-1 flex flex-col divide-y divide-[#EDEBE3]";

/** What HQ's dashboard knows about this client: what they stopped, what they have not bought since the base year, and
 *  what they buy now. Each list is absent when it has no rows; the whole card is absent when none has. */
function HqSection({ hq }: { hq: HqBrief }) {
  const buys = (hq.buys ?? []).slice(0, 6);
  const dropped = (hq.dropped ?? []).slice(0, 6);
  const never = (hq.never ?? []).slice(0, 6);
  const broker = (hq.broker ?? []).filter(Boolean);
  if (!buys.length && !dropped.length && !never.length && broker.length === 0) return null;
  const asOf = monthDay(hq.as_of);

  // One alert on every row is said once in the group's meta, not repeated per row.
  const first = buys[0]?.alert ? HQ_ALERTS[buys[0].alert] : undefined;
  const shared = buys.length > 1 && first && buys.every((b) => b.alert === buys[0].alert) ? first : undefined;

  return (
    <Card>
      <div className={`mb-3 flex items-baseline justify-between gap-3 ${eyebrowCls}`}>
        <span>HQ</span>
        {asOf && <span className="normal-case tracking-normal tabular-nums">As of {asOf}</span>}
      </div>

      <div className="flex flex-col gap-5">
        {dropped.length > 0 && (
          <div>
            <div className={`flex items-baseline justify-between gap-3 ${hqGroupLabel}`}>
              <span>Dropped</span>
              {hq.base_year != null && <span className="tabular-nums">Bought in {hq.base_year}</span>}
            </div>
            <ul className={hqRows}>
              {dropped.map((d) => (
                <li key={d.name} className="py-1.5 text-[13.5px] leading-snug">
                  {d.name}
                </li>
              ))}
            </ul>
          </div>
        )}

        {never.length > 0 && (
          <div>
            <div className={hqGroupLabel}>{hq.base_year != null ? `None since ${hq.base_year}` : "Not bought"}</div>
            <ul className={hqRows}>
              {never.map((n) => (
                <li key={n} className="py-1.5 text-[13.5px] leading-snug">
                  {n}
                </li>
              ))}
            </ul>
          </div>
        )}

        {buys.length > 0 && (
          <div>
            <div className={`flex items-baseline justify-between gap-3 ${hqGroupLabel}`}>
              <span>Buys</span>
              {shared ? (
                <span>{shared}</span>
              ) : (
                hq.buys_total > buys.length && <span className="tabular-nums">Top {buys.length} of {hq.buys_total}</span>
              )}
            </div>
            <ul className={hqRows}>
              {buys.map((b) => {
                const alert = !shared && b.alert ? HQ_ALERTS[b.alert] : undefined;
                const last = monthYear(b.last);
                return (
                  <li key={b.name} className="flex items-baseline justify-between gap-3 py-1.5 text-[13.5px]">
                    <span className="min-w-0">
                      <span className="block leading-snug">{b.name}</span>
                      {alert && (
                        <span className="mt-1 inline-block rounded-full bg-[#F2F0E8] px-2 py-0.5 text-[11.5px] leading-tight text-[#5B6560]">
                          {alert}
                        </span>
                      )}
                    </span>
                    {last && <span className="shrink-0 whitespace-nowrap tabular-nums text-[#5B6560]">{last}</span>}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {broker.length > 0 && (
          <div>
            <div className={hqGroupLabel}>Broker</div>
            <p className="mt-1 text-[13.5px] leading-snug">{broker.join(", ")}</p>
          </div>
        )}
      </div>
    </Card>
  );
}

function Purchases({ orders, lines, hasHq }: { orders: PurchaseOrder[]; lines: PurchaseLine[]; hasHq: boolean }) {
  const summary = summarizePurchases(orders, lines);
  if (!summary) return null;
  const items = [...summary.topItems, ...summary.smallItems];

  return (
    <Card>
      <div className={`mb-3 flex items-baseline justify-between gap-3 ${eyebrowCls}`}>
        <span>Purchases</span>
        <span className="normal-case tracking-normal">
          {orderWindowLabel(summary)}
        </span>
      </div>
      <ul className="flex flex-col divide-y divide-[#EDEBE3]">
        {items.map((t) => (
          <li key={t.name} className="flex items-baseline justify-between gap-3 py-1.5 text-[13.5px]">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="min-w-0 truncate">{t.name}</span>
              {!hasHq && withinTrailing12mo(t.last) && (
                <span className="shrink-0 rounded-full bg-[#B3452C] px-1.5 py-0.5 text-[9.5px] font-semibold tracking-wide text-white uppercase">
                  Recent
                </span>
              )}
            </span>
            <span className="shrink-0 tabular-nums text-[#5B6560]">
              ×{t.qty} <span className="text-[#8A928C]">· {money(t.revenueCents / 100)}</span>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Orders({ orders, lines }: { orders: PurchaseOrder[]; lines: PurchaseLine[] }) {
  const [all, setAll] = useState(false);
  const shown = [...orders].sort((x, y) => (x.ordered_at < y.ordered_at ? 1 : -1)).slice(0, all ? orders.length : 3);
  return (
    <section>
      <h2 className={`mb-3 ${eyebrowCls}`}>Orders</h2>
      <div className="flex flex-col gap-3">
        {shown.map((o) => {
          const items = lines.filter((l) => l.order_id === o.id && !isLiterature(l));
          return (
            <Card key={o.id}>
              <div className="mb-2 flex items-baseline justify-between gap-3 text-[13.5px]">
                <span className="font-medium">{o.ordered_at.slice(0, 10)}</span>
                <span className="tabular-nums text-[#5B6560]">{money(o.revenue_cents / 100)}</span>
              </div>
              {items.length > 0 && (
                <table className="w-full text-left text-[13px]">
                  <thead>
                    <tr className="text-[#8A928C]">
                      <th className="py-1 pr-2 font-normal">Item</th>
                      <th className="py-1 pr-2 font-normal">Item #</th>
                      <th className="py-1 text-right font-normal">Units</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EDEBE3]">
                    {items.map((l, i) => (
                      <tr key={i}>
                        <td className="py-1 pr-2">{l.product_name}</td>
                        <td className="py-1 pr-2 tabular-nums text-[#5B6560]">{l.part_code}</td>
                        <td className="py-1 text-right tabular-nums">{l.qty}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          );
        })}
      </div>
      {orders.length > 3 && (
        <button type="button" onClick={() => setAll((v) => !v)} className="mt-2 text-[13px] text-[#5B6560] underline">
          {all ? "Show fewer" : `Show all ${orders.length}`}
        </button>
      )}
    </section>
  );
}

export function AccountView({
  account: a,
  contacts,
  activities,
  orders,
  lines,
  hq,
  routeDays,
  routeDraftByDay,
}: {
  account: ClientAccount;
  contacts: ClientContact[];
  activities: ClientActivity[];
  orders: PurchaseOrder[];
  lines: PurchaseLine[];
  /** HQ's brief; absent on a payload kept before the field existed. */
  hq?: HqBrief | null;
  routeDays: string[];
  routeDraftByDay: Record<string, RouteDraftEntry[]>;
}) {
  const me = useMe();
  const onPhone = useOnPhone();
  const angle = { now: angleField(a.current_state), opening: angleField(a.future_state), impact: angleField(a.impact) };
  const hasSummary = angle.now || angle.opening || angle.impact;
  const channels = [
    a.email && { href: outlookCompose(a.email, onPhone), label: a.email, icon: "mail" },
    a.instagram_url && { href: a.instagram_url, label: "Instagram", icon: "external" },
    a.facebook_url && { href: a.facebook_url, label: "Facebook", icon: "external" },
    a.linkedin_url && { href: a.linkedin_url, label: "LinkedIn", icon: "external" },
  ].filter(Boolean) as { href: string; label: string; icon: string }[];

  const stats = [
    ["State", realLifecycle(a.lifecycle)],
    ["Last order", a.last_order_at ? daysAgo(a.last_order_at) : "Never"],
    ...hqSales(a),
    ["Lifetime", money(a.lifetime_revenue)],
    ["Trailing 12mo", money(a.trailing_12m_revenue)],
    ["Reorder due", a.expected_reorder_at],
  ].filter(([, v]) => v) as [string, string][];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        {a.hubspot_company_id ? (
          <a
            href={HUBSPOT_COMPANY_URL(a.hubspot_company_id)}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex min-h-11 items-center gap-1.5 glass-dark rounded-xl px-3.5 py-2 text-[14px] font-semibold ${press}`}
          >
            <Ico name="hubspot" size={14} />
            Open in HubSpot
          </a>
        ) : (
          <span className={absentBtn}>
            <Ico name="hubspot" size={14} />
            No HubSpot record
          </span>
        )}
        {a.website ? (
          <a href={absoluteUrl(a.website)} target="_blank" rel="noreferrer" className={`${actionBtn} min-w-0`}>
            <Ico name="globe" size={14} />
            <span className="max-w-[26ch] truncate">{prettyUrl(a.website)}</span>
          </a>
        ) : (
          <span className={absentBtn}>
            <Ico name="globe" size={14} />
            No site on file
          </span>
        )}
        {a.phone ? (
          <a href={`tel:${a.phone}`} className={`${actionBtn} tabular-nums`}>
            <Ico name="phone" size={14} />
            {prettyPhone(a.phone)}
          </a>
        ) : (
          <span className={absentBtn}>
            <Ico name="phone" size={14} />
            No phone on file
          </span>
        )}
        <AddToRoute accountId={a.id} days={routeDays} draftByDay={routeDraftByDay} />
        <AddToSdr accountId={a.id} />
        {sees(me, "outbound") && <DraftOutreachButton accountId={a.id} />}
        <Link href={{ pathname: "/visit", query: { account: a.id, name: a.name } }} className={actionBtn}>
          <Ico name="plus" size={14} />
          Log a visit
        </Link>
      </div>

      <div className="grid min-w-0 gap-5 lg:grid-cols-[1fr_300px]">
        <div className="flex min-w-0 flex-col gap-5">
          {/* On a phone the side column falls under History; the counts lead instead. */}
          <div className="lg:hidden">
            <StoreCounts key={`counts-${a.id}-${a.shelf_units}-${a.employee_count}-${a.stores_per_decision_maker}`} account={a} />
          </div>
          {a.quirks && (
            <Card className="border-l-[3px] border-l-[#14201B]">
              <div className={`mb-1.5 flex items-center gap-2 ${eyebrowCls}`}>
                <Ico name="pin" size={13} />
                Field notes
              </div>
              <p className="text-[15px] leading-relaxed">{a.quirks}</p>
            </Card>
          )}

          {contacts.length > 0 && (
            <Card>
              <div className={`mb-3 ${eyebrowCls}`}>People</div>
              <ul className="flex flex-col gap-3">
                {contacts.map((c) => {
                  const name = [c.first_name, c.last_name].filter(Boolean).join(" ");
                  const role = c.title || (c.role_tag ? c.role_tag[0].toUpperCase() + c.role_tag.slice(1) : null);
                  const lead = name || role;
                  if (!lead) return null;
                  return (
                    <li key={c.id} className="flex flex-col gap-0.5 text-[14px]">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        <span className="font-medium">{lead}</span>
                        {name && role && <span className="text-[12.5px] text-[#8A928C]">{role}</span>}
                        {c.is_decision_maker && (
                          <span className="rounded bg-[#ECEAE1] px-1.5 py-0.5 text-[10.5px] font-medium tracking-wide text-[#3D4A44] uppercase">
                            Decision maker
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] text-[#5B6560]">
                        {c.email && (
                          <a href={outlookCompose(c.email, onPhone)} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
                            {c.email}
                          </a>
                        )}
                        {c.phone && (
                          <a href={`tel:${c.phone}`} className="underline-offset-2 hover:underline">
                            {prettyPhone(c.phone)}
                          </a>
                        )}
                        {c.linkedin_url && (
                          <a href={c.linkedin_url} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
                            LinkedIn
                          </a>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          {hasSummary && (
            <Card>
              <div className={`mb-3 ${eyebrowCls}`}>Summary</div>
              <dl className="flex flex-col gap-3 text-[14px]">
                {(
                  [
                    ["Now", angle.now],
                    ["Opening", angle.opening],
                    ["Impact", angle.impact],
                  ] as const
                ).map(([label, val]) =>
                  val ? (
                    <div key={label}>
                      <dt className="text-[12px] text-[#8A928C]">{label}</dt>
                      <dd className="mt-0.5 leading-relaxed">{val}</dd>
                    </div>
                  ) : null,
                )}
              </dl>
            </Card>
          )}

          {hq && <HqSection hq={hq} />}
          {orders.length > 0 && <Purchases orders={orders} lines={lines} hasHq={Boolean(hq)} />}
          {orders.length > 0 && <Orders orders={orders} lines={lines} />}

          {sees(me, "calls") && <CallsCard accountId={a.id} />}

          <section>
            <h2 className={`mb-3 ${eyebrowCls}`}>History</h2>
            {activities.length === 0 ? (
              <Card className="text-[14px] text-[#5B6560]">No activity logged.</Card>
            ) : (
              <ul className="divide-y divide-[#EDEBE3] overflow-hidden rounded-lg border border-[#E2DFD5] bg-white">
                {activities.map((t) => {
                  const note = collapseEmailSignature(t.kind, t.detail) ?? t.outcome?.replace(/_/g, " ");
                  return (
                    <li key={t.id} className="flex flex-col gap-1 px-4 py-3 text-[14px]">
                      <span className="flex items-baseline gap-3">
                        <span className="w-[86px] shrink-0 text-[12.5px] text-[#8A928C]">{daysAgo(t.at)}</span>
                        <span className="font-medium capitalize">{t.kind.replace(/_/g, " ")}</span>
                      </span>
                      {note && <p className="max-w-[68ch] whitespace-pre-wrap text-[#5B6560] sm:ml-[98px]">{note}</p>}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>

        <aside className="flex min-w-0 flex-col gap-4">
          {a.fit_verdict && <FitCard key={`fit-${a.id}-${a.fit_verdict}`} accountId={a.id} verdict={a.fit_verdict} reason={a.fit_reason ?? null} />}
          <PotentialGrade accountId={a.id} hq={a.potential_hq} juan={a.potential_juan} readiness={a.readiness ?? null} />
          <div className="hidden lg:block">
            <StoreCounts key={`counts-${a.id}-${a.shelf_units}-${a.employee_count}-${a.stores_per_decision_maker}`} account={a} />
          </div>

          <Card>
            <dl className="grid grid-cols-2 gap-x-5 gap-y-4 text-[13.5px] lg:flex lg:flex-col lg:gap-2.5">
              {stats.map(([k, v]) => (
                <div key={k} className="flex min-w-0 flex-col gap-1 lg:flex-row lg:items-baseline lg:justify-between lg:gap-3">
                  <dt className="text-[11px] uppercase tracking-[0.08em] text-[#8A928C] lg:text-[13.5px] lg:normal-case lg:tracking-normal">{k}</dt>
                  <dd className="truncate text-[15px] font-semibold text-[#14201B] capitalize lg:text-right lg:text-[13.5px] lg:font-normal">{v}</dd>
                </div>
              ))}
              {a.phone && (
                <div className="col-span-2 flex items-center justify-between gap-3 border-t border-[#EDEBE3] pt-4 lg:pt-2.5">
                  <dt className="text-[11px] uppercase tracking-[0.08em] text-[#8A928C] lg:text-[13.5px] lg:normal-case lg:tracking-normal">Phone</dt>
                  <dd className="min-w-0">
                    <PhoneDisplay value={a.phone} />
                  </dd>
                </div>
              )}
            </dl>
          </Card>

          {channels.length > 0 && (
            <Card>
              <div className={`mb-2.5 ${eyebrowCls}`}>Channels</div>
              <ul className="flex flex-col gap-2">
                {channels.map((l) => (
                  <li key={l.label}>
                    <a
                      href={l.href}
                      target="_blank"
                      rel="noreferrer"
                      className="flex min-h-9 items-center gap-2 text-[13.5px] text-[#3D4A44] hover:text-[#14201B] hover:underline"
                    >
                      <Ico name={l.icon} size={14} />
                      <span className="truncate">{l.label}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {a.business_hours && Object.keys(a.business_hours).length > 0 && (
            <Card>
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className={eyebrowCls}>Hours</div>
                <OpenBadge businessHours={a.business_hours} />
              </div>
              <dl className="flex flex-col gap-1 text-[13px]">
                {weekOrderedHours(a.business_hours).map(([day, ranges]) => (
                  <div key={day} className="flex justify-between gap-3">
                    <dt className="w-9 shrink-0 text-[#8A928C] capitalize">{day}</dt>
                    <dd className="min-w-0 flex-1 text-right break-words tabular-nums">
                      {ranges.length ? fmtRanges(ranges) : "Closed"}
                    </dd>
                  </div>
                ))}
              </dl>
            </Card>
          )}
        </aside>
      </div>
    </div>
  );
}
