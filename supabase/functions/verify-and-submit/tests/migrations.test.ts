// Static checks over the SQL and the runbook. These are NOT database tests:
// there is no Postgres here, so they verify the statements that must be
// present, the order that matters for locking, and the absence of the policies
// that must stay removed.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const PHASE_A = readFileSync(
  new URL('../../../migrations/20261125143000_phase_a_ai_verification.sql', import.meta.url),
  'utf8',
)
const PHASE_B = readFileSync(
  new URL('../../../cutover/20261126120000_phase_b_lockdown.sql', import.meta.url),
  'utf8',
)
const SCHEMA = readFileSync(new URL('../../../schema.sql', import.meta.url), 'utf8')
const README = readFileSync(new URL('../../../../README.md', import.meta.url), 'utf8')
const PHASE_C = readFileSync(
  new URL('../../../migrations/20261221103000_phase_c_strong_photo_verification.sql', import.meta.url),
  'utf8',
)

test('Phase C adds review lifecycle and browser-inaccessible internal tables', () => {
  assert.match(PHASE_C, /review_state text not null default 'not_required'/)
  assert.match(PHASE_C, /'not_required', 'pending', 'approved', 'rejected'/)
  assert.match(PHASE_C, /create table if not exists public\.photo_fingerprints/)
  assert.match(PHASE_C, /create table if not exists public\.photo_capture_sessions/)
  assert.match(PHASE_C, /revoke all on table public\.photo_fingerprints from anon, authenticated/)
  assert.match(PHASE_C, /revoke all on table public\.photo_capture_sessions from anon, authenticated/)
})

test('Phase C preserves admin review authorization', () => {
  assert.match(PHASE_C, /create or replace function public\.set_complaint_review/)
  assert.match(PHASE_C, /public\.is_admin\(\)/)
  assert.match(PHASE_C, /grant execute on function public\.set_complaint_review/)
  assert.match(PHASE_C, /p_review_note text/)
  assert.match(PHASE_C, /review_note = nullif/)
  assert.match(PHASE_C, /char_length\(p_review_note\) > 500/)
})

test('Phase C drops likely review RPC overloads before recreation', () => {
  assert.match(PHASE_C, /drop function if exists public\.set_complaint_review\(text, text, text\[\]\)/)
  assert.match(PHASE_C, /drop function if exists public\.set_complaint_review\(text, text, text\[\], text\)/)
  assert.match(PHASE_C, /references public\.complaints\(tracking_id\)[\s\S]*on delete cascade/)
})

test('Phase C keeps internal photo and review tables browser-inaccessible', () => {
  for (const table of ['photo_fingerprints', 'photo_capture_sessions']) {
    assert.match(PHASE_C, new RegExp(`revoke all on table public\\.${table} from anon, authenticated`))
  }
  assert.match(PHASE_A, /revoke all on table public\.photo_approvals from anon, authenticated/)
  assert.match(PHASE_C, /enable row level security/)
  assert.doesNotMatch(PHASE_C, /create policy[\s\S]*photo_(approvals|fingerprints|capture_sessions)/)
})

test('Phase A adds the bucket column and the verified bucket', () => {
  assert.match(PHASE_A, /add column if not exists photo_bucket text not null default 'streetlight-photos'/)
  assert.match(PHASE_A, /complaints_photo_bucket_allowed/)
  assert.match(PHASE_A, /'streetlight-photos-verified'/)
  assert.match(PHASE_A, /insert into storage\.buckets/)
})

test('Phase A creates no upload policy for the verified bucket', () => {
  const policies = PHASE_A.match(/create policy[\s\S]*?;/gi) || []
  for (const policy of policies) {
    assert.ok(
      !policy.includes('streetlight-photos-verified'),
      'the verified bucket must never get an anon/authenticated upload policy',
    )
  }
  assert.match(PHASE_A, /raise exception[\s\S]*verified bucket/)
})

test('Phase A stays backward compatible', () => {
  assert.ok(!/drop policy if exists "citizens can submit complaints"/.test(PHASE_A))
  assert.ok(!/revoke insert on table public\.complaints/.test(PHASE_A))
  assert.ok(!/drop policy if exists "anyone can upload a report photo"/.test(PHASE_A))
})

test('Phase A makes tracking return the bucket', () => {
  assert.match(PHASE_A, /photo_bucket text,/)
  assert.match(PHASE_A, /select c\.tracking_id, c\.description, c\.photo_path, c\.photo_bucket/)
  assert.match(PHASE_A, /grant execute on function public\.track_complaint\(text\) to anon, authenticated/)
})

