import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY, photoBucketName } from './supabase'
import { isValidTrackingId, normalizeTrackingId } from './tracking'
import { DUPLICATE_RADIUS_M, distanceMetres } from './geo'

export { createTrackingId } from './tracking'

/**
 * Complaints store the storage object path (reports/SL-XXXXXX.jpg) and the
 * bucket it lives in, never a URL, so the database can pin the path to the
 * row's own tracking id. The public URL is derived here, at display time.
 *
 * Rows created before `photo_bucket` existed resolve to the legacy bucket.
 */
export function publicPhotoUrl(path, bucket) {
  if (!path) return ''
  return supabase.storage.from(photoBucketName(bucket)).getPublicUrl(path).data.publicUrl
}

// Phone cameras produce 3-8 MB photos. Downscaling to 1280px keeps
// uploads fast on mobile data and stays inside the storage size limit.
const MAX_INPUT_BYTES = 15 * 1024 * 1024
const MAX_EDGE = 1280

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(objectUrl)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error('That image could not be read. Please choose another photo.'))
    }
    image.src = objectUrl
  })
}

async function preparePhoto(file) {
  if (!file) {
    throw new Error('Please add a photo of the faulty streetlight.')
  }
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose an image file (JPG, PNG or WebP).')
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('That photo is larger than 15 MB. Please choose a smaller one.')
  }

  const image = await loadImage(file)
  const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height))
  const width = Math.round(image.width * scale)
  const height = Math.round(image.height * scale)

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  context.drawImage(image, 0, 0, width, height)

  const blob = await new Promise((resolve) =>
    canvas.toBlob((result) => resolve(result), 'image/jpeg', 0.82),
  )
  if (!blob) {
    throw new Error('The photo could not be processed. Please try again.')
  }
  return blob
}

/* ---------------- Duplicate detection ---------------- */

export { DUPLICATE_RADIUS_M } from './geo'
/**
 * Citizen-side pre-check. Runs as SECURITY DEFINER on the database, so the
 * anonymous visitor never gets read access to the complaints table: only a
 * count, the nearest distance and its status come back.
 */
export async function findNearbyOpenReports(latitude, longitude, radiusMetres = DUPLICATE_RADIUS_M) {
  const { data, error } = await supabase.rpc('nearby_open_reports', {
    p_latitude: latitude,
    p_longitude: longitude,
    p_radius_m: radiusMetres,
  })
  if (error) {
    throw new Error(`Could not check for nearby reports: ${error.message}`)
  }
  const row = Array.isArray(data) ? data[0] : data
  if (!row) return { openCount: 0, nearestMetres: null, nearestStatus: null }
  return {
    openCount: row.open_count || 0,
    nearestMetres: row.nearest_m,
    nearestStatus: row.nearest_status || null,
  }
}

/**
 * Admin-side check for one complaint: other unresolved complaints within the
 * radius. Admins may read the table anyway, so this is a plain filtered query
 * with an exact distance calculated in the browser.
 */
export async function listNearbyOpenComplaints(complaint, radiusMetres = DUPLICATE_RADIUS_M) {
  if (!complaint || !Number.isFinite(complaint.latitude) || !Number.isFinite(complaint.longitude)) {
    return []
  }
  const latDelta = radiusMetres / 111320
  const cosLat = Math.max(Math.abs(Math.cos((complaint.latitude * Math.PI) / 180)), 0.01)
  const lngDelta = radiusMetres / (111320 * cosLat)

  const { data, error } = await supabase
    .from('complaints')
    .select('tracking_id, status, description, latitude, longitude, created_at')
    .neq('tracking_id', complaint.tracking_id)
    .not('status', 'in', '("resolved","rejected")')
    .gte('latitude', complaint.latitude - latDelta)
    .lte('latitude', complaint.latitude + latDelta)
    .gte('longitude', complaint.longitude - lngDelta)
    .lte('longitude', complaint.longitude + lngDelta)
    .order('created_at', { ascending: false })
    .limit(10)

  if (error) {
    throw new Error(`Could not check nearby reports: ${error.message}`)
  }

  return (data || [])
    .map((row) => ({
      ...row,
      distance_m: Math.round(
        distanceMetres(complaint.latitude, complaint.longitude, row.latitude, row.longitude),
      ),
    }))
    .filter((row) => row.distance_m <= radiusMetres)
    .sort((a, b) => a.distance_m - b.distance_m)
}

/* ---------------- Server-side submission ---------------- */

export const PHOTO_REJECTED_MESSAGE =
  'This photo does not appear to show an outdoor streetlight. Please take a clear photograph of the faulty streetlight.'

export const PHOTO_INDOOR_MESSAGE =
  'That photo shows an indoor light. Please photograph the streetlight or lamp post outside, beside the road.'

