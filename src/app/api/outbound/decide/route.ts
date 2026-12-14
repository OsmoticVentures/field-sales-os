/**
 * The human gate on a drafted send. "sent" does NOT send anything: it only
 * records that Juan opened the compose window and, on his own word, sent it
 * himself, the OS cannot verify a send on any channel. "dismissed" just
 * closes the row out, no filing. Ported from the NutriBiotic OS's
 * outbound-actions.ts decideDraft.
 *
 * An email files NOTHING here (Juan, 2026-10-27: "write what's actually
 * real, not what I marked sent"). He edits in Outlook before sending, so the
 * draft is not what went out; bridges/nutribiotic/pull_sent_emails.py reads
 * his Sent folder and files the real message on the draft's account. Any
 * other channel has no sent copy to read, so its drafted body is filed as an
 * activity and into HubSpot the way a Visit tab touchpoint auto-files
 * (autoFileEngagement, touchpoint.ts). A filing failure never unwinds the
 * "sent" mark; the activity just stays unfiled.
 */
import { hasAccess } from "../../../../lib/core/devices";
import { plainError } from "@/lib/core/plain-error";
import { idempotencyKey, withIdempotency } from "../../../../lib/core/idempotency";
import { setDraftStatus } from "../../../../lib/features/outbound/dal";
import { insertActivity, getAccountNames } from "../../../../lib/features/visit/dal";
import { autoFileEngagement } from "../../../../lib/features/visit/touchpoint";
import { captureError } from "@/lib/core/errors";

export const runtime = "nodejs";

type DecideBody = {
  id?: string;
  decision?: "sent" | "dismissed";
  accountId?: string | null;
  channel?: string;
  subject?: string | null;
  body?: string;
};

export async function POST(req: Request) {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  const key = idempotencyKey(req);
  if (!key) return Response.json({ ok: false, error: "Idempotency-Key header is required." }, { status: 400 });

  let body: DecideBody;
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "Expected JSON." }, { status: 400 });
  }
  if (typeof body.id !== "string" || !body.id) {
    return Response.json({ ok: false, error: "id is required." }, { status: 400 });
  }
  if (body.decision !== "sent" && body.decision !== "dismissed") {
    return Response.json({ ok: false, error: 'decision must be "sent" or "dismissed".' }, { status: 400 });
  }

  try {
    const { result, replayed } = await withIdempotency(`outbound:decide:${key}`, async () => {
      await setDraftStatus(body.id!, body.decision!);

      if (body.decision !== "sent") return null;
      if (body.channel === "email") {
        const names = body.accountId ? await getAccountNames([body.accountId]) : {};
        return { filed: false, fromSent: true, accountName: body.accountId ? names[body.accountId] ?? null : null, hubspotFiled: false, hubspotNoteId: null, hubspotError: null };
      }
      if (!body.accountId || typeof body.body !== "string") {
        return { filed: false, accountName: null, hubspotFiled: false, hubspotNoteId: null, hubspotError: null };
      }

      const activity = await insertActivity({
        account_id: body.accountId,
        kind: "email_out",
        direction: "outbound",
        outcome: null,
        detail: body.body,
      });
      const hubspot = await autoFileEngagement(activity.id, "outbound");
      const names = await getAccountNames([body.accountId]);
      return { filed: true, accountName: names[body.accountId] ?? null, ...hubspot };
    });
    return Response.json({ ok: true, result, replayed });
  } catch (e) {
    captureError(e, "/api/outbound/decide");
    return Response.json({ ok: false, error: plainError(e, "Couldn't save that.") }, { status: 500 });
  }
}
