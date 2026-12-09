/**
 * Recorded calls and meetings (nb_visit_recordings, migration 0013), filed
 * from the Pocket recorder by bridges/calls/file_clientos.py.
 *
 * Every read is scoped to the signed-in rep's own recordings (rep_id), so one
 * rep never sees the other's calls. Lists select only the short columns; the
 * transcript (segments) is read one recording at a time, when it is opened.
 * Bounded: a list is at most 50 rows, newest first.
 */
import "server-only";
import { currentUser } from "../../core/user";

const SB_URL = process.env.NB_SUPABASE_URL ?? "";
const SB_KEY = process.env.NB_SUPABASE_SERVICE_ROLE_KEY ?? "";
const LIST_LIMIT = 50;

export type CallKind = "phone_call" | "in_person" | "voice_note" | "other";

export type CallRow = {
  id: string;
  started_at: string;
  kind: CallKind | null;
  outcome: string | null;
  duration_s: number | null;
  summary: string | null;
  overall: number | null;
  business: string | null;
  account_id: string | null;
};

export type CallSegment = { start: number; end: number; text: string; speaker: "rep" | "other" };

/** Light on purpose: no transcript and no analysis beyond the overall score
 *  and the business name said on the call (the unmatched list's title). */
const LIST_SELECT = "id,started_at,kind,outcome,duration_s,summary,account_id,overall:analysis->overall,business:analysis->counterpart->>business";

async function sb<T>(path: string, init?: RequestInit): Promise<T> {
  if (!SB_URL || !SB_KEY) throw new Error("No data source configured.");
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Supabase nb_visit_recordings -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : []) as T;
}

function toRow(r: Omit<CallRow, "overall"> & { overall: unknown }): CallRow {
  return { ...r, overall: typeof r.overall === "number" ? r.overall : null };
}

/** One account's recordings, newest first. */
export async function listAccountCalls(accountId: string): Promise<CallRow[]> {
  const me = await currentUser();
  const q = new URLSearchParams({
    select: LIST_SELECT,
    account_id: `eq.${accountId}`,
    rep_id: `eq.${me.id}`,
    order: "started_at.desc",
    limit: String(LIST_LIMIT),
  });
  return (await sb<CallRow[]>(`nb_visit_recordings?${q}`)).map(toRow);
}

/** The rep's recordings with no account yet, newest first. */
export async function listUnmatchedCalls(): Promise<CallRow[]> {
  const me = await currentUser();
  const q = new URLSearchParams({
    select: LIST_SELECT,
    account_id: "is.null",
    rep_id: `eq.${me.id}`,
    order: "started_at.desc",
    limit: String(LIST_LIMIT),
  });
  return (await sb<CallRow[]>(`nb_visit_recordings?${q}`)).map(toRow);
}

/** One recording's transcript and the scorer's read, only when it is opened. */
export async function getCallTranscript(id: string): Promise<{ segments: CallSegment[]; analysis: unknown } | null> {
  const me = await currentUser();
  const q = new URLSearchParams({ select: "segments,analysis", id: `eq.${id}`, rep_id: `eq.${me.id}`, limit: "1" });
  const [row] = await sb<{ segments: CallSegment[] | null; analysis: unknown }[]>(`nb_visit_recordings?${q}`);
  if (!row) return null;
  return { segments: row.segments ?? [], analysis: row.analysis ?? null };
}

/**
 * File an unmatched recording on an account in the rep's own book. The PATCH
 * names the rep and the account must carry the rep's owner id, so neither a
 * forged id nor another rep's account can be written.
 */
export async function assignCall(id: string, accountId: string): Promise<boolean> {
  const me = await currentUser();
  const own = await sb<{ id: string }[]>(
    `nb_accounts?${new URLSearchParams({ select: "id", id: `eq.${accountId}`, hubspot_owner_id: `eq.${me.ownerId}`, limit: "1" })}`,
  );
  if (!own[0]) return false;
  const rows = await sb<{ id: string }[]>(
    `nb_visit_recordings?${new URLSearchParams({ id: `eq.${id}`, rep_id: `eq.${me.id}`, select: "id" })}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ account_id: accountId, match_method: "manual" }),
    },
  );
  return rows.length === 1;
}
