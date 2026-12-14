/**
 * Route's "Email only" tap on a stop: find the angle and file one draft on
 * Outbound, never Outlook Drafts (email-only.ts). Juan's goes to his laptop
 * on the Max plan (mac-jobs.ts), never the key. Writes one nb_outbound_drafts row, so it takes an Idempotency-Key like every
 * other write route.
 */
import { hasAccess } from "../../../../lib/core/devices";
import { plainError } from "@/lib/core/plain-error";
import { idempotencyKey, withIdempotency } from "../../../../lib/core/idempotency";
import { draftEmailOnly } from "../../../../lib/features/outbound/email-only";
import { captureError } from "@/lib/core/errors";
import { draftsOnMax, runOnMax } from "../../../../lib/features/outbound/mac-jobs";

export const runtime = "nodejs";
// Juan's is written by his laptop on the Max plan; the tap waits for it up to ~3 minutes.
export const maxDuration = 300;

export async function POST(req: Request) {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  const key = idempotencyKey(req);
  if (!key) return Response.json({ ok: false, error: "Idempotency-Key header is required." }, { status: 400 });

  let body: { account_id?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "Expected JSON." }, { status: 400 });
  }
  if (typeof body.account_id !== "string" || !body.account_id) {
    return Response.json({ ok: false, error: "account_id is required." }, { status: 400 });
  }

  try {
    const { result, replayed } = await withIdempotency(`outbound:email-only:${key}`, async () =>
      (await draftsOnMax()) ? runOnMax({ kind: "email_only", account_id: body.account_id! }) : draftEmailOnly(body.account_id!),
    );
    return Response.json({ ok: true, result, replayed });
  } catch (e) {
    captureError(e, "/api/outbound/email-only");
    return Response.json({ ok: false, error: plainError(e, "Could not draft that.") }, { status: 500 });
  }
}
