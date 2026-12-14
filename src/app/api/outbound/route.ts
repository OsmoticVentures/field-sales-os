/**
 * The Outbound queue itself: every pending draft, most urgent first, with
 * the account name resolved so the screen never shows a bare id. Ported
 * from the read side of the NutriBiotic OS's outbound/page.tsx.
 */
import { hasAccess } from "../../../lib/core/devices";
import { plainError } from "@/lib/core/plain-error";
import { getAccountNames } from "../../../lib/features/visit/dal";
import { isConfigured, listPendingDrafts } from "../../../lib/features/outbound/dal";
import { captureError } from "@/lib/core/errors";

export const runtime = "nodejs";

export async function GET() {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  if (!isConfigured()) return Response.json({ ok: true, rows: [] });

  try {
    const drafts = await listPendingDrafts();
    const accountIds = [...new Set(drafts.map((d) => d.account_id).filter((id): id is string => Boolean(id)))];
    const names = await getAccountNames(accountIds);
    const rows = drafts.map((draft) => ({ draft, accountName: draft.account_id ? names[draft.account_id] ?? null : null }));
    return Response.json({ ok: true, rows });
  } catch (e) {
    captureError(e, "/api/outbound");
    return Response.json({ ok: false, error: plainError(e, "Couldn't load Outbound.") }, { status: 500 });
  }
}
