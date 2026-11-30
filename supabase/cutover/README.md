# Two-phase rollout runbook

The database change is split so the live application never breaks between the
SQL change and the frontend deploy.

| File | When | Effect on the live app |
| --- | --- | --- |
| `supabase/migrations/20261125143000_phase_a_ai_verification.sql` | First | None. Adds columns, tables, indexes and functions only. |
| `supabase/cutover/20261126120000_phase_b_lockdown.sql` | Last, by hand | Removes browser writes and the anonymous upload policy. Running it too early breaks submissions. |

## Photo buckets

| Bucket | Read | Write |
| --- | --- | --- |
| `streetlight-photos` | public | nobody after Phase B (was anon/authenticated) |
| `streetlight-photos-verified` | public | Edge Function service role only — never anon/authenticated |

Phase A creates the verified bucket and adds `complaints.photo_bucket`; it does
not add any upload policy for that bucket, and it raises an exception if one
already exists. New complaints point at the verified bucket, so an image planted
in the legacy bucket can never become a complaint's evidence. Legacy rows keep
their bucket and keep rendering.

Phase B is deliberately **not** in `supabase/migrations/`: `supabase db push`
applies every migration in that folder, which would close the old path in the
same command that prepares the new one.

## Order

1. **Run Phase A**
   `supabase db push`, or paste the Phase A file into the SQL editor.
   The current app keeps working because both old policies are still in place.

2. **Set the Gemini secret directly in Supabase**
   `supabase secrets set GEMINI_API_KEY=<key>` — never in the repo, never in a
   `VITE_` variable, never in chat.

3. **Deploy the Edge Function**
   ```bash
   supabase functions deploy verify-and-submit
   ```
   `supabase/config.toml` already sets `verify_jwt = false` for it, because a
   publishable key is not a JWT; the function validates the `apikey` header in
   code and only then uses the service-role key.

4. **Deploy the new frontend** (Vercel). Nothing calls the function before this.

5. **Verify genuine AI-screened submissions and photo retrieval**: an outdoor
   streetlight photo is accepted, `streetlight-photos-verified/reports/SL-XXXXXX.jpg`
   exists, the row has `ai_category = outdoor_streetlight` and
   `photo_bucket = 'streetlight-photos-verified'`, and the photo renders both on
   the citizen tracking page and in the admin detail view. Also confirm a
   non-streetlight photo is rejected and creates no row.

6. **Run Phase B promptly** (the next step after 5 passes) in the SQL editor.

   Do **not** wait 24–48 h to "let sessions drain". Phase B is race-safe, and
   every extra hour keeps the anonymous path — and the legacy pre-claim hole —
   open. A cached old bundle that tries to submit after the cutover fails
   closed; that is the intended behaviour.

   The transaction:
   ```sql
   set local lock_timeout = '5s';
   lock table public.complaints in exclusive mode;          -- blocks writes, reads continue
   lock table storage.objects in access exclusive mode;      -- needed by DROP POLICY anyway
   -- gate: select count(*) … where ai_category is null and created_at > now() - '30 minutes'
   -- abort if > 0; otherwise drop the INSERT policy, the privilege and the upload policy
   commit;
   ```

   Why this is safe: `EXCLUSIVE` conflicts with `ROW EXCLUSIVE`, so no new
   complaint can be inserted while the gate runs, but plain `SELECT`
   (`ACCESS SHARE`) still works — the admin list and tracking do not block. The
   two locks are always taken in this order, so no deadlock is possible between
   concurrent cutovers, and `lock_timeout` makes a stuck lock abort cleanly
   instead of queueing writers. The gate query uses
   `complaints_created_at_idx`, so the lock is held for milliseconds.

   If it raises, nothing was applied: read the message, check why a recent row
   has `ai_category IS NULL`, fix it, and run it again.

   It also refuses to run while **any** `INSERT`/`ALL` policy on
   `storage.objects` or `public.complaints` still applies to `anon`,
   `authenticated` or `public` — whatever its text says. A dashboard-created
   policy with `with check (true)` names no bucket, so a text-based check would
   have missed it. These abort messages list the offending policies:

   ```text
   Phase B aborted: browser roles can still upload through: dashboard open uploads (cmd=INSERT, roles={authenticated})
   ```

   Inspect and remove them, then rerun:

   ```sql
   select policyname, cmd, roles, qual, with_check
     from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
    order by 1;
   ```

   The same rules are re-checked as post-conditions inside the transaction, so
   a policy created between the preflight and the lock is still caught and the
   whole cutover rolls back. The two policies Phase B itself drops
   (`citizens can submit complaints`, `anyone can upload a report photo`) are
   exempt from the preflight only.

