# Streetlight Fault Reporting System

A college community project: citizens report faulty streetlights with a photo and GPS
location, get a tracking ID, and follow the complaint status. Municipal admins log in to
review complaints and update their status.

**Stack:** React 18 + Vite (JavaScript), plain CSS, Supabase (Postgres, Storage, Auth),
deployable to Vercel.

---

## Status lifecycle

`Submitted → Verified → Assigned → Resolved`, plus `Rejected` with an optional reason.

---

## 1. Supabase setup (one time)

1. Create a project at <https://supabase.com> and open **SQL Editor**.
2. Paste the whole of [`supabase/schema.sql`](supabase/schema.sql) and run it. This creates:
   - the `complaints` table with a status `CHECK` constraint,
   - row level security policies,
   - the `admin_users` allow-list and the `is_admin()` function,
   - the `track_complaint()` lookup function used by the citizen tracking screen,
   - the `nearby_open_reports()` duplicate pre-check (returns only a count, the nearest
     distance and its status — never another citizen's report),
   - the public `streetlight-photos` storage bucket (public read, no direct upload),
   - the `photo_approvals` and `submission_throttle` tables used by the Edge Function,
   - the `touch_updated_at` trigger.
3. Create the admin account: **Authentication → Users → Add user** (choose *Create new user*,
   set an email and password). Turn off public sign-ups in **Authentication → Providers → Email**
   so nobody else can register.
4. Promote that user to admin: run this in the SQL editor with the real email.

   ```sql
   insert into public.admin_users (user_id, email)
   select id, email from auth.users where email = 'admin@yourcollege.edu'
   on conflict (user_id) do nothing;
   ```

5. Copy the project URL and the **anon public** or **publishable** key from **Project Settings → API**
   into `.env`:

   ```bash
   cp .env.example .env
   ```

   ```env
   VITE_SUPABASE_URL=https://your-project-ref.supabase.co
   VITE_SUPABASE_ANON_KEY=your-anon-public-key
   ```

   The anon key is designed to be public. The **service_role key must never appear** in this
   project — security comes from the RLS policies, not from hiding the anon key.

## 1b. Deploy the AI photo verification function

The browser has no INSERT grant and no storage upload policy. Every complaint is created by
`supabase/functions/verify-and-submit`, which screens the photo with Gemini first and only then
stores the file and inserts the row. Deploy it once per project:

```bash
supabase login
supabase link --project-ref <your-project-ref>
supabase secrets set GEMINI_API_KEY=<your-key>   # type it in your own terminal
supabase functions deploy verify-and-submit
```

`supabase/config.toml` sets `verify_jwt = false` for this function because a publishable key
(`sb_publishable_…`) is not a JWT and cannot pass the legacy platform JWT check. The function
checks the `apikey` header itself against `SUPABASE_PUBLISHABLE_KEYS` / `SUPABASE_ANON_KEY`, and
only then uses the service-role key, which never leaves the function.

`GEMINI_MODEL` is optional and defaults to `gemini-3.8-flash`; the function falls back to
`gemini-3.6-flash` and `gemini-3.5-flash-lite` when that model is unavailable on your key.
`VERIFY_ACCEPT_CONFIDENCE` is optional and defaults to `0.7`: the minimum self-reported
confidence for an `outdoor_streetlight` verdict to be accepted. Raise it if unrelated images get
through, lower it if genuine streetlights are refused, and re-measure with
`supabase/functions/verify-and-submit/eval/README.md` after either change.

Confirm the deployed function answers before touching the frontend. A `404` with
`{"code":"NOT_FOUND","message":"Requested function was not found"}` means it is not deployed (or
the name is wrong), and the app will refuse every submission with a "photo checking is not
available" message — that is fail-closed behaviour, not a bug in the photo check.

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  "$SUPABASE_URL/functions/v1/verify-and-submit?step=verify" \
  -H "apikey: $SUPABASE_ANON_KEY"
# 400 photo_required = deployed and reachable; 404 = not deployed
```

### Two-phase rollout

The database change is split so the live app never breaks between the SQL change and the
frontend deploy. Full runbook: [`supabase/cutover/README.md`](supabase/cutover/README.md).

1. Run **Phase A** (`supabase/migrations/20261125143000_phase_a_ai_verification.sql`). Additive
   only; the current app keeps submitting because both old policies stay in place.
2. Set `GEMINI_API_KEY` directly in Supabase (`supabase secrets set`).
3. Deploy the Edge Function.
4. Deploy the new frontend.
5. Verify genuine AI-screened submissions and photo retrieval: an outdoor streetlight photo is
   accepted, the object exists in `streetlight-photos-verified`, the row has
   `ai_category = outdoor_streetlight`, and the citizen tracking page and admin detail both render
   the photo.
6. Run **Phase B** (`supabase/cutover/20261126120000_phase_b_lockdown.sql`) by hand, promptly after
   step 5 passes. It locks `public.complaints` (EXCLUSIVE) and `storage.objects` (ACCESS EXCLUSIVE),
   re-checks the legacy counter while those locks are held, and aborts rather than cutting over
   too early.
7. Verify the closed paths: a direct anonymous `INSERT` into `public.complaints` and a direct upload
   to `streetlight-photos` are both rejected.
8. Verify citizen tracking and admin operations (list, photo, status update) still work.

Phase B is not in `supabase/migrations/` on purpose: `supabase db push` would apply it together
with Phase A and close the old path before the new frontend exists.

Do not leave the anonymous submission path open "to let sessions drain". Once step 5 passes, every
hour it stays open is another hour in which an unspecified image can be planted in the legacy
bucket. Phase B is race-safe, so there is no reason to wait.

**Two photo buckets.** New complaints store their photo in `streetlight-photos-verified`, which is
public-read but has no anon/authenticated upload policy — only the Edge Function (service-role key)
writes to it. `streetlight-photos` stays readable for old rows and is closed for writes in Phase B.
Each row records its bucket in `complaints.photo_bucket`; rows from before that column existed
resolve to the legacy bucket.

Fresh installs get the same secure end state straight from `supabase/schema.sql` (Phase A + Phase
B combined); the migration files are only for a project that already ran an older schema.

## 2. Run locally

```bash
npm install
npm run dev
```

Open the printed URL (usually <http://localhost:5173>).

## 3. Deploy to Vercel

1. Push the folder to GitHub.
2. In Vercel: **Add New → Project**, import the repo. Framework preset **Vite**,
   build command `npm run build`, output directory `dist`.
3. Add the two environment variables (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) under
   **Settings → Environment Variables**, then deploy.
4. No rewrite rules are needed: navigation uses hash routes (`#/report`, `#/track`, `#/admin`).

---

## Duplicate reports

When a citizen submits, the app asks `nearby_open_reports()` whether anything is still open
(`status` not `resolved`/`rejected`) within **50 m**. If so, the form shows a warning with the
distance and that report's status, and the citizen chooses:

- **Continue — different fault** — the report is created anyway and `duplicate_warning` is set
  to `true`, so the admin sees "Nearby report when submitted" in the list.
- **Go back** — nothing is saved.

The check is advisory. Photos and GPS cannot prove a report is genuine or a duplicate, so
nothing is ever merged, hidden or deleted automatically. In the admin detail view the app
lists the other open reports within 50 m (id, distance, status, description) and the admin
records one of three verdicts in `duplicate_decision`: **separate**, **duplicate** or
**grouped** — "handle together". That verdict is stored on the report itself.

Citizens cannot set `duplicate_decision`: the insert policy forces it to stay `NULL` at
creation.

## How access control works

| Actor | Allowed | Enforced by |
| --- | --- | --- |
| Citizen (anonymous) | Ask the `verify-and-submit` Edge Function to screen a photo and, only if it is accepted, store it and create the complaint; look up one complaint by tracking ID; ask whether anything is open nearby (count + distance only) | Edge Function running with the service-role key + `track_complaint()` and `nearby_open_reports()` security-definer functions. There is no INSERT grant, no RLS insert policy and no storage upload policy for citizens |
| Signed-in user not in `admin_users` | Nothing; the app signs them out | `is_admin()` returns false, RLS blocks all reads/writes |
| Admin | Read all complaints, update status and note | RLS select/update policies using `is_admin()` |

Citizens cannot list complaints, cannot change a status, cannot insert a row directly, and cannot
read another person's report without its unguessable 6-character ID (`SL-XXXXXX`, 32^6 ≈ 1 billion
combinations). A complaint can only be created after Gemini has accepted the photo, and the
`accepted` flag is decided on the server — a client cannot send `accepted: true`.

