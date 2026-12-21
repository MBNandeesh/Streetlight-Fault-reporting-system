begin;

-- Do not expose the admin allow-list. SECURITY INVOKER can determine only
-- whether the current authenticated user has their own allow-list row.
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
  select exists (
    select 1 from public.admin_users where user_id = (select auth.uid())
  );
$is_admin$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

revoke all on function public.nearby_open_reports(double precision, double precision, integer) from public;
grant execute on function public.nearby_open_reports(double precision, double precision, integer)
  to anon, authenticated;

-- Expand the server-side AI category contract while preserving existing rows.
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

create index if not exists photo_fingerprints_sha256_idx
  on public.photo_fingerprints(photo_sha256);
create index if not exists photo_fingerprints_created_idx
  on public.photo_fingerprints(created_at desc);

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

create index if not exists photo_capture_sessions_expiry_idx
  on public.photo_capture_sessions(expires_at);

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
  if not public.is_admin() then
    raise exception 'not authorized';
  end if;
  if p_review_state not in ('approved', 'rejected') then
    raise exception 'invalid review state';
  end if;
  if p_review_note is not null and char_length(p_review_note) > 500 then
    raise exception 'review note too long';
  end if;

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

commit;
