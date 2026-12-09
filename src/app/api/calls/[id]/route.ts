/**
 * One recording. GET reads its transcript (Me/Them lines), only when it is
 * opened. POST {account_id} files an unmatched recording on an account in the
 * rep's own book.
 */
import { hasAccess } from "../../../../lib/core/devices";
import { assignCall, getCallTranscript } from "../../../../lib/features/calls/dal";
import { captureError } from "@/lib/core/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  const { id } = await params;
  try {
    const t = await getCallTranscript(id);
    if (!t) return Response.json({ ok: false, error: "No such recording." }, { status: 404 });
    return Response.json({ ok: true, ...t }, { headers: { "Cache-Control": "private, max-age=300" } });
  } catch (err) {
    captureError(err, "/api/calls/[id]");
    return Response.json({ ok: false, error: "Could not read the transcript." }, { status: 500 });
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await hasAccess())) return Response.json({ ok: false, error: "Unauthorized." }, { status: 401 });
  const { id } = await params;
  let body: { account_id?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ ok: false, error: "Expected JSON." }, { status: 400 });
  }
  if (typeof body.account_id !== "string" || !body.account_id) {
    return Response.json({ ok: false, error: "account_id is required." }, { status: 400 });
  }
  try {
    const ok = await assignCall(id, body.account_id);
    if (!ok) return Response.json({ ok: false, error: "That account is not in your book, nothing was filed." }, { status: 403 });
    return Response.json({ ok: true });
  } catch (err) {
    captureError(err, "/api/calls/[id]");
    return Response.json({ ok: false, error: "Could not file that recording." }, { status: 500 });
  }
}