## Project structure

```
index.html
vite.config.js
supabase/schema.sql        # database, RLS, RPCs, storage bucket (fresh installs)
supabase/migrations/       # incremental changes for an existing project
supabase/config.toml       # verify_jwt = false for the submission function
supabase/functions/verify-and-submit/   # Gemini screening + server-side creation
src/
  main.jsx                 # React entry
  App.jsx                  # hash router + layout
  styles.css               # all styling (mobile-first)
  lib/
    supabase.js            # client created from VITE_ env vars
    api.js                 # every Supabase call: submit, upload, track, admin CRUD
    statuses.js            # status values and labels
    tracking.js            # tracking-id generation, normalising and shape check
    geo.js                 # haversine distance + 50 m duplicate radius
    format.js              # date / coordinates / maps helpers
    nav.js                 # hash navigation helper
  components/
    Header.jsx             # brand + nav
    StatusBadge.jsx
    StatusTimeline.jsx
    SetupScreen.jsx        # shown when .env is missing
  pages/
    Home.jsx
    ReportPage.jsx         # photo + description + GPS or manual coordinates + submit
    TrackPage.jsx          # status lookup by tracking ID
    AdminPage.jsx          # login, complaint list, detail + status update
```

## Features

**Citizen (no account needed)**

- Report a faulty streetlight with a photo (camera or gallery), a description and GPS location.
- The photo is screened by AI before anything is stored: indoor lights, unrelated pictures and
  unclear photos are refused with a retake message and no tracking ID is created.
