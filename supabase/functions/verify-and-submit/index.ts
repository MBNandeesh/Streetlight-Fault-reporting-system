// ============================================================
// verify-and-submit — server-side photo screening + complaint creation
//
// The browser has no INSERT grant and no storage upload policy. It calls this
// function three times, in order:
//
//   1. POST ?step=verify  photo                 -> Gemini accepts / rejects / asks for a retake
//   2. POST ?step=upload  tracking_id, photo     -> stores reports/SL-XXXXXX.jpg
//   3. POST ?step=create  tracking_id, +fields   -> inserts the complaint row
//
// Nothing is stored and no tracking ID exists until the photo is accepted.
// Steps 2 and 3 require the approval row written by step 1, bound to the
// SHA-256 of the exact photo bytes.
//
// Secrets (supabase secrets set):
//   GEMINI_API_KEY            required; never exposed to the browser
//   ALLOWED_ORIGIN            optional comma-separated CORS allowlist
//   GEMINI_MODEL              optional primary model
//   GEMINI_BUDGET_MS          optional total screening budget (default 30 s)
//   VERIFY_LIMIT_PER_IP       optional per-IP checks per 10 min (default 8)
//   VERIFY_GLOBAL_LIMIT       optional project-wide checks per hour (default 120)
//   TRUSTED_IP_HEADER         optional; only change if your proxy overwrites it
//   SUPABASE_URL / SUPABASE_SECRET_KEYS / SUPABASE_SERVICE_ROLE_KEY /
//   SUPABASE_PUBLISHABLE_KEYS / SUPABASE_ANON_KEY   injected by the platform
//
// The publishable/anon key is not a JWT, so verify_jwt is disabled in
// supabase/config.toml and the apikey header is checked here instead.
// ============================================================

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'
import { corsHeaders, parseAllowedOrigins } from './lib/cors.ts'
import { createComplaint } from './lib/create.ts'
import {
  DEFAULT_SCREEN_BUDGET_MS,
  screenWithinBudget,
  type AttemptResult,
} from './lib/gemini.ts'
import { DEFAULT_TRUSTED_HEADER, resolveClientIp } from './lib/ip.ts'
import {
  MAX_BODY_BYTES,
  readPhoto,
  sha256Hex,
  type ImageType,
} from './lib/photo.ts'
import { claimVerifySlot, purgeExpiredApprovals } from './lib/throttle.ts'
import { performUpload, type ApprovalView } from './lib/upload.ts'
import { decideVerdict, parseVerdict } from './lib/verdict.ts'

/**
 * Verified-photo bucket. Public READ so the UI can render photos, but it has no
 * anon/authenticated upload policy: only this function (service-role key) can
 * write to it. The legacy `streetlight-photos` bucket stays readable for old
 * complaints and is closed for writes at the Phase B cutover.
 */
const VERIFIED_PHOTO_BUCKET =
  Deno.env.get('VERIFIED_PHOTO_BUCKET')?.trim() || 'streetlight-photos-verified'

const TRACKING_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const TRACKING_PATTERN = /^SL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/

/** Rate limiting: per IP and project-wide. */
const VERIFY_WINDOW_SECONDS = 600
const GLOBAL_WINDOW_SECONDS = 3600
const RETENTION_HOURS = 24
const CLEANUP_BATCH = 500

const DEFAULT_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']

