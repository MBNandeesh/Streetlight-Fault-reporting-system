-- ============================================================
-- Streetlight Fault Reporting System - Supabase setup
-- Run this whole file once in: Supabase Dashboard -> SQL Editor
-- It is safe to re-run.
--
-- Citizens never write to this database directly. The verify-and-submit
-- Edge Function (supabase/functions/verify-and-submit) screens the photo with
-- Gemini and only then stores the file and inserts the row using the
-- service-role key. This file therefore grants no INSERT to anon and no
-- storage upload policy, which is the secure configuration.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Complaints table
-- ------------------------------------------------------------
create table if not exists public.complaints (
  tracking_id text primary key,
  description text not null check (char_length(description) between 5 and 500),
  -- The photo is stored as an object path, never as a URL. No host is recorded,
  -- so a caller cannot point a complaint at another site, and the path is tied
  -- to this row's own tracking id (constraint added below).
  photo_path  text not null,
  latitude    double precision not null check (latitude between -90 and 90),
  longitude   double precision not null check (longitude between -180 and 180),
  status      text not null default 'submitted'
              check (status in ('submitted', 'verified', 'assigned', 'resolved', 'rejected')),
  admin_note  text check (char_length(admin_note) <= 500),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Duplicate handling. duplicate_warning records that the citizen was told a
-- nearby complaint was already open when they submitted (advisory only, set by
-- the app). duplicate_decision is the administrator's verdict and can only be
-- set by an admin: the insert policy below forces it to stay NULL on creation.
alter table public.complaints
  add column if not exists duplicate_warning boolean not null default false;

alter table public.complaints
  add column if not exists duplicate_decision text
  check (duplicate_decision in ('separate', 'duplicate', 'grouped'));

-- What the AI photo screening saw when the report was submitted. This is
-- recorded for the admin to read; it is never proof that the lamp is faulty.
alter table public.complaints add column if not exists ai_category text;
alter table public.complaints add column if not exists ai_confidence numeric(4, 3);
alter table public.complaints add column if not exists ai_reason text;

-- Photos are split across two buckets: legacy rows keep the default, rows
-- created by the Edge Function point at the verified bucket, which has no
-- anonymous upload policy.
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

-- A table created by an older version of this file still has photo_url and no
-- photo_path. Add and backfill the new column; existing data is kept, only the
-- new column is filled in.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'complaints'
      and column_name = 'photo_path'
  ) then
    alter table public.complaints add column photo_path text;
  end if;
end $$;

update public.complaints
   set photo_path = 'reports/' || tracking_id || '.jpg'
 where photo_path is null;

alter table public.complaints alter column photo_path set not null;

-- The stored object must be the one the app uploads for this complaint:
-- reports/ plus the row's own tracking id. This replaces any URL parsing.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'complaints_photo_path_matches_id'
      and conrelid = 'public.complaints'::regclass
  ) then
    alter table public.complaints
      add constraint complaints_photo_path_matches_id
      check (photo_path = 'reports/' || tracking_id || '.jpg');
  end if;
end $$;

-- Older installs required photo_url. Nothing reads it any more, so relax the
-- NOT NULL instead of dropping the column (dropping would lose data).
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'complaints'
      and column_name = 'photo_url'
  ) then
    alter table public.complaints alter column photo_url drop not null;
  end if;
end $$;

-- The tracking id is the citizen's only key to their own report, so it must
-- always be the unguessable SL-XXXXXX shape. This also rejects sequential or
-- hand-written ids such as SL-000001.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'complaints_tracking_id_format'
      and conrelid = 'public.complaints'::regclass
  ) then
    alter table public.complaints
      add constraint complaints_tracking_id_format
      check (tracking_id ~ '^SL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$');
  end if;
end $$;

create index if not exists complaints_created_at_idx on public.complaints (created_at desc);
create index if not exists complaints_status_idx     on public.complaints (status);

alter table public.complaints enable row level security;

