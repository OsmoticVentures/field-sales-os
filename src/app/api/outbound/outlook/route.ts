/**
 * Open in Outlook on a draft that is not in his Outlook Drafts yet: save that
 * one draft there first, files attached, then open it.
 *
 * WHY. A compose link carries To, Subject and Body only, never a file, so a
 * draft that says "I attached our NutriBiotic Portfolio" opened bare (Juan,
 * 2026-11-30: "the mentioned portfolio is not attached ... this should be a
 * structural fix"). Route's Email only drafts are kept out of Outlook Drafts
 * on purpose (email-only.ts), so they always opened that way. Now no email
 * of his opens from a compose link while his laptop is awake: the tap marks
 * the row outlook-requested, bridges/nutribiotic/order_watch.py saves it with
 * the files from nutribiotic/config/attachments.json within a tick, and this
 * answers with the saved draft's mark.
 *
 * His Outlook is the one the laptop drives, so another rep, or a shut laptop,
 * answers "compose" and the button opens the compose link as before.
 * Re-tapping is safe: the mark is only set on a row that has none.
 */
import { hasAccess } from "../../../../lib/core/devices";
import { currentUser, DEFAULT_USER } from "../../../../lib/core/user";
import { macAwake, sb } from "../../../../lib/core/ai/mac";
import { captureError } from "@/lib/core/errors";

export const runtime = "nodejs";
// order_watch ticks every 10s and a save with attachments takes ~10 to 30s.
export const maxDuration = 180;

const REQUESTED = "outlook-requested";
const SAVED = "outlook-draft";
const WAIT_MS = 150_000; // the first save after the laptop wakes took 91s (2026-11-30)
const POLL_MS = 1_500;

export type OutlookSave =
  | { status: "saved"; mark: string }
  | { status: "saving" }
  | { status: "compose"; reason?: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readRow(id: string): Promise<{ provider_msg_id: string | null; send_error: string | null; status: string } | null> {
  const res = await sb(`nb_outbound_drafts?id=eq.${encodeURIComponent(id)}&select=provider_msg_id,send_error,status`).catch(() => null);
  if (!res?.ok) return null;
  const [row] = await res.json();
  return row ?? null;
}

export async function POST(req: Request) {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  let body: { id?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "Expected JSON." }, { status: 400 });
  }
  const id = body.id;
  if (typeof id !== "string" || !id) return Response.json({ ok: false, error: "id is required." }, { status: 400 });

  const answer = (result: OutlookSave) => Response.json({ ok: true, result });
  try {
    if ((await currentUser()).id !== DEFAULT_USER) return answer({ status: "compose" });

    const row = await readRow(id);
    if (!row || row.status !== "pending") return answer({ status: "compose" });
    if (row.provider_msg_id?.startsWith(SAVED)) return answer({ status: "saved", mark: row.provider_msg_id });
    if (row.provider_msg_id !== REQUESTED) {
      if (!(await macAwake())) return answer({ status: "compose", reason: "asleep" });
      const res = await sb(`nb_outbound_drafts?id=eq.${encodeURIComponent(id)}&provider_msg_id=is.null`, {
        method: "PATCH",
        body: JSON.stringify({ provider_msg_id: REQUESTED }),
      });
      if (!res.ok) return answer({ status: "compose" });
    }

    const start = Date.now();
    while (Date.now() - start < WAIT_MS) {
      await sleep(POLL_MS);
      const now = await readRow(id);
      if (!now) continue;
      if (now.provider_msg_id?.startsWith(SAVED)) return answer({ status: "saved", mark: now.provider_msg_id });
      // order_watch gave up on it and cleared the mark: the compose link is all there is.
      if (!now.provider_msg_id) return answer({ status: "compose", reason: now.send_error ?? undefined });
    }
    return answer({ status: "saving" });
  } catch (e) {
    captureError(e, "/api/outbound/outlook");
    return answer({ status: "compose" });
  }
}
