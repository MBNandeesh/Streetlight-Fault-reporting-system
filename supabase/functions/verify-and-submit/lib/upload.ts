// Upload step: bind the stored object to the approval and never trust an
// existing object.
//
// Threat this closes (legacy pre-claim):
//   1. attacker verifies photo A and receives tracking id SL-XXXXXX;
//   2. attacker writes photo B to reports/SL-XXXXXX.jpg while the legacy
//      anonymous upload policy is still active;
//   3. if the new handler treated "object already exists" as a successful
//      retry, photo B would become the evidence for the complaint.
//
// Two independent defences:
//   * the verified bucket has no anon/authenticated upload policy at all, so
//     step 2 cannot touch the bucket the complaint points at;
//   * if an object does exist at the target path, its bytes are downloaded and
//     hashed. Only an exact SHA-256 match with the approved photo counts as a
//     retry; anything else is a conflict and creation stays blocked.

export type ApprovalView = {
  tracking_id: string
  photo_sha256: string
  uploaded: boolean
  expires_at: string
  category: string
  confidence: number
  reason: string
  ai_decision?: string
  suspicious_signals?: string[]
  requires_manual_review?: boolean
  perceptual_hash?: string | null
  perceptual_algorithm?: string | null
  capture_session_id?: string | null
  duplicate_image_warning?: boolean
  duplicate_match_tracking_id?: string | null
}

export type UploadPlan = 'upload' | 'already' | 'mismatch' | 'expired' | 'missing'

export function planUpload(input: {
  approval: ApprovalView | null
  photoHash: string
  nowMs: number
}): UploadPlan {
  if (!input.approval) return 'missing'
  if (new Date(input.approval.expires_at).getTime() < input.nowMs) return 'expired'
  if (input.approval.photo_sha256 !== input.photoHash) return 'mismatch'
  if (input.approval.uploaded) return 'already'
  return 'upload'
}

export type StoreResult = {
  error: { message: string; statusCode?: string | number } | null
}

export type UploadDeps = {
  loadApproval: (trackingId: string) => Promise<ApprovalView | null>
  storePhoto: (
    bucket: string,
    path: string,
    bytes: Uint8Array,
    mime: string,
  ) => Promise<StoreResult>
  /** SHA-256 of the stored object, or null when it cannot be read. */
  readStoredPhotoHash: (bucket: string, path: string) => Promise<string | null>
  markUploaded: (trackingId: string) => Promise<void>
  now: () => number
}

export type UploadInput = {
  trackingId: string
  bucket: string
  bytes: Uint8Array
  mime: string
  photoHash: string
}

export type UploadOutcome =
  | { ok: true; photoPath: string; bucket: string; alreadyUploaded: boolean }
  | { ok: false; code: string; message: string }

export function photoPathFor(trackingId: string): string {
  return `reports/${trackingId}.jpg`
}

export function isDuplicateObjectError(error: {
  message: string
  statusCode?: string | number
}): boolean {
  const status = Number(error.statusCode)
  if (status === 409) return true
  const message = (error.message || '').toLowerCase()
  return message.includes('already exists') || message.includes('duplicate')
}

export async function performUpload(
  deps: UploadDeps,
  input: UploadInput,
): Promise<UploadOutcome> {
  const approval = await deps.loadApproval(input.trackingId)
  const plan = planUpload({ approval, photoHash: input.photoHash, nowMs: deps.now() })
  const photoPath = photoPathFor(input.trackingId)

  if (plan === 'missing') {
    return {
      ok: false,
      code: 'approval_missing',
      message: 'That photo has not been verified. Please submit the report again.',
    }
  }
  if (plan === 'expired') {
    return {
      ok: false,
      code: 'verification_expired',
      message: 'The photo check expired. Please submit again so the photo can be checked once more.',
    }
  }
  if (plan === 'mismatch') {
    return {
      ok: false,
      code: 'photo_mismatch',
      message: 'The photo changed after it was checked. Please submit the report again.',
    }
  }

  if (plan === 'already') {
    // Do not reuse the object blindly: confirm the stored bytes are the
    // approved ones before reporting success.
    const storedHash = await deps.readStoredPhotoHash(input.bucket, photoPath)
    if (storedHash === input.photoHash) {
      return { ok: true, photoPath, bucket: input.bucket, alreadyUploaded: true }
    }
    return {
      ok: false,
      code: 'photo_conflict',
      message:
        'The stored photo does not match the photo that was checked. Please submit the report again.',
    }
  }

  const { error } = await deps.storePhoto(input.bucket, photoPath, input.bytes, input.mime)

  if (error && !isDuplicateObjectError(error)) {
    return {
      ok: false,
      code: 'upload_failed',
      message: 'The photo could not be stored. Nothing was saved — please try again.',
    }
  }

  if (error) {
    // An object exists at the target path. That can only be a retry of this
    // same upload, but prove it by content before continuing.
    const storedHash = await deps.readStoredPhotoHash(input.bucket, photoPath)
    if (storedHash === null) {
      return {
        ok: false,
        code: 'upload_failed',
        message: 'The photo could not be confirmed. Nothing was saved — please try again.',
      }
    }
    if (storedHash !== input.photoHash) {
      return {
        ok: false,
        code: 'photo_conflict',
        message:
          'A different image is already stored for this report. Please submit the report again.',
      }
    }
  }

  try {
    await deps.markUploaded(input.trackingId)
  } catch {
    // The object is stored and matches; the create step re-checks `uploaded`.
  }

  return { ok: true, photoPath, bucket: input.bucket, alreadyUploaded: Boolean(error) }
}
