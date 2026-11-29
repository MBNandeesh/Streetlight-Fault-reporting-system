import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performUpload, type ApprovalView, type UploadDeps } from '../lib/upload.ts'
import { createComplaint, type ComplaintRow, type CreateDeps } from '../lib/create.ts'
import {
  LEGACY_PHOTO_BUCKET,
  photoBucketName,
  VERIFIED_PHOTO_BUCKET,
} from '../../../../src/lib/photoBuckets.js'

const NOW = 1_000_000
const RECENT = new Date(NOW + 60_000).toISOString()

const PHOTO_A = new Uint8Array([0xff, 0xd8, 0xff, 1, 1, 1]) // the verified streetlight
const PHOTO_B = new Uint8Array([0xff, 0xd8, 0xff, 2, 2, 2]) // the attacker's indoor photo

function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex')
}

/** Two-bucket fake: the legacy bucket is anonymously writable, the verified one is not. */
function makeStorage() {
  const objects = new Map<string, Uint8Array>()
  const key = (bucket: string, path: string) => `${bucket}/${path}`

  return {
    objects,
    key,
    /** What the legacy anonymous upload policy still allows until Phase B. */
    anonymousLegacyUpload(path: string, bytes: Uint8Array) {
      objects.set(key(LEGACY_PHOTO_BUCKET, path), bytes)
    },
    storePhoto: async (bucket: string, path: string, bytes: Uint8Array) => {
      if (objects.has(key(bucket, path))) {
        return { error: { message: 'The resource already exists', statusCode: 409 } }
      }
      objects.set(key(bucket, path), bytes)
      return { error: null }
    },
    readStoredPhotoHash: async (bucket: string, path: string) => {
      const value = objects.get(key(bucket, path))
      return value ? sha(value) : null
    },
  }
}

function approval(photoHash: string, overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    tracking_id: 'SL-ABC234',
    photo_sha256: photoHash,
    uploaded: false,
    expires_at: RECENT,
    category: 'outdoor_streetlight',
    confidence: 0.9,
    reason: 'Streetlight pole beside a road.',
    ...overrides,
  }
}

function createDeps(store: ReturnType<typeof makeStorage>, captured: { row?: ComplaintRow }): CreateDeps {
  const rows = new Map<string, ComplaintRow>()
  return {
    loadApproval: async () => approval(sha(PHOTO_A), { uploaded: true }),
    insertComplaint: async (row) => {
      captured.row = row
      rows.set(row.tracking_id, row)
      return { error: null }
    },
    findComplaint: async (id) => {
      const row = rows.get(id)
      return row ? { tracking_id: row.tracking_id, photo_path: row.photo_path } : null
    },
    photoReferenced: async (path) => [...rows.values()].some((row) => row.photo_path === path),
    removePhoto: async () => undefined,
    deleteApproval: async () => undefined,
    now: () => NOW,
  }
}

const COMPLAINT_INPUT = {
  trackingId: 'SL-ABC234',
  description: 'The lamp has not worked for three nights.',
  photoBucket: VERIFIED_PHOTO_BUCKET,
  latitude: 12.9716,
  longitude: 77.5946,
  duplicateWarning: false,
}

const TARGET_PATH = 'reports/SL-ABC234.jpg'

test('the verified bucket is a different bucket from the legacy one', () => {
  assert.notEqual(VERIFIED_PHOTO_BUCKET, LEGACY_PHOTO_BUCKET)
  assert.equal(photoBucketName(VERIFIED_PHOTO_BUCKET), VERIFIED_PHOTO_BUCKET)
  assert.equal(photoBucketName(LEGACY_PHOTO_BUCKET), LEGACY_PHOTO_BUCKET)
  assert.equal(photoBucketName(undefined), LEGACY_PHOTO_BUCKET)
})