const PHOTO_PROMPT = `You screen photographs submitted to a municipal streetlight fault reporting system.

Decide whether the photo is usable evidence of an OUTDOOR PUBLIC STREETLIGHT: the pole, the arm, the light fixture/head, or the lamp along a public road, path or public space.

Classify the photo into exactly one category:
- "outdoor_streetlight": an outdoor streetlight pole, arm, fixture or lamp along a public road or public space is clearly visible.
- "indoor_light": an indoor ceiling light, tube light, room lamp, table lamp or other household lighting, or a room interior.
- "unrelated": no streetlight at all, for example a person, animal, food, a vehicle close-up, a document, a screenshot or an unrelated object.
- "unclear": a streetlight might be present but the photo is too blurry, too dark, badly framed or otherwise ambiguous.

Rules:
- A lit indoor ceiling tube light is "indoor_light" even when it is bright.
- A night photo with a visible pole and lamp is "outdoor_streetlight" even when it is dim.
- Screenshots, photos of screens, memes and text are "unrelated".
- Do not guess. If you cannot identify streetlight infrastructure with confidence, use "unclear".

accepted is true only when the category is "outdoor_streetlight".
confidence is your certainty in the category, from 0 to 1.
reason is one short factual sentence under 200 characters describing what you see.

You are not diagnosing an electrical fault. Only judge whether the photo shows outdoor streetlight infrastructure.`

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    accepted: { type: 'boolean' },
    category: {
      type: 'string',
      enum: ['outdoor_streetlight', 'indoor_light', 'unrelated', 'unclear'],
    },
    confidence: { type: 'number' },
    reason: { type: 'string' },
  },
  required: ['accepted', 'category', 'confidence', 'reason'],
  propertyOrdering: ['accepted', 'category', 'confidence', 'reason'],
}

/* ------------------------------------------------------------
 * Small helpers
 * ---------------------------------------------------------- */

type Reply = { status: number; body: Record<string, unknown> }

function reply(status: number, body: Record<string, unknown>): Reply {
  return { status, body }
}

function fail(status: number, error: string, message: string): Reply {
  return reply(status, { error, message })
}

function envInt(name: string, fallback: number): number {
  const raw = Deno.env.get(name)
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** Server-side only; never include keys, photo bytes or model output. */
function logServerError(scope: string, detail: unknown) {
  const text = detail instanceof Error ? detail.message : String(detail)
  console.error(`[verify-and-submit] ${scope}: ${text}`)
}

/* ------------------------------------------------------------
 * Credentials
 * ---------------------------------------------------------- */

function readKeySet(name: string): string[] {
  const raw = Deno.env.get(name)
  if (!raw) return []
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const values = Array.isArray(parsed) ? parsed : Object.values(parsed)
      return values.filter((value): value is string => typeof value === 'string' && value.length > 0)
    } catch {
      // Not JSON after all; treat it as a single key.
    }
  }
  return [trimmed]
}

function publishableKeys(): string[] {
  return [...readKeySet('SUPABASE_PUBLISHABLE_KEYS'), ...readKeySet('SUPABASE_ANON_KEY')]
}

function serviceKey(): string | null {
  const keys = [...readKeySet('SUPABASE_SECRET_KEYS'), ...readKeySet('SUPABASE_SERVICE_ROLE_KEY')]
  return keys[0] ?? null
}

function presentedKey(req: Request): string {
  const apikey = req.headers.get('apikey')
  if (apikey && apikey.trim()) return apikey.trim()
  // Compatibility only: older supabase-js sent the project key as a bearer.
  // Secret keys never match, because only publishable/anon keys are listed.
  const auth = req.headers.get('authorization') ?? ''
  return auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
}