-- ------------------------------------------------------------
-- 2. Admin allow-list
--    A user only counts as admin if their auth user id is in
--    this table. The table has RLS and NO policies, so it can
--    only be read through the is_admin() function below.
-- ------------------------------------------------------------
create table if not exists public.admin_users (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  email      text,
  created_at timestamptz not null default now()
);

alter table public.admin_users enable row level security;

-- Admin membership is self-readable only. This lets is_admin() run
-- as SECURITY INVOKER without exposing the allow-list to other users.
revoke all on table public.admin_users from anon, authenticated;
grant select on table public.admin_users to authenticated;
drop policy if exists "users can read own admin membership" on public.admin_users;
create policy "users can read own admin membership"
  on public.admin_users for select
  to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.is_admin()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $is_admin$
  select exists(
    select 1 from public.admin_users where user_id = (select auth.uid())
  );
$is_admin$;

revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- ------------------------------------------------------------
-- 2b. Server-side submission state
--     Both tables have RLS enabled and NO policies, so only the
--     service role inside the Edge Function can read or write them.
-- ------------------------------------------------------------

-- A photo that Gemini accepted, bound to the exact bytes it saw. The upload
-- and create steps refuse to run without a live row here, so a caller cannot
-- store a photo or create a complaint that was never screened.
create table if not exists public.photo_approvals (
  tracking_id  text primary key
               check (tracking_id ~ '^SL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$'),
  photo_sha256 text not null,
  category     text not null
               check (category in ('outdoor_streetlight', 'indoor_light', 'unrelated', 'unclear')),
  confidence   numeric(4, 3) not null check (confidence >= 0 and confidence <= 1),
  reason       text not null,
  uploaded     boolean not null default false,
  expires_at   timestamptz not null default (now() + interval '15 minutes'),
  created_at   timestamptz not null default now()
);

alter table public.photo_approvals drop constraint if exists photo_approvals_category_check;
alter table public.photo_approvals
  add constraint photo_approvals_category_check
  check (category in (
    'outdoor_streetlight', 'indoor_light', 'unrelated', 'screenshot',
    'screen_photo', 'printed_photo', 'blurry_insufficient', 'unclear'
  ));
alter table public.photo_approvals
  add column if not exists ai_decision text not null default 'ACCEPT'
  check (ai_decision in ('ACCEPT', 'REJECT', 'MANUAL_REVIEW'));
alter table public.photo_approvals
  add column if not exists suspicious_signals text[] not null default '{}';
alter table public.photo_approvals
  add column if not exists requires_manual_review boolean not null default false;
alter table public.photo_approvals
  add column if not exists perceptual_hash text;
alter table public.photo_approvals
  add column if not exists perceptual_algorithm text;
alter table public.photo_approvals
  add column if not exists capture_session_id text;
alter table public.photo_approvals
  add column if not exists duplicate_image_warning boolean not null default false;
alter table public.photo_approvals
  add column if not exists duplicate_match_tracking_id text;
alter table public.photo_approvals
  add column if not exists capture_session_id text;

alter table public.photo_approvals enable row level security;
revoke all on table public.photo_approvals from anon, authenticated;
grant all on table public.photo_approvals to service_role;

create index if not exists photo_approvals_created_at_idx
  on public.photo_approvals (created_at desc);
create index if not exists photo_approvals_expires_at_idx
  on public.photo_approvals (expires_at);

-- Counts photo checks per hashed caller IP. The address itself is never stored.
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
create index if not exists submission_throttle_created_at_idx
  on public.submission_throttle (created_at);

