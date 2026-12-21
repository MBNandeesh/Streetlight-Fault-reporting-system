// Create step: idempotent, concurrency-safe complaint creation.
//
// The dangerous sequence this prevents:
//   two requests use the same approved tracking id -> both pass the approval
//   check -> the first inserts the row -> the second gets 23505 -> the error
//   branch deletes the photo -> the committed complaint now points at a missing
//   object.
// Therefore a duplicate-key error is treated as "someone else already saved
// this", never as a reason to delete anything.

import type { ApprovalView } from './upload.ts'

export type ComplaintRow = {
  tracking_id: string
  description: string
  photo_path: string
  /** The verified bucket, never the legacy writable one. */
  photo_bucket: string
  latitude: number
  longitude: number
  status: 'submitted'
  duplicate_warning: boolean
  ai_category: string
  ai_confidence: number
  ai_reason: string
  review_state: 'not_required' | 'pending'
  review_reasons: string[]
  photo_source: 'camera' | 'gallery'
  photo_server_submitted_at: string
  ai_suspicious_signals: string[]
  ai_decision: string
  duplicate_image_warning: boolean
  duplicate_match_tracking_id: string | null
}

export type InsertResult = { error: { code?: string; message: string } | null }
export type ExistingComplaint = { tracking_id: string; photo_path: string } | null

export type CreateDeps = {
  loadApproval: (trackingId: string) => Promise<ApprovalView | null>
  insertComplaint: (row: ComplaintRow) => Promise<InsertResult>
  findComplaint: (trackingId: string) => Promise<ExistingComplaint>
  /** True when any complaint row already points at this photo path. */
  photoReferenced: (photoPath: string) => Promise<boolean>
  removePhoto: (photoPath: string) => Promise<void>
  deleteApproval: (trackingId: string) => Promise<void>
  now: () => number
}

export type CreateInput = {
  trackingId: string
  description: string
  photoBucket: string
  latitude: number
  longitude: number
  duplicateWarning: boolean
  photoSource?: 'camera' | 'gallery'
  serverSubmittedAt?: string
}

export type CreateOutcome =
  | { ok: true; trackingId: string; created: boolean }
  | {
      ok: false
      code: 'verification_expired' | 'conflict' | 'insert_failed'
      message: string
    }

export const DUPLICATE_KEY = '23505'

async function bestEffort(action: () => Promise<unknown>): Promise<void> {
  try {
    await action()
  } catch {
    // Cleanup that fails must not turn a committed complaint into an error.
  }
}

export async function createComplaint(
  deps: CreateDeps,
  input: CreateInput,
): Promise<CreateOutcome> {
  const approval = await deps.loadApproval(input.trackingId)
  if (!approval || !approval.uploaded) {
    return {
      ok: false,
      code: 'verification_expired',
      message: 'The verified photo is no longer available. Please submit again so the photo can be checked once more.',
    }
  }
  if (new Date(approval.expires_at).getTime() < deps.now()) {
    return {
      ok: false,
      code: 'verification_expired',
      message: 'The photo check expired before the report was saved. Please submit again so the photo can be checked once more.',
    }
  }

  const row: ComplaintRow = {
    tracking_id: input.trackingId,
    description: input.description,
    photo_path: `reports/${input.trackingId}.jpg`,
    photo_bucket: input.photoBucket,
    latitude: input.latitude,
    longitude: input.longitude,
    status: 'submitted',
    duplicate_warning: input.duplicateWarning,
    ai_category: approval.category,
    ai_confidence: approval.confidence,
    ai_reason: approval.reason,
    review_state: approval.ai_decision === 'MANUAL_REVIEW' || approval.requires_manual_review
      ? 'pending'
      : 'not_required',
    review_reasons:
      approval.ai_decision === 'MANUAL_REVIEW' || approval.requires_manual_review
        ? ['AI result requires manual review']
        : [],
    photo_source: input.photoSource ?? 'gallery',
    photo_server_submitted_at: input.serverSubmittedAt ?? new Date(deps.now()).toISOString(),
    ai_suspicious_signals: approval.suspicious_signals ?? [],
    ai_decision: approval.ai_decision ?? 'ACCEPT',
    duplicate_image_warning: approval.duplicate_image_warning ?? false,
    duplicate_match_tracking_id: approval.duplicate_match_tracking_id ?? null,
  }

  const { error } = await deps.insertComplaint(row)

  if (!error) {
    await bestEffort(() => deps.deleteApproval(input.trackingId))
    return { ok: true, trackingId: input.trackingId, created: true }
  }

  if (error.code === DUPLICATE_KEY) {
    // A concurrent request (or a retry) already committed this complaint.
    const existing = await deps.findComplaint(input.trackingId)
    if (existing && existing.photo_path === row.photo_path) {
      return { ok: true, trackingId: input.trackingId, created: false }
    }
    // Same tracking id pointing at a different object would mean a collision.
    // Leave both the row and the object alone and report a soft conflict.
    return {
      ok: false,
      code: 'conflict',
      message: 'This report is already being saved. Check the tracking page in a moment.',
    }
  }

  // Genuine failure. A row may still exist from a race that committed between
  // our insert and this handler, so look before deleting anything.
  const existing = await deps.findComplaint(input.trackingId)
  if (existing) return { ok: true, trackingId: input.trackingId, created: false }

  const referenced = await deps.photoReferenced(row.photo_path)
  if (!referenced) await bestEffort(() => deps.removePhoto(row.photo_path))
  await bestEffort(() => deps.deleteApproval(input.trackingId))

  return {
    ok: false,
    code: 'insert_failed',
    message: 'The report could not be saved. Nothing was kept — please try again, and the photo will be checked once more.',
  }
}
