"use client";

/**
 * The unmatched list. Each row opens to its transcript and an account finder;
 * picking an account files the recording there (POST /api/calls/<id>), shows
 * the confirmation in place for a beat, then the row leaves the list. The
 * finder searches the rep's book locally, from the same cached read the
 * Search tab uses, so typing costs no request.
 */
import { useEffect, useMemo, useState } from "react";
import { apiFetch, getJson } from "../../../lib/core/api";
import { plainError } from "../../../lib/core/plain-error";
import { Card, SuccessNote, inputCls, labelCls } from "../../../lib/core/ui";
import type { CallRow } from "../../../lib/features/calls/dal";
import { CallItem } from "../../../lib/features/calls/ui";
import { searchAccountsAndPeople } from "../../../lib/features/search/account-search";
import { useBookPeople } from "../../../lib/features/search/use-book-people";

type BookAccount = { id: string; name: string; city: string | null; state: string | null; area: string | null };
type Book = { ok: boolean; results?: (BookAccount & { kind?: string })[] };

function useBookAccounts(): BookAccount[] {
  const [rows, setRows] = useState<BookAccount[]>([]);
  useEffect(() => {
    let live = true;
    getJson<Book>("/api/search/book")
      .then((j) => {
        if (live && j.ok) setRows((j.results ?? []).filter((r) => r.kind === "company"));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return rows;
}

function AssignBox({ call, onFiled }: { call: CallRow; onFiled: (id: string) => void }) {
  const accounts = useBookAccounts();
  const people = useBookPeople();
  const [query, setQuery] = useState(call.business ?? "");
  const [saving, setSaving] = useState<string | null>(null);
  const [filed, setFiled] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hits = useMemo(
    () => (query.trim().length < 2 ? [] : searchAccountsAndPeople(query, accounts, people, 6)),
    [query, accounts, people],
  );

  async function file(a: BookAccount) {
    setSaving(a.id);
    setError(null);
    try {
      const res = await apiFetch(`/api/calls/${encodeURIComponent(call.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ account_id: a.id }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !j.ok) throw new Error(j.error ?? "Could not file that recording.");
      setFiled(a.name);
      setTimeout(() => onFiled(call.id), 1000);
    } catch (e) {
      setError(plainError(e, "Could not file that recording. Try again."));
    } finally {
      setSaving(null);
    }
  }

  if (filed) return <SuccessNote title={`Filed on ${filed}`} />;
  return (
    <div className="flex flex-col">
      <label className={labelCls} htmlFor={`assign-${call.id}`}>
        File on account
      </label>
      <input
        id={`assign-${call.id}`}
        className={inputCls}
        placeholder="Store or person"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        autoComplete="off"
      />
      {hits.length > 0 && (
        <ul className="mt-2 overflow-hidden rounded-md border border-[#E2DFD5] bg-white">
          {hits.map(({ account: a, person }) => (
            <li key={a.id} className="border-b border-[#EDEBE3] last:border-b-0">
              <button
                type="button"
                disabled={saving !== null}
                onClick={() => file(a)}
                className="flex min-h-11 w-full items-baseline justify-between gap-3 px-3 py-2 text-left text-[14px] hover:bg-[#FAF9F5] transition-transform active:scale-[0.99] motion-reduce:transition-none motion-reduce:active:scale-100 disabled:opacity-50"
              >
                <span className="min-w-0">
                  <span className="font-medium text-[#14201B]">{a.name}</span>
                  {person && <span className="ml-2 text-[12.5px] text-[#8A928C]">{person}</span>}
                </span>
                <span className="shrink-0 text-[12.5px] text-[#8A928C]">{saving === a.id ? "Filing" : [a.city, a.state].filter(Boolean).join(", ")}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="mt-2 text-[13px] text-[#9A3B2E]">{error}</p>}
    </div>
  );
}

export function CallsClient() {
  const [calls, setCalls] = useState<CallRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    apiFetch("/api/calls?unmatched=1", { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { ok?: boolean; calls?: CallRow[] }) => {
        if (!alive) return;
        if (j.ok) setCalls(j.calls ?? []);
        else setFailed(true);
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  if (failed) return <Card className="text-[14px] text-[#5B6560]">No connection.</Card>;
  if (!calls) {
    return (
      <Card className="flex flex-col gap-3" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-10 animate-pulse rounded-md bg-[#EDEBE3] motion-reduce:animate-none" />
        ))}
      </Card>
    );
  }
  if (calls.length === 0) return <Card className="text-[14px] text-[#5B6560]">No unmatched calls.</Card>;
  return (
    <ul className="divide-y divide-[#EDEBE3] overflow-hidden rounded-lg border border-[#E2DFD5] bg-white">
      {calls.map((c) => (
        <CallItem key={c.id} call={c} title={c.business}>
          <AssignBox call={c} onFiled={(id) => setCalls((list) => (list ?? []).filter((x) => x.id !== id))} />
        </CallItem>
      ))}
    </ul>
  );
}