test('legacy pre-claim: photo B planted at the old path never becomes the evidence', async () => {
  const storage = makeStorage()

  // 1. The citizen verifies photo A (approval is bound to sha(A)).
  const approvedHash = sha(PHOTO_A)

  // 2. The attacker writes photo B to the expected legacy path, which the
  //    Phase A migration still permits through the old upload policy.
  storage.anonymousLegacyUpload(TARGET_PATH, PHOTO_B)
  assert.deepEqual(storage.objects.get(storage.key(LEGACY_PHOTO_BUCKET, TARGET_PATH)), PHOTO_B)

  // 3. The Edge Function uploads photo A.
  const uploadDeps: UploadDeps = {
    loadApproval: async () => approval(approvedHash),
    storePhoto: storage.storePhoto,
    readStoredPhotoHash: storage.readStoredPhotoHash,
    markUploaded: async () => undefined,
    now: () => NOW,
  }

  const upload = await performUpload(uploadDeps, {
    trackingId: 'SL-ABC234',
    bucket: VERIFIED_PHOTO_BUCKET,
    bytes: PHOTO_A,
    mime: 'image/jpeg',
    photoHash: approvedHash,
  })

  assert.equal(upload.ok, true, 'upload of the approved photo succeeds')

  // 4. The complaint is created and points at the verified bucket.
  const captured: { row?: ComplaintRow } = {}
  const created = await createComplaint(createDeps(storage, captured), COMPLAINT_INPUT)
  assert.equal(created.ok, true)
  assert.equal(captured.row?.photo_bucket, VERIFIED_PHOTO_BUCKET)

  // The legacy object is untouched and is not referenced by the complaint.
  assert.deepEqual(
    storage.objects.get(storage.key(LEGACY_PHOTO_BUCKET, TARGET_PATH)),
    PHOTO_B,
    'the planted legacy object is left alone',
  )
  assert.notEqual(photoBucketName(captured.row?.photo_bucket), LEGACY_PHOTO_BUCKET)

  const evidenceBucket = photoBucketName(captured.row?.photo_bucket)
  const evidence = storage.objects.get(storage.key(evidenceBucket, captured.row!.photo_path))
  assert.deepEqual(evidence, PHOTO_A, 'the complaint evidence is the approved photo')
  assert.notDeepEqual(evidence, PHOTO_B)
})

test('an object already occupying the verified path with other bytes blocks the complaint', async () => {
  const storage = makeStorage()
  const approvedHash = sha(PHOTO_A)

  // Worst case: something else already sits in the verified bucket at the path.
  storage.objects.set(storage.key(VERIFIED_PHOTO_BUCKET, TARGET_PATH), PHOTO_B)

  const uploadDeps: UploadDeps = {
    loadApproval: async () => approval(approvedHash),
    storePhoto: storage.storePhoto,
    readStoredPhotoHash: storage.readStoredPhotoHash,
    markUploaded: async () => undefined,
    now: () => NOW,
  }

  const upload = await performUpload(uploadDeps, {
    trackingId: 'SL-ABC234',
    bucket: VERIFIED_PHOTO_BUCKET,
    bytes: PHOTO_A,
    mime: 'image/jpeg',
    photoHash: approvedHash,
  })

  assert.equal(upload.ok === false && upload.code, 'photo_conflict')
  assert.ok(!upload.ok)

  // Approval was never marked uploaded, so creation is refused.
  const captured: { row?: ComplaintRow } = {}
  const deps = createDeps(storage, captured)
  deps.loadApproval = async () => approval(approvedHash, { uploaded: false })

  const created = await createComplaint(deps, COMPLAINT_INPUT)
  assert.equal(created.ok, false)
  assert.equal(captured.row, undefined, 'no complaint row may be written')
})

test('a true retry with the same bytes is accepted without a second write', async () => {
  const storage = makeStorage()
  const approvedHash = sha(PHOTO_A)
  storage.objects.set(storage.key(VERIFIED_PHOTO_BUCKET, TARGET_PATH), PHOTO_A)

  const uploadDeps: UploadDeps = {
    loadApproval: async () => approval(approvedHash, { uploaded: true }),
    storePhoto: storage.storePhoto,
    readStoredPhotoHash: storage.readStoredPhotoHash,
    markUploaded: async () => undefined,
    now: () => NOW,
  }

  const upload = await performUpload(uploadDeps, {
    trackingId: 'SL-ABC234',
    bucket: VERIFIED_PHOTO_BUCKET,
    bytes: PHOTO_A,
    mime: 'image/jpeg',
    photoHash: approvedHash,
  })

  assert.equal(upload.ok, true)
  assert.equal(upload.ok && upload.alreadyUploaded, true)
})

test('the upload path never targets the legacy bucket', async () => {
  const storage = makeStorage()
  const buckets: string[] = []
  const approvedHash = sha(PHOTO_A)

  await performUpload(
    {
      loadApproval: async () => approval(approvedHash),
      storePhoto: async (bucket, path, bytes) => {
        buckets.push(bucket)
        return storage.storePhoto(bucket, path, bytes)
      },
      readStoredPhotoHash: storage.readStoredPhotoHash,
      markUploaded: async () => undefined,
      now: () => NOW,
    },
    {
      trackingId: 'SL-ABC234',
      bucket: VERIFIED_PHOTO_BUCKET,
      bytes: PHOTO_A,
      mime: 'image/jpeg',
      photoHash: approvedHash,
    },
  )

  assert.deepEqual(buckets, [VERIFIED_PHOTO_BUCKET])
})
