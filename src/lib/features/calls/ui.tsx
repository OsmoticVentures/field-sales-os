"use client";

/**
 * Recorded calls on screen: the Calls card on an account and the rows of the
 * unmatched list (/calls) share one row. A row shows the date, kind, outcome,
 * overall score when there is one, and the summary; tapping it opens the
 * scorer's read (per-criterion scores, did well, change, claims, each time a
 * link into the transcript) and the transcript, read from /api/calls/<id> on
 * that first open only. Criterion labels come from the row (the filer copies
 * them from bridges/calls/rubric.json), never a list kept here.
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

type Moment = { at?: string; quote?: string; note?: string; say_instead?: string };
type Criterion = { score: number | null; at?: string; quote?: string; why?: string };
type Analysis = {
  overall?: number | null;
  scores?: Record<string, Criterion | number | null>;
  criteria?: { key: string; label: string }[];
  did_well?: Moment[];
  change?: Moment[];
  claims?: Moment[];
};

/** "mm:ss" (or "h:mm:ss") to seconds; null when it is not a time. */
function seconds(at: string | undefined): number | null {
  if (!at || !/^\d{1,2}(:\d{1,2}){1,2}$/.test(at.trim())) return null;
  return at.trim().split(":").reduce((acc, n) => acc * 60 + Number(n), 0);
}

const subhead = "mb-2 text-[13px] font-semibold text-[#14201B]";

/** A time that scrolls the transcript to the line it names. */
function At({ at, onJump }: { at?: string; onJump: (s: number) => void }) {
  const s = seconds(at);
  if (s === null) return null;
  return (
    <button
      type="button"
      onClick={() => onJump(s)}
      className={`-my-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md px-1.5 text-[12.5px] text-[#3D4A44] underline decoration-[#C9C5B8] underline-offset-2 tabular-nums hover:text-[#14201B] ${press}`}
      aria-label={`Go to ${clock(s)}`}
    >
      {clock(s)}
    </button>
  );
}

function Moments({ title, items, onJump, tone = "ink" }: { title: string; items: Moment[]; onJump: (s: number) => void; tone?: "ink" | "red" }) {
  if (items.length === 0) return null;
  return (
    <div>
      <div className={`${subhead} ${tone === "red" ? "text-[#9A3B2E]" : ""}`}>{title}</div>
      <ul className="flex flex-col gap-2.5">
        {items.map((m, i) => (
          <li key={i} className="flex items-start gap-2 text-[14px] leading-relaxed">
            <At at={m.at} onJump={onJump} />
            <div className="min-w-0">
              {m.quote && <p className="text-[#5B6560]">&ldquo;{m.quote}&rdquo;</p>}
              {m.note && <p className="text-[#14201B]">{m.note}</p>}
              {m.say_instead && <p className="text-[#2C6A46]">Say instead: &ldquo;{m.say_instead}&rdquo;</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Scores({ analysis, onJump }: { analysis: Analysis; onJump: (s: number) => void }) {
  const scores = analysis.scores ?? {};
  const labels = Object.fromEntries((analysis.criteria ?? []).map((c) => [c.key, c.label]));
  const keys = [...(analysis.criteria ?? []).map((c) => c.key).filter((k) => k in scores), ...Object.keys(scores).filter((k) => !(k in labels))];
  if (analysis.overall == null && keys.length === 0) return null;
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <div className={subhead}>Scores</div>
        {analysis.overall != null && (
          <span className="text-[13px] text-[#5B6560]">
            Overall <span className="text-[17px] font-semibold text-[#14201B] tabular-nums">{analysis.overall}</span>
          </span>
        )}
      </div>
      {keys.length > 0 && (
        <ul className="divide-y divide-[#EDEBE3] rounded-md border border-[#E2DFD5] bg-white">
          {keys.map((k) => {
            const raw = scores[k];
            const c: Criterion = typeof raw === "object" && raw !== null ? raw : { score: typeof raw === "number" ? raw : null };
            return (
              <li key={k} className="flex items-start gap-3 px-3 py-2 text-[14px]">
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="font-medium text-[#14201B]">{labels[k] ?? k.replace(/_/g, " ")}</span>
                    <span className="text-[13px] text-[#5B6560] tabular-nums">{c.score == null ? "Did not come up" : `${c.score} of 5`}</span>
                  </div>
                  {c.quote && <p className="mt-0.5 text-[13.5px] leading-relaxed text-[#5B6560]">&ldquo;{c.quote}&rdquo;</p>}
                </div>
                <At at={c.at} onJump={onJump} />
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** The opened recording: scores, moments and claims, then the transcript. */
/** `scored` is false for a voice note or anything not a call, which the scorer never grades. */
function CallDetail({ id, scored }: { id: string; scored: boolean }) {
  const [data, setData] = useState<{ segments: CallSegment[]; analysis: Analysis } | null>(null);
  const [failed, setFailed] = useState(false);
  const [lit, setLit] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    getJson<{ ok: boolean; segments?: CallSegment[]; analysis?: Analysis | null }>(`/api/calls/${encodeURIComponent(id)}`)
      .then((j) => {
        if (!alive) return;
        if (j.ok) setData({ segments: j.segments ?? [], analysis: j.analysis ?? {} });
        else setFailed(true);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [id]);

  useEffect(() => {
    if (lit === null) return;
    const t = setTimeout(() => setLit(null), 1600);
    return () => clearTimeout(t);
  }, [lit]);

  if (failed) return <p className="text-[14px] text-[#5B6560]">Could not load the transcript.</p>;
  if (!data) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-4 animate-pulse rounded bg-[#EDEBE3] motion-reduce:animate-none" style={{ width: `${88 - i * 18}%` }} />
        ))}
      </div>
    );
  }
  const lines = turns(data.segments);
  const a = data.analysis;
  const jump = (sec: number) => {
    let idx = 0;
    lines.forEach((t, i) => {
      if (t.start <= sec + 0.5) idx = i;
    });
    const el = document.getElementById(`${id}-line-${idx}`);
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    setLit(idx);
  };

  return (
    <div className="flex flex-col gap-5">
      {scored && <Scores analysis={a} onJump={jump} />}
      <Moments title="Did well" items={a.did_well ?? []} onJump={jump} />
      <Moments title="Change" items={a.change ?? []} onJump={jump} />
      <Moments title="Claims" items={a.claims ?? []} onJump={jump} tone="red" />
      <div>
        <div className={subhead}>Transcript</div>
        {lines.length === 0 ? (
          <p className="text-[14px] text-[#5B6560]">No transcript kept for this recording.</p>
        ) : (
          <ol className="flex flex-col gap-1">
            {lines.map((t, i) => (
              <li
                key={i}
                id={`${id}-line-${i}`}
                className={`-mx-2 grid scroll-mt-24 grid-cols-[44px_1fr] gap-x-3 rounded-md px-2 py-1 text-[14.5px] leading-relaxed transition-colors duration-500 motion-reduce:transition-none ${lit === i ? "bg-[#ECEAE1]" : ""}`}
              >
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
        )}
      </div>
    </div>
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
          <CallDetail id={call.id} scored={call.kind !== "voice_note" && call.outcome !== "not_a_call"} />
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