function adminClient(): SupabaseClient | null {
  const url = Deno.env.get('SUPABASE_URL')
  const key = serviceKey()
  if (!url || !key) return null
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

/* ------------------------------------------------------------
 * Gemini
 * ---------------------------------------------------------- */

function modelChain(): string[] {
  const configured = Deno.env.get('GEMINI_MODEL')?.trim()
  return configured ? [configured, ...DEFAULT_MODELS] : DEFAULT_MODELS
}

function makeAttempt(bytes: Uint8Array, mime: ImageType, apiKey: string) {
  const base64 = toBase64(bytes)

  return async (model: string, timeoutMs: number): Promise<AttemptResult> => {
    let response: Response
    try {
      response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { text: PHOTO_PROMPT },
                  { inlineData: { mimeType: mime, data: base64 } },
                ],
              },
            ],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 512,
              responseMimeType: 'application/json',
              responseSchema: VERDICT_SCHEMA,
            },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      )
    } catch (error) {
      logServerError(`gemini network (${model})`, error)
      return { verdict: null, status: 0, retryable: true }
    }

    if (!response.ok) {
      logServerError(`gemini http ${response.status} (${model})`, await response.text().catch(() => ''))
      return { verdict: null, status: response.status, retryable: true }
    }

    const payload = await response.json().catch(() => null)
    const text = payload?.candidates?.[0]?.content?.parts
      ?.map((part: { text?: string }) => part.text ?? '')
      .join('')

    if (!text) {
      logServerError('gemini empty response', payload?.promptFeedback?.blockReason ?? 'no candidates')
      return { verdict: null, status: 200, retryable: true }
    }

    const verdict = parseVerdict(text)
    if (!verdict) {
      logServerError('gemini unparsable verdict', text.slice(0, 200))
      return { verdict: null, status: 200, retryable: true }
    }
    return { verdict, status: 200, retryable: false }
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

/* ------------------------------------------------------------
 * Data access used by the step modules
 * ---------------------------------------------------------- */

const APPROVAL_COLUMNS =
  'tracking_id, photo_sha256, uploaded, expires_at, category, confidence, reason'

async function loadApproval(db: SupabaseClient, trackingId: string): Promise<ApprovalView | null> {
  const { data, error } = await db
    .from('photo_approvals')
    .select(APPROVAL_COLUMNS)
    .eq('tracking_id', trackingId)
    .maybeSingle()

  if (error) {
    logServerError('approval read', error.message)
    return null
  }
  return (data as ApprovalView | null) ?? null
}

function createTrackingId(): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  let body = ''
  for (const byte of bytes) body += TRACKING_ALPHABET[byte % TRACKING_ALPHABET.length]
  return `SL-${body}`
}

/* ------------------------------------------------------------
 * Steps
 * ---------------------------------------------------------- */

async function handleVerify(req: Request, db: SupabaseClient): Promise<Reply> {
  const form = await req.formData()
  const photo = await readPhoto(form)
  if (!photo.ok) return fail(photo.status, photo.error, photo.message)

  const trustedHeader = Deno.env.get('TRUSTED_IP_HEADER')?.trim() || DEFAULT_TRUSTED_HEADER
  const clientIp = resolveClientIp((name) => req.headers.get(name), trustedHeader)
  const ipHash = await sha256Hex(new TextEncoder().encode(`streetlight:${clientIp}`))

  const outcome = await claimVerifySlot(
    (args) => db.rpc('claim_verify_slot', args),
    {
      p_ip_hash: ipHash,
      p_limit: envInt('VERIFY_LIMIT_PER_IP', 8),
      p_window_seconds: VERIFY_WINDOW_SECONDS,
      p_global_limit: envInt('VERIFY_GLOBAL_LIMIT', 120),
      p_global_window_seconds: GLOBAL_WINDOW_SECONDS,
      p_retention_hours: RETENTION_HOURS,
      p_cleanup_batch: CLEANUP_BATCH,
    },
  )

  if (outcome === 'unavailable') {
    // Fail closed: without the limiter we cannot bound paid AI calls.
    return fail(
      503,
      'throttle_unavailable',
      'Photo checking is temporarily unavailable, so nothing was saved. Please try again in a moment.',
    )
  }
  if (outcome === 'limited') {
    return fail(
      429,
      'rate_limited',
      'Too many photo checks from this device. Please wait a few minutes and try again.',
    )
  }

  // Bounded housekeeping; never blocks the submission.
  await purgeExpiredApprovals((args) => db.rpc('purge_photo_approvals', args))

  const apiKey = Deno.env.get('GEMINI_API_KEY')
  if (!apiKey) {
    logServerError('config', 'GEMINI_API_KEY is not set')
    return fail(503, 'ai_unavailable', 'Photo checking is temporarily unavailable. Nothing was saved.')
  }

  const screening = await screenWithinBudget({
    models: modelChain(),
    budgetMs: envInt('GEMINI_BUDGET_MS', DEFAULT_SCREEN_BUDGET_MS),
    now: () => Date.now(),
    attempt: makeAttempt(photo.bytes, photo.mime, apiKey),
  })

  if (!screening.verdict) {
    logServerError(
      'gemini unavailable',
      `last status ${screening.lastStatus}; tried ${screening.modelsTried.join(',') || 'none'}`,
    )
    return fail(
      503,
      'ai_unavailable',
      'Photo checking is temporarily unavailable, so nothing was saved. Please try again in a moment.',
    )
  }

  const decision = decideVerdict(screening.verdict)
  if (decision !== 'accept') {
    // No tracking id, no object, no row, and no raw model text.
    return reply(200, {
      decision,
      category: screening.verdict.category,
      confidence: screening.verdict.confidence,
    })
  }

  const trackingId = createTrackingId()
  const photoHash = await sha256Hex(photo.bytes)

  const { error } = await db.from('photo_approvals').insert({
    tracking_id: trackingId,
    photo_sha256: photoHash,
    category: screening.verdict.category,
    confidence: screening.verdict.confidence,
    reason: screening.verdict.reason,
  })

  if (error) {
    logServerError('approval insert', error.message)
    return fail(500, 'server_error', 'The photo passed the check but could not be registered. Nothing was saved.')
  }

  return reply(200, {
    decision: 'accept',
    tracking_id: trackingId,
    category: screening.verdict.category,
    confidence: screening.verdict.confidence,
  })
}