export const PHOTO_RETAKE_MESSAGE = 'Photo unclear. Please upload a clearer streetlight photograph.'

/** Message for a photo the server refused, chosen from the category it returned. */
function rejectionMessage(category) {
  if (category === 'indoor_light') return PHOTO_INDOOR_MESSAGE
  if (category === 'unrelated') return PHOTO_REJECTED_MESSAGE
  return PHOTO_RETAKE_MESSAGE
}

// Server error codes the citizen can act on. Anything else shows its message.
const FUNCTION_ERROR_MESSAGES = {
  photo_required: 'Please add a photo of the faulty streetlight.',
  photo_invalid: 'That file is not a readable JPG, PNG or WebP photo. Please choose another one.',
  photo_too_large: 'That photo is too large. Please choose a smaller one.',
  ai_unavailable:
    'Photo checking is temporarily unavailable, so nothing was saved. Please try again in a moment.',
  not_deployed:
    'Photo checking is not available on this deployment yet, so nothing was saved. Please try again later.',
  rate_limited: 'Too many attempts from this device. Please wait a few minutes and try again.',
  network: 'Could not reach the photo checking service. Check your connection and try again.',
  // Any expired or missing photo check means the photo must be screened again.
  approval_missing:
    'The verified photo is no longer available. Please submit again — the photo will be checked once more.',
  approval_expired:
    'The photo check expired before the report was saved. Please submit again — the photo will be checked once more.',
  verification_expired:
    'The photo check expired before the report was saved. Please submit again — the photo will be checked once more.',
  photo_mismatch: 'The photo changed after it was checked. Please submit the report again.',
  duplicate_photo: 'This image appears to duplicate a previous submission.',
  capture_session_invalid: 'The capture session is invalid, expired or already used. Please start again.',
  capture_session_required: 'Start a valid capture session before verification.',
  conflict: 'This report is already being saved. Open the tracking page in a moment to check it.',
  throttle_unavailable:
    'Photo checking is temporarily unavailable, so nothing was saved. Please try again in a moment.',
  upload_failed: 'The photo could not be stored. Nothing was saved — please try again.',
  insert_failed:
    'The report could not be saved. Nothing was kept — please try again, and the photo will be checked once more.',
  invalid_description: 'Please describe the fault in 5 to 500 characters.',
  invalid_location: 'That location is not valid. Please capture it again.',
}

function submissionError(message, code, category) {
  const error = new Error(message)
  error.code = code
  if (category) error.category = category
  return error
}

/**
 * Calls the verify-and-submit Edge Function. The browser has no direct INSERT
 * or upload permission: this function is the only way a complaint is created.
 *
 * The project key goes in `apikey` (publishable keys are not JWTs), which is
 * how the current Supabase client and docs send it.
 */
