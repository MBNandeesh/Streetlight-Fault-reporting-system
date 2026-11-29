// Source-level wiring checks. These read the source files rather than execute
// them: they catch the class of regression where a constant or a bucket name is
// changed in one place and not the other. Runtime behaviour is covered by
// upload.test.ts / create-race.test.ts / bucket-isolation.test.ts and by the
// PGlite run recorded in the audit report.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readdirSync } from 'node:fs'

const FN_DIR = new URL('../', import.meta.url)
const read = (url) => readFileSync(url, 'utf8')

const INDEX = read(new URL('index.ts', FN_DIR))
const UPLOAD = read(new URL('lib/upload.ts', FN_DIR))
const SRC_DIR = new URL('../../../../src/', import.meta.url)

function sourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const url = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir)
    if (entry.isDirectory()) sourceFiles(url, acc)
    else if (/\.(js|jsx)$/.test(entry.name)) acc.push(url)
  }
  return acc
}

test('the upload step targets the verified bucket constant', () => {
  assert.match(INDEX, /bucket: VERIFIED_PHOTO_BUCKET/)
  assert.match(INDEX, /const VERIFIED_PHOTO_BUCKET =/)
  assert.match(INDEX, /'streetlight-photos-verified'/)
})

test('the create step records the verified bucket', () => {
  assert.match(INDEX, /photoBucket: VERIFIED_PHOTO_BUCKET/)
})

test('cleanup only removes objects from the verified bucket', () => {
  assert.match(INDEX, /db\.storage\.from\(VERIFIED_PHOTO_BUCKET\)\.remove\(\[photoPath\]\)/)
  assert.ok(
    !/storage\.from\('streetlight-photos'\)/.test(INDEX),
    'the Edge Function must never address the legacy bucket',
  )
})

test('the upload result carries the bucket that was written', () => {
  assert.match(INDEX, /bucket: outcome\.bucket/)
  assert.match(UPLOAD, /return \{ ok: true, photoPath, bucket: input\.bucket/)
})

test('the browser bundle contains no storage upload call', () => {
  const offenders = []
  for (const url of sourceFiles(SRC_DIR)) {
    const text = read(url)
    // `.update()` on complaints is the admin status workflow and is allowed;
    // storage writes (upload/remove) are not.
    if (/\.upload\(|\.remove\(/.test(text)) offenders.push(url.pathname)
    if (/service_role|sb_secret|SUPABASE_SERVICE/.test(text)) offenders.push(`${url.pathname} (secret)`)
  }
  assert.deepEqual(offenders, [], 'frontend must only build public URLs, never write')
})

test('the frontend reads only the public URL and anon key', () => {
  const supabase = read(new URL('lib/supabase.js', SRC_DIR))
  assert.match(supabase, /VITE_SUPABASE_URL/)
  assert.match(supabase, /VITE_SUPABASE_ANON_KEY/)
  assert.ok(!/SERVICE_ROLE|GEMINI/.test(supabase))
})

test('both pages resolve the photo bucket from the row', () => {
  const track = read(new URL('pages/TrackPage.jsx', SRC_DIR))
  const admin = read(new URL('pages/AdminPage.jsx', SRC_DIR))
  assert.match(track, /publicPhotoUrl\(report\.photo_path, report\.photo_bucket\)/)
  assert.match(admin, /publicPhotoUrl\(item\.photo_path, item\.photo_bucket\)/)
  assert.match(admin, /publicPhotoUrl\(complaint\.photo_path, complaint\.photo_bucket\)/)
})