7. **Verify the closed paths.** From a browser console on the deployed site
   (anon key only), both must fail:

   ```js
   await supabase.from('complaints').insert({ /* … */ })        // error: permission denied
   await supabase.storage.from('streetlight-photos')
     .upload('reports/SL-ABCDEF.jpg', blob)                     // error: row-level security
   await supabase.storage.from('streetlight-photos-verified')
     .upload('reports/SL-ABCDEF.jpg', blob)                     // error: row-level security
   ```

   Also confirm an old complaint's photo still renders (public read is
   untouched) and that `track_complaint` still answers for an existing id.

8. **Verify citizen tracking and admin operations** end to end: track a new
   complaint by id (photo comes from the verified bucket), and in the admin
   view list complaints, open one, and change its status.

## Optional secrets and variables

| Name | Purpose | Default |
| --- | --- | --- |
| `GEMINI_API_KEY` | Required. Server-side only. | — |
| `ALLOWED_ORIGIN` | Comma-separated CORS allowlist. | production Vercel domain + localhost:5173 |
| `GEMINI_MODEL` | Primary vision model. | `gemini-3.8-flash` |
| `VERIFY_ACCEPT_CONFIDENCE` | Minimum confidence for accepting an `outdoor_streetlight` verdict (clamped to 0.5–0.95). | `0.7` |
| `GEMINI_BUDGET_MS` | Total screening deadline. | `30000` |
| `VERIFY_LIMIT_PER_IP` | Checks per hashed IP per 10 min. | `8` |
| `VERIFY_GLOBAL_LIMIT` | Checks per project per hour. | `120` |
| `TRUSTED_IP_HEADER` | Only for a non-Cloudflare proxy that overwrites it. | `cf-connecting-ip` |

## Cleanup

The Edge Function already deletes in bounded batches on every verification:
`claim_verify_slot` trims `submission_throttle` past 24 h (500 rows per call) and
`purge_photo_approvals` removes expired approvals (200 rows per call). Both are
index-supported and cannot scan the whole table.

For a quiet site, add a durable schedule. Use `pg_cron` **only if it is actually
enabled** on the project (`select * from cron.job;` must work and return rows
without error):

```sql
select cron.schedule(
  'streetlight-purge-approvals',
  '*/15 * * * *',
  'select public.purge_photo_approvals(1000)'
);

select cron.schedule(
  'streetlight-purge-throttle',
  '17 * * * *',
  'select public.purge_submission_throttle(1000)'
);
```

If `pg_cron` is unavailable, the safe alternative is a daily GitHub Action or any
scheduler that calls the same two functions through PostgREST with the service
key, for example:

```bash
curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/purge_photo_approvals" \
  -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
  -H "Content-Type: application/json" -d '{"p_batch": 1000}'

curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/purge_submission_throttle" \
  -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
  -H "Content-Type: application/json" -d '{"p_batch": 1000}'
```

(Keep that key in the scheduler's secret store, never in the repo.)

## Abandoned photos

An accepted photo that is never followed by a complaint leaves an object behind.
The approval expires after 15 minutes and is purged, but the object must be
removed through the Storage API. Find candidates:

```sql
select o.name, o.created_at
  from storage.objects o
  left join public.complaints c on c.photo_path = o.name
 where o.bucket_id = 'streetlight-photos'
   and c.tracking_id is null
   and o.created_at < now() - interval '1 day';
```

## Rollback

Phase B contains its own rollback block: re-grant INSERT, recreate both policies,
and optionally delete the function. No complaint row, photo or admin permission
is touched by either phase.