async function callSubmissionFunction(step, formData) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw submissionError('The Supabase connection is not configured.', 'not_configured')
  }

  let response
  try {
    response = await fetch(`${SUPABASE_URL}/functions/v1/verify-and-submit?step=${step}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_ANON_KEY },
      body: formData,
    })
  } catch {
    throw submissionError(FUNCTION_ERROR_MESSAGES.network, 'network')
  }

  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok) {
    const code =
      (payload && payload.error) ||
      // The Supabase gateway answers a missing function with {code: NOT_FOUND}.
      (payload && payload.code === 'NOT_FOUND' ? 'not_deployed' : 'server_error')
    const message =
      FUNCTION_ERROR_MESSAGES[code] ||
      (payload && payload.code === 'NOT_FOUND' ? FUNCTION_ERROR_MESSAGES.not_deployed : null) ||
      (payload && payload.message) ||
      `The report could not be saved (error ${response.status}).`
    throw submissionError(message, code)
  }

  return payload || {}
}

/**
 * Verifies the photo with AI, stores it, then creates the complaint. All three
 * steps run on the server; the tracking id only exists once the photo passed.
 * Returns the new tracking id.
 */
export async function submitComplaint({
  description,
  photo,
  latitude,
  longitude,
  duplicateWarning = false,
  photoSource = 'gallery',
  onStage,
}) {
  const report = onStage || (() => {})
  const text = description.trim()
  if (text.length < 5) {
    throw new Error('Please describe the fault in at least 5 characters.')
  }
  if (text.length > 500) {
    throw new Error('The description must be 500 characters or fewer.')
  }
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error('Please capture the streetlight location first.')
  }

  report('preparing')
  const photoBlob = await preparePhoto(photo)
  if (photoSource !== 'camera' && photoSource !== 'gallery') {
    throw new Error('The photo source is invalid.')
  }

  const sessionForm = new FormData()
  sessionForm.append('source', photoSource)
  const session = await callSubmissionFunction('capture-session', sessionForm)
  if (!session.capture_session_id) {
    throw submissionError('A capture session could not be started. Please try again.', 'capture_session_invalid')
  }

  // 1. AI screening. Nothing is stored and no ID is issued unless this passes.
  report('verifying')
  const verifyForm = new FormData()
  verifyForm.append('photo', photoBlob, 'streetlight.jpg')
  verifyForm.append('capture_session_id', session.capture_session_id)
  verifyForm.append('photo_source', photoSource)
  const verdict = await callSubmissionFunction('verify', verifyForm)

  if (verdict.decision === 'reject') {
    throw submissionError(rejectionMessage(verdict.category), 'photo_rejected', verdict.category)
  }
  if (verdict.decision === 'manual_review') {
    // Continue through the secure upload/create flow, but the server marks
    // the complaint pending review and the UI must not call it AI-verified.
  } else if (verdict.decision !== 'accept' || !verdict.tracking_id) {
    throw submissionError(PHOTO_RETAKE_MESSAGE, 'photo_unclear', verdict.category || 'unclear')
  }
  if (!verdict.tracking_id) {
    throw submissionError(PHOTO_RETAKE_MESSAGE, 'photo_unclear', verdict.category || 'unclear')
  }

  const trackingId = verdict.tracking_id

  // 2. Store the verified photo. The server refuses without the approval row.
  report('uploading')
  const uploadForm = new FormData()
  uploadForm.append('tracking_id', trackingId)
  uploadForm.append('photo', photoBlob, 'streetlight.jpg')
  await callSubmissionFunction('upload', uploadForm)

  // 3. Create the complaint. The tracking id and photo path are server-chosen.
  report('saving')
  const createForm = new FormData()
  createForm.append('tracking_id', trackingId)
  createForm.append('description', text)
  createForm.append('latitude', String(latitude))
  createForm.append('longitude', String(longitude))
  createForm.append('duplicate_warning', duplicateWarning === true ? 'true' : 'false')
  createForm.append('photo_source', photoSource)
  await callSubmissionFunction('create', createForm)

  return { trackingId, reviewState: verdict.decision === 'manual_review' ? 'pending' : 'not_required' }
}

/** Public lookup by tracking id. Returns null when nothing matches. */
export async function trackComplaint(trackingId) {
  const id = normalizeTrackingId(trackingId)
  if (!isValidTrackingId(id)) {
    throw new Error('That tracking ID is incomplete. It looks like SL-4K9XQ2: SL- plus 6 characters.')
  }
  const { data, error } = await supabase.rpc('track_complaint', {
    p_tracking_id: id,
  })
  if (error) {
    throw new Error(`Could not look up that report: ${error.message}`)
  }
  return data && data.length > 0 ? data[0] : null
}

/* ---------------- Admin ---------------- */

export function getSession() {
  return supabase.auth.getSession().then(({ data }) => data.session)
}

export function onAuthChange(callback) {
  const { data } = supabase.auth.onAuthStateChange((_event, session) => callback(session))
  return () => data.subscription.unsubscribe()
}

export async function signInAdmin(email, password) {
  const { error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) {
    throw new Error(error.message === 'Invalid login credentials'
      ? 'Wrong email or password.'
      : error.message)
  }
}

export function signOutAdmin() {
  return supabase.auth.signOut()
}

/** True when the signed-in user is listed in public.admin_users. */
export async function checkIsAdmin() {
  const { data, error } = await supabase.rpc('is_admin')
  if (error) {
    throw new Error(`Could not verify admin access: ${error.message}`)
  }
  return data === true
}

export async function listComplaints(status) {
  let query = supabase
    .from('complaints')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(200)

  if (status && status !== 'all') {
    query = query.eq('status', status)
  }

  const { data, error } = await query
  if (error) {
    throw new Error(`Could not load complaints: ${error.message}`)
  }
  return data
}

export async function updateComplaint(trackingId, { status, adminNote, duplicateDecision }) {
  const note = adminNote.trim()
  const { data, error } = await supabase
    .from('complaints')
    .update({
      status,
      admin_note: note === '' ? null : note,
      duplicate_decision: duplicateDecision || null,
    })
    .eq('tracking_id', trackingId)
    .select()
    .single()

  if (error) {
    throw new Error(`Could not update the complaint: ${error.message}`)
  }
  return data
}

export async function setComplaintReview(trackingId, reviewState, reviewReasons = [], reviewNote = null) {
  const { error } = await supabase.rpc('set_complaint_review', {
    p_tracking_id: trackingId,
    p_review_state: reviewState,
    p_review_reasons: reviewReasons,
    p_review_note: reviewNote,
  })
  if (error) throw new Error('Could not record the review decision.')
  const { data, error: reloadError } = await supabase
    .from('complaints')
    .select('*')
    .eq('tracking_id', trackingId)
    .single()
  if (reloadError) throw new Error('The review was recorded but could not be reloaded.')
  return data
}