-- Atomic rate-limit claim: count + global cap + bounded retention delete +
-- insert in one transaction under an advisory lock, so concurrent requests
-- cannot both pass the limit check.
create or replace function public.claim_verify_slot(
  p_ip_hash               text,
  p_limit                 integer default 8,
  p_window_seconds        integer default 600,
  p_global_limit          integer default 120,
  p_global_window_seconds integer default 3600,
  p_retention_hours       integer default 24,
  p_cleanup_batch         integer default 500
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

  perform pg_advisory_xact_lock(hashtext('streetlight:verify_slot'));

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

-- Bounded cleanup of expired approvals, safe to call on a schedule.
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

-- Bounded cleanup of the rate-limit log, for a scheduler.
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
-- 3. Row level security policies on complaints
-- ------------------------------------------------------------

-- There is deliberately NO insert policy for citizens. Complaints are
-- created only by the verify-and-submit Edge Function, which runs with the
-- service-role key after the photo has been screened. A direct POST to the
-- REST API with the anon/publishable key is refused by RLS, and the INSERT
-- grant is revoked as well, so "accepted: true" cannot be forced from the
-- browser.
drop policy if exists "citizens can submit complaints" on public.complaints;
revoke insert on table public.complaints from anon, authenticated;

-- The Edge Function writes with the service-role key. Grant exactly what it
-- uses rather than depending on platform default privileges.
grant usage on schema public to service_role;
grant select, insert on table public.complaints to service_role;

-- Only admins can read the full list.
drop policy if exists "admins can read complaints" on public.complaints;
create policy "admins can read complaints"
  on public.complaints for select
  to authenticated
  using (public.is_admin());

-- Only admins can update status / notes.
drop policy if exists "admins can update complaints" on public.complaints;
create policy "admins can update complaints"
  on public.complaints for update
  to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- ------------------------------------------------------------
-- 4. Keep updated_at current
-- ------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists complaints_touch_updated_at on public.complaints;
create trigger complaints_touch_updated_at
  before update on public.complaints
  for each row execute function public.touch_updated_at();

-- ------------------------------------------------------------
-- 5. Public tracking lookup
--    Citizens have no SELECT permission on the table. They can
--    only look up a single complaint if they know its tracking
--    id, which is unguessable (SL-XXXXXX).
-- ------------------------------------------------------------
-- The return columns changed again (photo_bucket added), so the function is
-- replaced rather than altered. No table data is involved.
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

revoke all on function public.track_complaint(text) from public;
grant execute on function public.track_complaint(text) to anon, authenticated;

-- ------------------------------------------------------------
-- 5b. Duplicate pre-check
--     Citizens cannot read the complaints table, so this function
--     answers one question only: "is anything still open within
--     N metres?" It returns a count, the distance of the nearest
--     match and that match's status. No ids, text or photos, so it
--     cannot be used to enumerate other people's reports.
-- ------------------------------------------------------------
create or replace function public.nearby_open_reports(
  p_latitude    double precision,
  p_longitude   double precision,
  p_radius_m    integer default 50
)
returns table (open_count integer, nearest_m integer, nearest_status text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  -- Reject nonsense instead of silently returning "nothing nearby", which
  -- would read as "no duplicate here" to the caller.
  if p_latitude is null or p_longitude is null
     or p_latitude < -90 or p_latitude > 90
     or p_longitude < -180 or p_longitude > 180 then
    raise exception 'Invalid coordinates'
      using errcode = '22023';
  end if;

  -- The radius is capped so this cannot be used to count every open report
  -- in the city from a single call.
  if p_radius_m is null or p_radius_m < 1 or p_radius_m > 500 then
    raise exception 'Radius must be between 1 and 500 metres'
      using errcode = '22023';
  end if;

  return query
  with matches as (
    select c.status,
           (6371000 * 2 * asin(sqrt(
             power(sin(radians(c.latitude - p_latitude) / 2), 2)
             + cos(radians(p_latitude)) * cos(radians(c.latitude))
               * power(sin(radians(c.longitude - p_longitude) / 2), 2)
           ))) as distance_m
    from public.complaints c
    where c.status not in ('resolved', 'rejected')
  )
  select count(*)::integer,
         min(m.distance_m)::integer,
         (array_agg(m.status order by m.distance_m))[1]
  from matches m
  where m.distance_m <= p_radius_m;
end;
$$;

revoke all on function public.nearby_open_reports(double precision, double precision, integer) from public;
grant execute on function public.nearby_open_reports(double precision, double precision, integer)
  to anon, authenticated;

-- ------------------------------------------------------------
-- 6. Storage bucket for report photographs
--    Public read (so photos render in the app), but anyone can
--    only upload into the "reports/" folder.
-- ------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'streetlight-photos',
  'streetlight-photos',
  true,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set public = true;

-- The bucket written by the Edge Function. Public READ so the UI renders
-- photos without signed URLs; NO insert policy for anon or authenticated, so
-- the only writer is the service role inside the function. A photo planted in
-- the legacy bucket therefore cannot become a complaint's evidence.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'streetlight-photos-verified',
  'streetlight-photos-verified',
  true,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set public = true;

-- No upload policy on either bucket: citizens upload nothing. Only the Edge
-- Function stores photos, with the service-role key, and only at
-- reports/SL-XXXXXX.jpg for a photo it has already accepted. Public READ stays
-- on so the app can render them without signed URLs.
drop policy if exists "anyone can upload a report photo" on storage.objects;

-- ------------------------------------------------------------
-- 7. Create the first admin
--    Step 1: Authentication -> Users -> "Add user"
--            (use "Create new user", e.g. admin@yourcollege.edu)
--    Step 2: uncomment the statement below, set the email, run it.
-- ------------------------------------------------------------
-- insert into public.admin_users (user_id, email)
-- select id, email from auth.users where email = 'admin@yourcollege.edu'
-- on conflict (user_id) do nothing;

-- ------------------------------------------------------------
-- Phase C — expanded AI review and server-side duplicate state
-- ------------------------------------------------------------

alter table public.photo_approvals drop constraint if exists photo_approvals_category_check;
alter table public.photo_approvals
  add constraint photo_approvals_category_check
  check (category in (
    'outdoor_streetlight', 'indoor_light', 'unrelated', 'screenshot',
    'screen_photo', 'printed_photo', 'blurry_insufficient', 'unclear'
  ));

alter table public.photo_approvals
  add column if not exists ai_decision text not null default 'ACCEPT'
  check (ai_decision in ('ACCEPT', 'REJECT', 'MANUAL_REVIEW'));
alter table public.photo_approvals
  add column if not exists suspicious_signals text[] not null default '{}';
alter table public.photo_approvals
  add column if not exists requires_manual_review boolean not null default false;

alter table public.complaints
  add column if not exists review_state text not null default 'not_required'
  check (review_state in ('not_required', 'pending', 'approved', 'rejected'));
alter table public.complaints
  add column if not exists review_reasons text[] not null default '{}';
alter table public.complaints
  add column if not exists reviewed_by uuid references auth.users(id);
alter table public.complaints
  add column if not exists reviewed_at timestamptz;
alter table public.complaints
  add column if not exists photo_source text not null default 'gallery'
  check (photo_source in ('camera', 'gallery'));
alter table public.complaints
  add column if not exists photo_server_submitted_at timestamptz;
alter table public.complaints
  add column if not exists review_note text;
alter table public.complaints
  add column if not exists ai_suspicious_signals text[] not null default '{}';
alter table public.complaints
  add column if not exists ai_decision text;
alter table public.complaints
  add column if not exists duplicate_image_warning boolean not null default false;
alter table public.complaints
  add column if not exists duplicate_match_tracking_id text;

create table if not exists public.photo_fingerprints (
  id bigserial primary key,
  tracking_id text not null,
  photo_sha256 text not null,
  perceptual_hash text,
  perceptual_algorithm text,
  created_at timestamptz not null default now(),
  unique(tracking_id)
);

create table if not exists public.photo_fingerprints_orphans (
  id bigserial primary key,
  original_id bigint not null,
  tracking_id text not null,
  photo_sha256 text not null,
  perceptual_hash text,
  perceptual_algorithm text,
  original_created_at timestamptz,
  quarantined_at timestamptz not null default now()
);
alter table public.photo_fingerprints_orphans enable row level security;
revoke all on table public.photo_fingerprints_orphans from anon, authenticated;
grant all on table public.photo_fingerprints_orphans to service_role;
grant usage, select on sequence public.photo_fingerprints_orphans_id_seq to service_role;

do $$
begin
  insert into public.photo_fingerprints_orphans (
    original_id, tracking_id, photo_sha256, perceptual_hash,
    perceptual_algorithm, original_created_at
  )
  select pf.id, pf.tracking_id, pf.photo_sha256, pf.perceptual_hash,
         pf.perceptual_algorithm, pf.created_at
    from public.photo_fingerprints pf
    left join public.complaints c on c.tracking_id = pf.tracking_id
   where c.tracking_id is null;

  delete from public.photo_fingerprints pf
   using public.photo_fingerprints_orphans o
   where pf.id = o.original_id;

  if not exists (
    select 1
      from pg_constraint
     where conname = 'photo_fingerprints_tracking_id_fkey'
       and conrelid = 'public.photo_fingerprints'::regclass
  ) then
    alter table public.photo_fingerprints
      add constraint photo_fingerprints_tracking_id_fkey
      foreign key (tracking_id)
      references public.complaints(tracking_id)
      on delete cascade;
  end if;
end $$;

alter table public.photo_fingerprints enable row level security;
revoke all on table public.photo_fingerprints from anon, authenticated;
grant all on table public.photo_fingerprints to service_role;
grant usage, select on sequence public.photo_fingerprints_id_seq to service_role;
create index if not exists photo_fingerprints_sha256_idx on public.photo_fingerprints(photo_sha256);
create index if not exists photo_fingerprints_created_idx on public.photo_fingerprints(created_at desc);

create table if not exists public.photo_capture_sessions (
  session_id text primary key,
  photo_sha256 text,
  source text not null check (source in ('camera', 'gallery')),
  used boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.photo_capture_sessions enable row level security;
revoke all on table public.photo_capture_sessions from anon, authenticated;
grant all on table public.photo_capture_sessions to service_role;
create index if not exists photo_capture_sessions_expiry_idx on public.photo_capture_sessions(expires_at);

drop function if exists public.track_complaint(text);
create function public.track_complaint(p_tracking_id text)
returns table (
  tracking_id text,
  description text,
  photo_path text,
  photo_bucket text,
  latitude double precision,
  longitude double precision,
  status text,
  admin_note text,
  created_at timestamptz,
  updated_at timestamptz,
  review_state text,
  photo_source text
)
language sql
stable
security definer
set search_path = ''
as $$
  select c.tracking_id, c.description, c.photo_path, c.photo_bucket,
         c.latitude, c.longitude, c.status, c.admin_note, c.created_at, c.updated_at,
         c.review_state, c.photo_source
  from public.complaints c
  where c.tracking_id = upper(trim(p_tracking_id))
  limit 1;
$$;
revoke all on function public.track_complaint(text) from public;
grant execute on function public.track_complaint(text) to anon, authenticated;

drop function if exists public.set_complaint_review(text, text, text[]);
drop function if exists public.set_complaint_review(text, text, text[], text);
create or replace function public.set_complaint_review(
  p_tracking_id text,
  p_review_state text,
  p_review_reasons text[] default '{}',
  p_review_note text default null
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'not authorized'; end if;
  if p_review_state not in ('approved', 'rejected') then raise exception 'invalid review state'; end if;
  if p_review_note is not null and char_length(p_review_note) > 500 then raise exception 'review note too long'; end if;
  update public.complaints
     set review_state = p_review_state,
         review_reasons = coalesce(p_review_reasons, '{}'),
         review_note = nullif(trim(p_review_note), ''),
         reviewed_by = auth.uid(),
         reviewed_at = now()
   where tracking_id = p_tracking_id
     and review_state = 'pending';
end;
$$;
revoke all on function public.set_complaint_review(text, text, text[], text) from public, anon;
grant execute on function public.set_complaint_review(text, text, text[], text) to authenticated;