test('Phase B locks before it gates, and gates before it drops', () => {
  const lockComplaints = PHASE_B.indexOf('lock table public.complaints in exclusive mode')
  const lockStorage = PHASE_B.indexOf('lock table storage.objects in access exclusive mode')
  const gate = PHASE_B.indexOf('v_legacy integer')
  const dropPolicy = PHASE_B.indexOf('drop policy if exists "citizens can submit complaints"')
  const revoke = PHASE_B.indexOf('revoke insert on table public.complaints')
  const dropUpload = PHASE_B.indexOf('drop policy if exists "anyone can upload a report photo"')

  assert.ok(lockComplaints > 0, 'complaints is locked')
  assert.ok(lockStorage > lockComplaints, 'lock order is complaints then storage.objects')
  assert.ok(gate > lockStorage, 'the gate runs while both locks are held')
  assert.ok(dropPolicy > gate, 'the insert policy is dropped only after the gate')
  assert.ok(revoke > gate, 'the insert privilege is revoked only after the gate')
  assert.ok(dropUpload > gate, 'the upload policy is dropped only after the gate')
})

test('Phase B is bounded and atomic', () => {
  assert.match(PHASE_B, /set local lock_timeout/)
  assert.match(PHASE_B, /set local statement_timeout/)
  assert.match(PHASE_B, /^begin;/m)
  assert.match(PHASE_B, /^commit;/m)
  assert.equal((PHASE_B.match(/^commit;/gm) || []).length, 1, 'exactly one commit')
  assert.match(PHASE_B, /raise exception[\s\S]*without AI screening/)
})

test('Phase B checks its own post-conditions and keeps a rollback', () => {
  assert.match(PHASE_B, /Cutover incomplete/)
  assert.match(PHASE_B, /ROLLBACK/)
  assert.match(PHASE_B, /grant insert on table public\.complaints to anon, authenticated/)
})

test('the fresh-install schema matches the post-cutover state', () => {
  assert.ok(!/create policy\s+"anyone can upload a report photo"/.test(SCHEMA))
  assert.ok(!/create policy\s+"citizens can submit complaints"/.test(SCHEMA))
  assert.match(SCHEMA, /'streetlight-photos-verified'/)
  assert.match(SCHEMA, /photo_bucket text,/)
  assert.match(SCHEMA, /complaints_photo_bucket_allowed/)
})

test('Phase B reports stray browser-writable policies instead of trusting policy text', () => {
  // A dashboard policy with `with check (true)` names no bucket, so the old
  // `with_check like '%streetlight-photos%'` test would have missed it.
  assert.match(PHASE_B, /browser roles can still upload through/)
  assert.match(PHASE_B, /browser roles can still insert complaints via/)
  assert.match(PHASE_B, /roles && array\['anon', 'authenticated', 'public'\]::name\[\]/)
  assert.match(PHASE_B, /cmd in \('INSERT', 'ALL'\)/)
  assert.ok(
    !/with_check[^\n]*like '%streetlight-photos%'/.test(PHASE_B),
    'the storage post-condition must judge by roles, not by the bucket name in the text',
  )
  assert.match(PHASE_B, /has_table_privilege\('anon', 'public\.complaints', 'INSERT'\)/)
  assert.match(PHASE_B, /streetlight-photos-verified' and public/, 'verified bucket must stay public-read')
})

test('Phase B preflight runs before the locks and exempts only what it drops', () => {
  const preflight = PHASE_B.indexOf('Phase B aborted: browser roles can still upload through')
  const lock = PHASE_B.indexOf('lock table public.complaints in exclusive mode')
  assert.ok(preflight > 0 && preflight < lock, 'the preflight must not hold locks while reporting')
  assert.match(PHASE_B, /policyname <> 'anyone can upload a report photo'/)
  assert.match(PHASE_B, /policyname <> 'citizens can submit complaints'/)
})

test('the server write path is granted explicitly, not via platform defaults', () => {
  for (const sql of [SCHEMA, PHASE_A]) {
    assert.match(sql, /grant usage on schema public to service_role/)
    assert.match(sql, /grant select, insert on table public\.complaints to service_role/)
  }
})

test('the runbook cuts over promptly and in the required order', () => {
  assert.ok(!/24–48|24-48/.test(README), 'the old drain window must not be recommended')
  assert.ok(!/24–48|24-48/.test(PHASE_B.replace(/--.*$/gm, '')))

  const order = [
    'Run **Phase A**',
    'Set `GEMINI_API_KEY`',
    'Deploy the Edge Function',
    'Deploy the new frontend',
  ]
  let last = -1
  for (const step of order) {
    const index = README.indexOf(step)
    assert.ok(index > last, `runbook step missing or out of order: ${step}`)
    last = index
  }
})