- Type the coordinates instead when location permission is denied or GPS is unavailable.
- Warning before submitting when another complaint is still open within 50 m; the report is
  still accepted and the flag is shown to the admin.
- Unique tracking ID (`SL-XXXXXX`) with a copy button, plus a direct link to the status page.
- Track a complaint by ID: status badge, progress timeline, dates, description, coordinates,
  map link and photo.
- Rejection reason shown when a report is rejected.

**Admin (account listed in `admin_users`)**

- Email/password sign-in; a signed-in account that is not an admin is rejected and signed out.
- Newest-first complaint list with status filters, count and refresh.
- Detail view with the full photo, coordinates, map link, admin note and the other open reports
  within 50 m.
- Update status, note/rejection reason and duplicate verdict (separate / duplicate / handle
  together). Nothing is deleted or merged automatically.

**Security**

- Row level security on `complaints`; anonymous visitors cannot insert and cannot list. Creation
  happens inside the Edge Function with the service-role key, after AI screening.
- `GEMINI_API_KEY` exists only as an Edge Function secret. It is never a `VITE_` variable, so it
  cannot end up in the browser bundle or a network response.
- Reads go through `SECURITY DEFINER` functions that return either one report by its unguessable
  ID or a bare count/distance for the duplicate check.
- Only the publishable/anon key is used in the browser; the service-role key appears only inside
  the Edge Function.

## Known limitations

- **One admin role.** Any account in `admin_users` can see and edit every complaint; there are no
  wards, teams or read-only staff.
- **Sign-ups are disabled manually.** Turn off public email sign-ups in the Supabase dashboard;
  the database itself does not prevent account creation (such accounts still cannot do anything).
- **AI screening is a gate, not a verdict.** Gemini only checks that the photo shows outdoor
  streetlight infrastructure. It cannot prove an electrical fault, and a fault that is not visible
  in the photo still depends on the admin's own verification.
- **Rate limiting covers AI calls only.** `verify-and-submit` allows 8 photo checks per hashed IP
  per 10 minutes and stores only the hash, never the address. The other RPCs still rely on Supabase
  platform limits.
- **Photos are public.** The bucket is public so images render without signed URLs. Paths contain
  the unguessable tracking ID, but anyone holding the URL can view a photo.
- **Abandoned verified photo.** If a photo is uploaded but the citizen never finishes the form,
  the approval expires after 15 minutes while the stored object remains. Delete it from Storage if
  you care about orphans; it is never linked to a complaint.
- **AI outage blocks reporting.** When Gemini is unreachable the app refuses the submission instead
  of storing an unverified photo, and tells the citizen to retry.
- **No pagination.** The admin list loads the 200 newest complaints only.
- **Duplicate check is a hint.** It looks 50 m around the point for unresolved reports; GPS drift
  can miss a duplicate or produce a false warning.
- **No notifications.** Citizens must re-check their tracking ID to see updates.
- **No offline support.** Reports need a connection; GPS needs HTTPS or `localhost`.
- **No automated test suite.** Verification was manual; see *Verification status* below.

## Verification status

