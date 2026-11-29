-- ============================================================
-- PHASE A — backward-compatible preparation for AI photo verification
--
-- Safe to run while the current (browser-submitting) app is live:
--   * adds nullable columns to complaints
--   * creates photo_approvals and submission_throttle (service role only)
--   * adds the indexes and the two SQL functions the Edge Function calls
--   * does NOT touch the existing citizen INSERT policy or the storage
--     upload policy, so the deployed frontend keeps working
--
-- Phase B (the lockdown) lives in supabase/cutover/ and is applied only after
-- the new frontend is serving real submissions.
-- ============================================================

begin;

-- ------------------------------------------------------------
-- 1. AI audit columns (nullable: existing rows are untouched)
-- ------------------------------------------------------------
alter table public.complaints add column if not exists ai_category text;
alter table public.complaints add column if not exists ai_confidence numeric(4, 3);
alter table public.complaints add column if not exists ai_reason text;

-- Which bucket holds this complaint's photo. Legacy rows keep the default, so
-- they keep resolving to the old bucket; verified rows point at the private-
-- write bucket that only the Edge Function can fill.
alter table public.complaints
  add column if not exists photo_bucket text not null default 'streetlight-photos';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'complaints_photo_bucket_allowed'
      and conrelid = 'public.complaints'::regclass
  ) then
    alter table public.complaints
      add constraint complaints_photo_bucket_allowed
      check (photo_bucket in ('streetlight-photos', 'streetlight-photos-verified'));
  end if;
end $$;

-- ------------------------------------------------------------
-- 2. Short-lived approval written by the verify step
--    RLS on, no policies: only the service role can read or write it,
--    so a citizen cannot forge an approval or mark one uploaded.
-- ------------------------------------------------------------
create table if not exists public.photo_approvals (
  tracking_id  text primary key
               check (tracking_id ~ '^SL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$'),
  -- Binds the approval to the exact bytes the model saw.
  photo_sha256 text not null,
  category     text not null
               check (category in ('outdoor_streetlight', 'indoor_light', 'unrelated', 'unclear')),
  confidence   numeric(4, 3) not null check (confidence >= 0 and confidence <= 1),
  reason       text not null,
  uploaded     boolean not null default false,
  expires_at   timestamptz not null default (now() + interval '15 minutes'),
  created_at   timestamptz not null default now()
);

alter table public.photo_approvals enable row level security;
revoke all on table public.photo_approvals from anon, authenticated;
grant all on table public.photo_approvals to service_role;

create index if not exists photo_approvals_created_at_idx
  on public.photo_approvals (created_at desc);
-- Supports bounded cleanup of expired approvals.
create index if not exists photo_approvals_expires_at_idx
  on public.photo_approvals (expires_at);

-- ------------------------------------------------------------
-- 3. Abuse protection for the paid vision call
--    Stores a SHA-256 of the caller IP, never the address itself.
-- ------------------------------------------------------------
create table if not exists public.submission_throttle (
  id         bigserial primary key,
  ip_hash    text not null,
  action     text not null default 'verify',
  created_at timestamptz not null default now()
);

alter table public.submission_throttle enable row level security;
revoke all on table public.submission_throttle from anon, authenticated;
grant all on table public.submission_throttle to service_role;
grant usage, select on sequence public.submission_throttle_id_seq to service_role;

create index if not exists submission_throttle_lookup_idx
  on public.submission_throttle (ip_hash, action, created_at desc);
-- Supports the retention delete without a sequential scan.
create index if not exists submission_throttle_created_at_idx
  on public.submission_throttle (created_at);

