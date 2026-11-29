-- ============================================================
-- PHASE B — security cutover (race-safe)
--
-- Run this immediately after the verified frontend has produced at least one
-- real AI-screened complaint. Do not leave the legacy anonymous bypass open
-- for hours "to let sessions drain": every open window is a window in which a
-- citizen can plant an unverified photo.
--
-- Why this file is not in supabase/migrations/: `supabase db push` applies the
-- whole folder, which would close the old path in the same command that
-- prepares the new one.
--
-- LOCKING
--   * LOCK TABLE public.complaints IN EXCLUSIVE MODE
--       blocks INSERT/UPDATE/DELETE (ROW EXCLUSIVE) but still allows plain
--       SELECT (ACCESS SHARE), so the admin list and citizen tracking keep
--       reading while the cutover runs.
--   * LOCK TABLE storage.objects IN ACCESS EXCLUSIVE MODE
--       needed anyway by DROP POLICY (which takes ACCESS EXCLUSIVE); taking it
--       up front avoids a lock upgrade that could deadlock against an upload.
--   * Both locks are held until COMMIT and are always acquired in the same
--     order (complaints, then storage.objects) to avoid deadlocks.
--   * lock_timeout means a stuck lock aborts the transaction cleanly instead
--     of queueing writers indefinitely; nothing is half-applied.
--
-- The gate query runs while those locks are held, so no legacy submission can
-- commit between the check and the policy drop.
-- ============================================================

begin;

-- Do not queue uploads/inserts behind us for long. Both statements are cheap:
-- the gate uses complaints_created_at_idx, and the drops are catalog updates.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- ------------------------------------------------------------
-- 0. Preflight: report stray browser-writable policies by name
--    Runs before the locks so a configuration problem aborts without blocking
--    anyone. Whatever this misses is caught by the post-conditions in step 4,
--    which run while the locks are held.
-- ------------------------------------------------------------
do $$
declare
  v_list text;
begin
  select string_agg(format('%s (cmd=%s, roles=%s)', policyname, cmd, roles::text), '; ')
    into v_list
    from pg_policies
   where schemaname = 'public'
     and tablename = 'complaints'
     and cmd in ('INSERT', 'ALL')
     and roles && array['anon', 'authenticated', 'public']::name[]
     and policyname <> 'citizens can submit complaints';

  if v_list is not null then
    raise exception
      'Phase B aborted: browser roles can still insert complaints through: %. Drop or scope those policies, then rerun.',
      v_list;
  end if;

  select string_agg(format('%s (cmd=%s, roles=%s)', policyname, cmd, roles::text), '; ')
    into v_list
    from pg_policies
   where schemaname = 'storage'
     and tablename = 'objects'
     and cmd in ('INSERT', 'ALL')
     and roles && array['anon', 'authenticated', 'public']::name[]
     and policyname <> 'anyone can upload a report photo';

  if v_list is not null then
    raise exception
      'Phase B aborted: browser roles can still upload through: %. Drop or scope those policies, then rerun.',
      v_list;
  end if;
end $$;

lock table public.complaints in exclusive mode;
lock table storage.objects in access exclusive mode;

-- ------------------------------------------------------------
-- 1. Gate: no legacy (unscreened) submission may be arriving
-- ------------------------------------------------------------
do $$
declare
  v_legacy integer;
begin
  select count(*) into v_legacy
    from public.complaints
   where ai_category is null
     and created_at > now() - interval '30 minutes';

  if v_legacy > 0 then
    raise exception
      'Phase B aborted: % complaint(s) in the last 30 minutes were created without AI screening. Verify the new workflow, wait for the old bundle to be replaced, and retry.',
      v_legacy;
  end if;
end $$;

-- ------------------------------------------------------------
-- 2. Remove the old citizen INSERT privilege and policy
-- ------------------------------------------------------------
drop policy if exists "citizens can submit complaints" on public.complaints;
revoke insert on table public.complaints from anon, authenticated;

-- ------------------------------------------------------------
-- 3. Remove the anonymous legacy upload policy
--    Public READ stays on, so old photos still render.
-- ------------------------------------------------------------
drop policy if exists "anyone can upload a report photo" on storage.objects;

-- ------------------------------------------------------------
-- 4. Post-conditions, checked inside the same transaction
-- ------------------------------------------------------------
do $$
declare
  v_list text;
begin
  -- (a) Complaints: no INSERT path may remain for a browser role. cmd = 'ALL'
  --     policies are included: they grant INSERT as well.
  select string_agg(format('%s (cmd=%s, roles=%s)', policyname, cmd, roles::text), '; ')
    into v_list
    from pg_policies
   where schemaname = 'public'
     and tablename = 'complaints'
     and cmd in ('INSERT', 'ALL')
     and roles && array['anon', 'authenticated', 'public']::name[];

  if v_list is not null then
    raise exception 'Cutover incomplete: browser roles can still insert complaints via: %', v_list;
  end if;

  if has_table_privilege('anon', 'public.complaints', 'INSERT')
     or has_table_privilege('authenticated', 'public.complaints', 'INSERT') then
    raise exception 'Cutover incomplete: INSERT on public.complaints is still granted to a browser role';
  end if;

  -- (b) Storage: judged by who may write, not by what the policy text mentions.
  --     A dashboard policy with `with check (true)` names no bucket and would
  --     otherwise survive this cutover.
  select string_agg(format('%s (cmd=%s, roles=%s)', policyname, cmd, roles::text), '; ')
    into v_list
    from pg_policies
   where schemaname = 'storage'
     and tablename = 'objects'
     and cmd in ('INSERT', 'ALL')
     and roles && array['anon', 'authenticated', 'public']::name[];

  if v_list is not null then
    raise exception 'Cutover incomplete: storage.objects still lets a browser role write via: %', v_list;
  end if;

  -- (c) The verified bucket must exist and stay publicly readable.
  if not exists (
    select 1 from storage.buckets
     where id = 'streetlight-photos-verified' and public
  ) then
    raise exception 'Cutover incomplete: the verified bucket is missing or not public-read';
  end if;
end $$;

commit;

-- ============================================================
-- Preserved by this migration (checked deliberately):
--   * public.track_complaint(text)          — citizen tracking (now returns photo_bucket)
--   * public.nearby_open_reports(...)       — duplicate pre-check
--   * admin SELECT/UPDATE policies          — admin list and status updates
--   * public.admin_users + is_admin()       — admin allow-list
--   * public read on both photo buckets     — old and new photos still render
--   * every existing complaint row and photo object
-- ============================================================

-- ============================================================
-- ROLLBACK (restores the pre-cutover browser path; no data is lost)
--
-- begin;
--   set local lock_timeout = '5s';
--   grant insert on table public.complaints to anon, authenticated;
--   create policy "citizens can submit complaints"
--     on public.complaints for insert
--     to anon, authenticated
--     with check (
--       status = 'submitted'
--       and admin_note is null
--       and duplicate_decision is null
--       and photo_bucket = 'streetlight-photos'
--       and created_at between now() - interval '5 seconds' and now()
--       and updated_at between now() - interval '5 seconds' and now()
--     );
--   create policy "anyone can upload a report photo"
--     on storage.objects for insert
--     to anon, authenticated
--     with check (
--       bucket_id = 'streetlight-photos'
--       and name ~ '^reports/SL-[2-9A-HJ-NP-Z]{6}\.jpg$'
--     );
-- commit;
--
-- Reverting the whole feature also needs:
--   supabase functions delete verify-and-submit
-- ============================================================