`npm run build` passes with the AI verification flow in place. The UI checks below were made in
Chromium against a local Supabase-compatible stub **before** browser-side submission was replaced.
The new server-side flow (Gemini screening, approval table, throttling, service-role insert) has
**not** been run against a real Supabase project or the live Gemini API from this machine — there
is no `.env`, no Supabase CLI and no deployed function here — so its runtime behaviour is
unverified until you run the manual checklist.

- Missing photo, short/empty description and missing location are blocked with clear messages.
- Location permission denied switches to manual coordinates with an explanation.
- Duplicate warning shows distance and status; *Go back* saves nothing; *Continue* creates the
  report with `duplicate_warning = true`.
- If the duplicate check itself fails, the form explains it and offers **Submit anyway** instead
  of blocking the report; the photo upload and insert still run.
- A refused or unclear photo shows the retake panel, keeps the form usable and creates no tracking
  ID, no row and no stored object.
- Slow responses disable the form and show staged progress (Preparing photo → Checking photo with
  AI → Uploading verified photo → Saving complaint).
- A malformed tracking ID is rejected in the browser without a single network request; a
  well-formed unknown ID shows "No complaint found"; lower case and spaces are normalised.
- Non-admin sign-in is rejected and signed out; admin sign-in reaches the dashboard and sign-out
  returns to a clean login screen.
- Admin status change to *Assigned* is persisted and the citizen tracking page then shows
  *Assigned* plus the admin note.
- The duplicate list in the detail view excludes the report itself.

**Not verified here:** the real Supabase project (no `.env` credentials), the deployed
`verify-and-submit` function, the Gemini API, a physical Android phone, and the Vercel deployment.
Run the checklist below after connecting your project.

## Manual test checklist

1. **Report** — pick a photo, write a description, tap *Use my current location*, submit.
   A `SL-XXXXXX` ID appears. Check Supabase → Storage that `reports/SL-XXXXXX.jpg` exists and
   the row is in `complaints` with status `submitted`.
2. **Track** — open `#/track`, enter the ID (lower case and spaces are fine), confirm the report
   ID, submission date, description, status, location and photo. A well-formed but unknown ID
   shows "No complaint found"; an incomplete one (e.g. `SL-4K9XQ`) is rejected in the browser
   without querying the database.
3. **Auth guard** — sign in with a non-admin account: the app rejects it and signs out.
4. **Admin** — sign in with the admin account, open a complaint, set status to `Verified`,
   add a note, save. Re-check the tracking page to confirm the citizen sees the update.
5. **Rejected** — set status to `Rejected` with a reason; the tracking page shows the reason.
6. **Validation** — try submitting with no photo / a 3-character description; both are blocked.
7. **No GPS** — block location permission for the site and tap *Use my current location*: the
   form switches to two coordinate boxes. Type e.g. `28.6139` / `77.2090` and submit; the row
   should save with those values. Out-of-range input (lat `120`) is rejected.
8. **Duplicate warning** — submit a report, then submit a second one at the same coordinates.
   The form shows "Possible duplicate report" with the distance and the first report's status.
   *Continue — different fault* creates the second report, and the admin list marks it
   "Nearby report when submitted".
9. **Admin duplicate decision** — open that second report: *Possible duplicates* lists the open
   neighbour with its distance. Set *Duplicate decision* to **Duplicate** or
   **Handle together** and save; the choice is stored on the report and nothing is deleted.
10. **AI accepts a real streetlight** — photograph an outdoor pole/lamp: the form reports
    *Checking photo with AI*, then a tracking ID appears; Storage contains
    `reports/SL-XXXXXX.jpg` and the row has `ai_category = outdoor_streetlight`.
11. **AI rejects an indoor photo** — photograph a ceiling or tube light: the form shows
    "This photo does not appear to show an outdoor streetlight", and there is no new row and no
    new storage object.
12. **AI rejects an unrelated photo** — a person, pet, meal, vehicle close-up or screenshot is
    refused the same way.
13. **Unclear photo asks for a retake** — a very dark or blurry shot shows the retake message.
14. **AI outage saves nothing** — temporarily unset `GEMINI_API_KEY` (`supabase secrets unset
    GEMINI_API_KEY`) and submit: a retry message appears, with no row and no storage object. Set
    the secret again afterwards.
15. **Direct insert is refused** — with the publishable key, `POST /rest/v1/complaints` returns
    401/403 for an anonymous caller, and the same is true for a direct upload to
    `streetlight-photos`.
