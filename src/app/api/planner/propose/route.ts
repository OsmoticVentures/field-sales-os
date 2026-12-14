/**
 * Plan week's one read: a proposed drivable week over the planning horizon.
 * Read-only (no writes, no Idempotency-Key needed), so a phone can refresh
 * it as often as it likes without risk.
 */
import { proposeWeek } from "../../../../lib/features/planner/propose";
import { plainError } from "@/lib/core/plain-error";
import { hasAccess } from "../../../../lib/core/devices";
import { captureError } from "@/lib/core/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!(await hasAccess())) {
    return Response.json({ ok: false, error: "Sign in again." }, { status: 401 });
  }

  const url = new URL(req.url);
  const daysParam = url.searchParams.get("days");
  const days = daysParam ? Number(daysParam) : undefined;

  try {
    const result = await proposeWeek(days);
    if (result.status === "blocked") {
      return Response.json({ ok: true, status: "blocked", reason: result.reason, week: null }, { headers: { "cache-control": "no-store" } });
    }
    return Response.json({ ok: true, status: "ok", week: result.week }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    captureError(e, "/api/planner/propose");
    return Response.json({ ok: false, error: plainError(e, "Couldn't build a plan.") }, { status: 500 });
  }
}
