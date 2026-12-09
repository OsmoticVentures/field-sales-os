/**
 * Recorded calls (nb_visit_recordings): `?account=<id>` lists one account's,
 * `?unmatched=1` lists the rep's recordings with no account yet. The list
 * carries no transcript; /api/calls/<id> reads that when one is opened.
 */
import { hasAccess } from "../../../lib/core/devices";
import { listAccountCalls, listUnmatchedCalls } from "../../../lib/features/calls/dal";
import { captureError } from "@/lib/core/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  const url = new URL(req.url);
  const account = url.searchParams.get("account");
  try {
    if (account) return Response.json({ ok: true, calls: await listAccountCalls(account) }, { headers: { "Cache-Control": "no-store" } });
    if (url.searchParams.get("unmatched")) return Response.json({ ok: true, calls: await listUnmatchedCalls() }, { headers: { "Cache-Control": "no-store" } });
    return Response.json({ ok: false, error: "account or unmatched is required." }, { status: 400 });
  } catch (err) {
    captureError(err, "/api/calls");
    return Response.json({ ok: false, error: "Could not read the calls." }, { status: 500 });
  }
}
