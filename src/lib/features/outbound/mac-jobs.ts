/**
 * Every rep's email drafts are written on Juan's Max plan, never the app's
 * metered key (Juan, 2026-11-30: "I need e-mail to be drafted from my regular
 * account"; then: "Kyle's side not on API please").
 *
 * A tap that drafts an email files one job in nb_note_reads (supabase 0118).
 * The Mac's reader (bridges/nutribiotic/note_reader.py) claims it, runs the
 * very same drafting function through scripts/mac-job.ts on `claude -p`, and
 * writes the outcome back. Laptop open, the tap waits for that outcome as it
 * did before. Lid shut, the job waits on the server and the tap answers
 * "queued"; the draft lands on Outbound once the Mac is back. There is no key
 * fallback here. The job carries the rep who tapped, and the Mac runs it as
 * that rep, so currentUser() keeps each draft inside that rep's own book.
 */
import "server-only";
import { macAwake, sb } from "../../core/ai/mac";
import { plainError } from "../../core/plain-error";
import { currentUser } from "../../core/user";

export type MacJob =
  | { kind: "email_only"; account_id: string }
  | { kind: "account_pitch"; account_id: string }
  | { kind: "pitch_from_reason"; account_id: string; reason: string };

export type Queued = { status: "queued" };

/** No claim by now means the lid is shut: answer "queued" and let it wait. */
const CLAIM_MS = 10_000;
/** A drafted email through the CLI, up to two compose attempts. */
const ANSWER_MS = 200_000;
const POLL_MS = 2_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True when this request's email goes to the Mac: any rep, from the deployed app. */
export async function draftsOnMax(): Promise<boolean> {
  return process.env.NB_AI_CLI !== "1"; // on the Mac already, it is written right here
}

/** The job already waiting for this same tap, so a second tap files nothing new. */
async function openJob(job: MacJob, rep: string): Promise<string | null> {
  const q = `nb_note_reads?select=id&status=in.(pending,reading)&spec->job->>rep=eq.${encodeURIComponent(rep)}&spec->job->>kind=eq.${encodeURIComponent(job.kind)}&spec->job->>account_id=eq.${encodeURIComponent(job.account_id)}&limit=1`;
  const res = await sb(q);
  if (!res.ok) return null;
  const [row] = (await res.json()) as { id: string }[];
  return row?.id ?? null;
}

async function fileJob(job: MacJob, rep: string): Promise<string> {
  const res = await sb("nb_note_reads?select=id", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ text: `${job.kind} ${job.account_id}`, spec: { job: { ...job, rep } } }),
  });
  if (!res.ok) throw new Error(`Could not queue that (HTTP ${res.status}).`);
  const [{ id }] = (await res.json()) as { id: string }[];
  return id;
}

/** File the job and, laptop open, wait for its outcome. Never calls a model here. */
export async function runOnMax<R>(job: MacJob): Promise<R | Queued> {
  // currentUser(), not the bare id: a request with no live rep behind it files nothing.
  const rep = (await currentUser()).id;
  const id = (await openJob(job, rep)) ?? (await fileJob(job, rep));
  if (!(await macAwake())) return { status: "queued" };

  const start = Date.now();
  while (Date.now() - start < ANSWER_MS) {
    await sleep(POLL_MS);
    const res = await sb(`nb_note_reads?id=eq.${id}&select=status,parsed,error`).catch(() => null);
    if (!res?.ok) continue;
    const [row] = (await res.json()) as { status: string; parsed: unknown; error: string | null }[];
    if (!row) return { status: "queued" };
    if (row.status === "done" && row.parsed) return row.parsed as R;
    if (row.status === "failed") {
      const why = plainError(row.error, "");
      return { status: "not_written", reason: why ? `Not written. ${why}` : "Not written." } as R;
    }
    if (row.status === "pending" && Date.now() - start > CLAIM_MS) return { status: "queued" };
  }
  // Still writing: it lands on Outbound when it is done.
  return { status: "queued" };
}
