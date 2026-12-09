-- ---------------------------------------------------------------------------
-- 0013 · call recordings (2026-12-09). Additive only, idempotent.
--
-- nb_visit_recordings becomes the one table for every recording of a client
-- conversation: the app's own visit audio (source 'app') and the Pocket
-- recorder's calls and meetings (source 'pocket', filed from the Mac by
-- bridges/calls/file_clientos.py). One table, not a second one, so a later
-- scoring pass reads one place.
--
--   external_id   the Pocket recording id; the filer upserts on it, so a
--                 replayed outbox file changes nothing.
--   account_id    the account the recording is filed on. Null = unmatched,
--                 listed on /calls until it is assigned.
--   rep_id        the nb_users row whose recording it is. Every read is
--                 scoped to the signed-in rep, so one rep never sees the
--                 other's calls.
--   started_at    when recording began (Pocket's recorded_at); ended_at is
--                 started_at + duration_s.
--   segments      [{start, end, text, speaker: 'rep'|'other'}], read only
--                 when one transcript is opened, never in a list.
--   analysis      score.py's read: {scores, overall, coaching, follow_ups,
--                 products, talk_ratio_rep, counterpart}.
--   match_method  how account_id was chosen: 'sdr_call' (a call result
--                 logged from the SDR widget during the recording),
--                 'business_name' (the name said on the call, one clear hit
--                 in the rep's book), 'manual' (assigned on /calls), 'none'.
--   activity_id   the SDR call-result activity it matched, when it did.
--
-- audio_path is nullable now: Pocket audio stays on the Mac and is purged
-- after 14 days (bridges/meetings/CONSENT.md).
--
-- BOUND (root P9, "bound every append"):
--   - per row: segments <= 400 KB (about four hours of talk), analysis
--     <= 32 KB, summary <= 2000 characters.
--   - transcripts age out: nb_call_recordings_prune() empties segments on
--     recordings older than 400 days; summary and analysis stay (about 1 KB
--     a row). The filer calls it after each filing run, never on a quiet run.
--   - hard ceiling: the insert trigger refuses the 20,001st Pocket row.
-- ---------------------------------------------------------------------------

alter table public.nb_visit_recordings alter column audio_path drop not null;

alter table public.nb_visit_recordings
  add column if not exists source       text not null default 'app',
  add column if not exists external_id  text,
  add column if not exists account_id   text,
  add column if not exists rep_id       text,
  add column if not exists kind         text,
  add column if not exists outcome      text,
  add column if not exists duration_s   integer,
  add column if not exists language     text,
  add column if not exists summary      text,
  add column if not exists segments     jsonb,
  add column if not exists analysis     jsonb,
  add column if not exists match_method text,
  add column if not exists activity_id  bigint,
  add column if not exists updated_at   timestamptz not null default now();

do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_external_id_key unique (external_id);
exception when duplicate_object or duplicate_table then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_account_id_fkey
    foreign key (account_id) references public.nb_accounts(id) on delete set null;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_rep_id_fkey
    foreign key (rep_id) references public.nb_users(id) on delete restrict;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_activity_id_fkey
    foreign key (activity_id) references public.nb_activities(id) on delete set null;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_source_known
    check (source in ('app', 'pocket'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_kind_known
    check (kind is null or kind in ('phone_call', 'in_person', 'voice_note', 'other'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_language_known
    check (language is null or language in ('en', 'es', 'mixed'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_match_known
    check (match_method is null or match_method in ('sdr_call', 'business_name', 'manual', 'none'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_pocket_complete
    check (source <> 'pocket' or (external_id is not null and rep_id is not null and started_at is not null));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.nb_visit_recordings add constraint nb_visit_recordings_sizes
    check (coalesce(pg_column_size(segments), 0) <= 400000
       and coalesce(pg_column_size(analysis), 0) <= 32000
       and coalesce(length(summary), 0) <= 2000);
exception when duplicate_object then null; end $$;

-- The Calls card: one account's recordings, newest first.
create index if not exists nb_visit_recordings_account_idx
  on public.nb_visit_recordings (account_id, started_at desc) where account_id is not null;
-- The unmatched list: one rep's recordings with no account.
create index if not exists nb_visit_recordings_unmatched_idx
  on public.nb_visit_recordings (rep_id, started_at desc) where account_id is null;
create index if not exists nb_visit_recordings_activity_id_fk_idx
  on public.nb_visit_recordings (activity_id) where activity_id is not null;

create or replace function public.nb_visit_recordings_touch()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists nb_visit_recordings_touch on public.nb_visit_recordings;
create trigger nb_visit_recordings_touch before update on public.nb_visit_recordings
  for each row execute function public.nb_visit_recordings_touch();

create or replace function public.nb_visit_recordings_bound()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.source = 'pocket'
     and (select count(*) from public.nb_visit_recordings where source = 'pocket') >= 20000 then
    raise exception 'nb_visit_recordings holds 20000 Pocket recordings; prune before filing more.'
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists nb_visit_recordings_bound on public.nb_visit_recordings;
create trigger nb_visit_recordings_bound before insert on public.nb_visit_recordings
  for each row execute function public.nb_visit_recordings_bound();

-- Transcripts age out after 400 days; the summary and the scores stay.
-- Returns how many rows it emptied, so the caller can log it.
create or replace function public.nb_call_recordings_prune()
returns integer language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  update public.nb_visit_recordings
     set segments = null
   where segments is not null
     and started_at < now() - interval '400 days';
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.nb_call_recordings_prune() from public, anon, authenticated;
grant execute on function public.nb_call_recordings_prune() to service_role;
