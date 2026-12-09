"use client";

/**
 * Recorded calls on screen: the Calls card on an account and the rows of the
 * unmatched list (/calls) share one row. A row shows the date, kind, outcome,
 * overall score when there is one, and the summary; tapping it opens the
 * transcript under it, read from /api/calls/<id> on that first open only.
 */
import { useEffect, useState, type ReactNode } from "react";
import { apiFetch, getJson } from "../../core/api";
import { Ico, eyebrowCls } from "../../core/ui";
import type { CallRow, CallSegment } from "./dal";

const press = "transition-transform active:scale-[0.99] motion-reduce:transition-none motion-reduce:active:scale-100";

const KIND: Record<string, string> = {
  phone_call: "Phone call",
  in_person: "Meeting",
  voice_note: "Voice note",
  other: "Recording",
};

const OUTCOME: Record<string, string> = {
  order: "Order",
  reached: "Reached",
  call_back: "Call back",
  visit_booked: "Visit booked",
  declined: "Declined",
  gatekeeper: "Gatekeeper",
  voicemail: "Voicemail",
  no_answer: "No answer",
};

export function kindLabel(kind: string | null): string {
  return KIND[kind ?? ""] ?? "Recording";
}

function when(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/Los_Angeles",
  });
}

function minutes(s: number | null): string | null {
  if (!s) return null;
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
}

function clock(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

/** Consecutive lines from the same side read as one turn. */
function turns(segments: CallSegment[]): { speaker: "rep" | "other"; start: number; text: string }[] {
  const out: { speaker: "rep" | "other"; start: number; text: string }[] = [];
  for (const s of segments) {
    const text = s.text.trim();
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.speaker === s.speaker) last.text += ` ${text}`;
    else out.push({ speaker: s.speaker, start: s.start, text });
  }
  return out;
}

function Transcript({ id }: { id: string }) {
  const [segments, setSegments] = useState<CallSegment[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    getJson<{ ok: boolean; segments?: CallSegment[] }>(`/api/calls/${encodeURIComponent(id)}`)
      .then((j) => {
        if (!alive) return;
        if (j.ok) setSegments(j.segments ?? []);
        else setFailed(true);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [id]);

  if (failed) return <p className="text-[14px] text-[#5B6560]">Could not load the transcript.</p>;
  if (!segments) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-4 animate-pulse rounded bg-[#EDEBE3] motion-reduce:animate-none" style={{ width: `${88 - i * 18}%` }} />
        ))}
      </div>
    );
  }
  const lines = turns(segments);
  if (lines.length === 0) return <p className="text-[14px] text-[#5B6560]">No transcript kept for this recording.</p>;
  return (
    <ol className="flex flex-col gap-3">
      {lines.map((t, i) => (
        <li key={i} className="grid grid-cols-[44px_1fr] gap-x-3 text-[14.5px] leading-relaxed">
          <span className="pt-[3px] text-[12px] text-[#8A928C] tabular-nums">{clock(t.start)}</span>
          <div className="min-w-0">
            <span className={`mr-2 text-[13px] font-semibold ${t.speaker === "rep" ? "text-[#14201B]" : "text-[#2C6A46]"}`}>
              {t.speaker === "rep" ? "Me" : "Them"}
            </span>
            <span className="break-words text-[#3D4A44]">{t.text}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** One recording: the summary row, and the transcript under it once tapped. */
export function CallItem({ call, title, children }: { call: CallRow; title?: string | null; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const meta = [kindLabel(call.kind), minutes(call.duration_s), call.outcome ? OUTCOME[call.outcome] : null].filter(Boolean).join(" · ");
  return (
    <li className="flex flex-col">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={`flex w-full min-h-11 items-start gap-3 px-4 py-3 text-left hover:bg-[#FAF9F5] ${press}`}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[14px] font-medium text-[#14201B]">{title || when(call.started_at)}</span>
            {title && <span className="text-[12.5px] text-[#8A928C]">{when(call.started_at)}</span>}
          </div>
          <span className="text-[12.5px] text-[#5B6560]">{meta}</span>
          {call.summary && <p className={`max-w-[68ch] text-[14px] leading-relaxed text-[#3D4A44] ${open ? "" : "line-clamp-2"}`}>{call.summary}</p>}
        </div>
        {call.overall !== null && (
          <span className="mt-0.5 shrink-0 rounded-md bg-[#ECEAE1] px-2 py-0.5 text-[13px] font-semibold text-[#14201B] tabular-nums" aria-label={`Score ${call.overall} of 100`}>
            {call.overall}
          </span>
        )}
        <span className={`mt-1 shrink-0 text-[#8A928C] transition-transform duration-200 motion-reduce:transition-none ${open ? "rotate-90" : ""}`}>
          <Ico name="chevron" size={14} />
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-4 border-t border-[#EDEBE3] bg-[#FAF9F5] px-4 py-4">
          {children}
          <Transcript id={call.id} />
        </div>
      )}
    </li>
  );
}

/** The account page's Calls card. Hidden when the account has no recordings. */
export function CallsCard({ accountId }: { accountId: string }) {
  const [calls, setCalls] = useState<CallRow[] | null>(null);

  useEffect(() => {
    let alive = true;
    apiFetch(`/api/calls?account=${encodeURIComponent(accountId)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { ok?: boolean; calls?: CallRow[] }) => {
        if (alive && j.ok) setCalls(j.calls ?? []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [accountId]);

  if (!calls || calls.length === 0) return null;
  return (
    <section>
      <h2 className={`mb-3 ${eyebrowCls}`}>Calls</h2>
      <ul className="divide-y divide-[#EDEBE3] overflow-hidden rounded-lg border border-[#E2DFD5] bg-white">
        {calls.map((c) => (
          <CallItem key={c.id} call={c} />
        ))}
      </ul>
    </section>
  );
}