async function handleUpload(req: Request, db: SupabaseClient): Promise<Reply> {
  const form = await req.formData()
  const trackingId = String(form.get('tracking_id') ?? '').trim()
  if (!TRACKING_PATTERN.test(trackingId)) {
    return fail(400, 'invalid_tracking_id', 'Missing or malformed tracking ID.')
  }

  const photo = await readPhoto(form)
  if (!photo.ok) return fail(photo.status, photo.error, photo.message)

  const photoHash = await sha256Hex(photo.bytes)

  const outcome = await performUpload(
    {
      loadApproval: (id) => loadApproval(db, id),
      storePhoto: async (bucket, path, bytes, mime) => {
        const { error } = await db.storage
          .from(bucket)
          .upload(path, bytes, { contentType: mime, upsert: false, cacheControl: '3600' })
        return {
          error: error
            ? { message: error.message, statusCode: (error as { statusCode?: string }).statusCode }
            : null,
        }
      },
      readStoredPhotoHash: async (bucket, path) => {
        const { data, error } = await db.storage.from(bucket).download(path)
        if (error || !data) return null
        const stored = new Uint8Array(await data.arrayBuffer())
        return sha256Hex(stored)
      },
      markUploaded: async (id) => {
        const { error } = await db
          .from('photo_approvals')
          .update({ uploaded: true })
          .eq('tracking_id', id)
        if (error) throw new Error(error.message)
      },
      now: () => Date.now(),
    },
    {
      trackingId,
      bucket: VERIFIED_PHOTO_BUCKET,
      bytes: photo.bytes,
      mime: photo.mime,
      photoHash,
    },
  )

  if (!outcome.ok) return fail(409, outcome.code, outcome.message)

  return reply(200, {
    tracking_id: trackingId,
    bucket: outcome.bucket,
    photo_path: outcome.photoPath,
    already_uploaded: outcome.alreadyUploaded,
  })
}