-- ------------------------------------------------------------
-- 4. Atomic rate-limit claim
--    Counting, the global cap, the bounded retention delete and the insert
--    happen in one transaction under an advisory lock, so concurrent
--    requests cannot both read "under the limit" and then both insert.
--    Returns true when the request may proceed.
-- ------------------------------------------------------------
create or replace function public.claim_verify_slot(
  p_ip_hash              text,
  p_limit                integer default 8,
  p_window_seconds       integer default 600,
  p_global_limit         integer default 120,
  p_global_window_seconds integer default 3600,
  p_retention_hours      integer default 24,
  p_cleanup_batch        integer default 500
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_ip_count     integer;
  v_global_count integer;
begin
  if p_ip_hash is null or length(p_ip_hash) < 32 then
    return false;
  end if;

  -- Serialises simultaneous claims for this project.
  perform pg_advisory_xact_lock(hashtext('streetlight:verify_slot'));

  -- Bounded cleanup: never an unbounded scan or delete.
  with expired as (
    select t.id
      from public.submission_throttle t
     where t.created_at < now() - make_interval(hours => greatest(p_retention_hours, 1))
     order by t.created_at
     limit greatest(p_cleanup_batch, 0)
  )
  delete from public.submission_throttle t
   using expired e
   where t.id = e.id;

  select count(*) into v_ip_count
    from public.submission_throttle
   where ip_hash = p_ip_hash
     and action = 'verify'
     and created_at >= now() - make_interval(secs => greatest(p_window_seconds, 1));

  if v_ip_count >= greatest(p_limit, 1) then
    return false;
  end if;

  -- Second layer: project-wide spend cap, so one IP cannot be rotated
  -- through many addresses to run up an unbounded AI bill.
  select count(*) into v_global_count
    from public.submission_throttle
   where action = 'verify'
     and created_at >= now() - make_interval(secs => greatest(p_global_window_seconds, 1));

  if v_global_count >= greatest(p_global_limit, 1) then
    return false;
  end if;

  insert into public.submission_throttle (ip_hash, action)
  values (p_ip_hash, 'verify');

  return true;
end;
$$;

revoke all on function public.claim_verify_slot(
  text, integer, integer, integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.claim_verify_slot(
  text, integer, integer, integer, integer, integer, integer
) to service_role;

-- ------------------------------------------------------------
-- 5. Bounded cleanup of abandoned approvals
--    Only expired rows are removed, and only a batch at a time. The Edge
--    Function calls this opportunistically; a scheduled job can call the
--    same function (see supabase/cutover/README.md).
-- ------------------------------------------------------------
create or replace function public.purge_photo_approvals(
  p_batch integer default 500,
  p_grace_hours integer default 1
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  with expired as (
    select a.tracking_id
      from public.photo_approvals a
     where a.expires_at < now() - make_interval(hours => greatest(p_grace_hours, 0))
     order by a.expires_at
     limit greatest(p_batch, 0)
  )
  delete from public.photo_approvals a
   using expired e
   where a.tracking_id = e.tracking_id;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.purge_photo_approvals(integer, integer)
  from public, anon, authenticated;
grant execute on function public.purge_photo_approvals(integer, integer) to service_role;

-- ------------------------------------------------------------
-- 6. Bounded cleanup of the rate-limit log
--    Separate from claim_verify_slot so a scheduler can trim the table
--    without pretending to be a verification request.
-- ------------------------------------------------------------
create or replace function public.purge_submission_throttle(
  p_batch integer default 1000,
  p_retention_hours integer default 24
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  with expired as (
    select t.id
      from public.submission_throttle t
     where t.created_at < now() - make_interval(hours => greatest(p_retention_hours, 1))
     order by t.created_at
     limit greatest(p_batch, 0)
  )
  delete from public.submission_throttle t
   using expired e
   where t.id = e.id;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.purge_submission_throttle(integer, integer)
  from public, anon, authenticated;
grant execute on function public.purge_submission_throttle(integer, integer) to service_role;

-- ------------------------------------------------------------
-- 7. Verified-photo bucket
--    Public READ so the existing UI can render photos without signed URLs.
--    NO insert/update policy for anon or authenticated: only the Edge
--    Function (service role) writes here. This is what makes the legacy
--    bucket's pre-claim attack useless — a photo planted in
--    streetlight-photos is never the photo a new complaint points at.
-- ------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'streetlight-photos-verified',
  'streetlight-photos-verified',
  true,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set public = true;

-- Invariant: no upload policy may exist for the verified bucket.
-- The server-side key is the only writer, so any INSERT policy here would
-- reopen the pre-claim hole through a different door.
do $$
declare
  v_policy text;
begin
  select policyname into v_policy
    from pg_policies
   where schemaname = 'storage'
     and tablename = 'objects'
     and cmd = 'INSERT'
     and coalesce(with_check, '') like '%streetlight-photos-verified%'
   limit 1;

  if v_policy is not null then
    raise exception
      'Refusing to continue: storage.objects has an INSERT policy (%) for the verified bucket',
      v_policy;
  end if;
end $$;

-- ------------------------------------------------------------
-- 8. Tracking returns the bucket too, so old and new photos both resolve
-- ------------------------------------------------------------
drop function if exists public.track_complaint(text);

create function public.track_complaint(p_tracking_id text)
returns table (
  tracking_id text,
  description text,
  photo_path  text,
  photo_bucket text,
  latitude    double precision,
  longitude   double precision,
  status      text,
  admin_note  text,
  created_at  timestamptz,
  updated_at  timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select c.tracking_id, c.description, c.photo_path, c.photo_bucket,
         c.latitude, c.longitude, c.status, c.admin_note, c.created_at, c.updated_at
  from public.complaints c
  where c.tracking_id = upper(trim(p_tracking_id))
  limit 1;
$$;

grant execute on function public.track_complaint(text) to anon, authenticated;

-- ------------------------------------------------------------
-- 9. Server-side write path
--    The Edge Function authenticates with the service-role key. Grant exactly
--    what it uses instead of relying on the platform's default privileges,
--    which a fresh/self-hosted project may not have.
-- ------------------------------------------------------------
grant usage on schema public to service_role;
grant select, insert on table public.complaints to service_role;

commit;