async function handleCreate(req: Request, db: SupabaseClient): Promise<Reply> {
  const form = await req.formData()
  const trackingId = String(form.get('tracking_id') ?? '').trim()
  if (!TRACKING_PATTERN.test(trackingId)) {
    return fail(400, 'invalid_tracking_id', 'Missing or malformed tracking ID.')
  }

  const description = String(form.get('description') ?? '').trim()
  if (description.length < 5 || description.length > 500) {
    return fail(400, 'invalid_description', 'Describe the fault in 5 to 500 characters.')
  }

  const latitude = Number(form.get('latitude'))
  const longitude = Number(form.get('longitude'))
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return fail(400, 'invalid_location', 'Latitude must be between -90 and 90.')
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return fail(400, 'invalid_location', 'Longitude must be between -180 and 180.')
  }

  const duplicateWarning = String(form.get('duplicate_warning') ?? 'false') === 'true'

  const outcome = await createComplaint(
    {
      loadApproval: (id) => loadApproval(db, id),
      insertComplaint: async (row) => {
        const { error } = await db.from('complaints').insert(row)
        return { error: error ? { code: error.code, message: error.message } : null }
      },
      findComplaint: async (id) => {
        const { data, error } = await db
          .from('complaints')
          .select('tracking_id, photo_path')
          .eq('tracking_id', id)
          .maybeSingle()
        if (error) {
          logServerError('complaint lookup', error.message)
          return null
        }
        return data ?? null
      },
      photoReferenced: async (photoPath) => {
        const { count, error } = await db
          .from('complaints')
          .select('tracking_id', { count: 'exact', head: true })
          .eq('photo_path', photoPath)
        if (error) {
          // Fail safe: assume it is referenced rather than risk deleting it.
          logServerError('photo reference check', error.message)
          return true
        }
        return (count ?? 0) > 0
      },
      removePhoto: async (photoPath) => {
        await db.storage.from(VERIFIED_PHOTO_BUCKET).remove([photoPath])
      },
      deleteApproval: async (id) => {
        const { error } = await db.from('photo_approvals').delete().eq('tracking_id', id)
        if (error) throw new Error(error.message)
      },
      now: () => Date.now(),
    },
    {
      trackingId,
      description,
      photoBucket: VERIFIED_PHOTO_BUCKET,
      latitude,
      longitude,
      duplicateWarning,
    },
  )

  if (!outcome.ok) {
    const status = outcome.code === 'insert_failed' ? 500 : 409
    return fail(status, outcome.code, outcome.message)
  }

  return reply(200, { tracking_id: outcome.trackingId, created: outcome.created })
}

/* ------------------------------------------------------------
 * Entry point
 * ---------------------------------------------------------- */

Deno.serve(async (req: Request) => {
  const allowedOrigins = parseAllowedOrigins(Deno.env.get('ALLOWED_ORIGIN'))
  const cors = corsHeaders(req.headers.get('origin'), allowedOrigins)

  const send = (result: Reply) =>
    new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: cors })
  }
  if (req.method !== 'POST') {
    return send(fail(405, 'method_not_allowed', 'Use POST.'))
  }

  // Reject oversized bodies before multipart parsing buffers them.
  const declaredLength = Number(req.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return send(fail(413, 'photo_too_large', 'That upload is too large. Please choose a smaller photo.'))
  }

  const allowed = publishableKeys()
  if (allowed.length === 0) {
    logServerError('config', 'No publishable or anon key is available to check callers against')
    return send(fail(500, 'server_misconfigured', 'The verification service is not configured.'))
  }
  if (!allowed.includes(presentedKey(req))) {
    return send(fail(401, 'unauthorized', 'Missing or invalid project key.'))
  }

  const db = adminClient()
  if (!db) {
    logServerError('config', 'No service-role key is available')
    return send(fail(500, 'server_misconfigured', 'The verification service is not configured.'))
  }

  const step = new URL(req.url).searchParams.get('step') ?? ''

  try {
    if (step === 'verify') return send(await handleVerify(req, db))
    if (step === 'upload') return send(await handleUpload(req, db))
    if (step === 'create') return send(await handleCreate(req, db))
    return send(fail(400, 'unknown_step', 'Unknown submission step.'))
  } catch (error) {
    logServerError(`step ${step || '(none)'}`, error)
    return send(fail(500, 'server_error', 'Something went wrong on the server. Nothing was saved.'))
  }
})
