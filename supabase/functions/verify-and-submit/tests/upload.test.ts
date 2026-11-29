import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isDuplicateObjectError,
  performUpload,
  planUpload,
  photoPathFor,
  type ApprovalView,
  type UploadDeps,
} from '../lib/upload.ts'

const NOW = 1_000_000
const VERIFIED = 'streetlight-photos-verified'

function approval(overrides: Partial<ApprovalView> = {}): ApprovalView {
  return {
    tracking_id: 'SL-ABC234',
    photo_sha256: 'hash-1',
    uploaded: false,
    expires_at: new Date(NOW + 60000).toISOString(),
    category: 'outdoor_streetlight',
    confidence: 0.9,
    reason: 'Streetlight pole beside a road.',
    ...overrides,
  }
}

function makeDeps(overrides: Partial<UploadDeps> = {}) {
  const state = { stores: [] as string[], marked: [] as string[], reads: [] as string[] }
  const deps: UploadDeps = {
    loadApproval: async () => approval(),
    storePhoto: async (bucket, path) => {
      state.stores.push(`${bucket}/${path}`)
      return { error: null }
    },
    readStoredPhotoHash: async (bucket, path) => {
      state.reads.push(`${bucket}/${path}`)
      return 'hash-1'
    },
    markUploaded: async (id) => {
      state.marked.push(id)
    },
    now: () => NOW,
    ...overrides,
  }
  return { deps, state }
}

const input = {
  trackingId: 'SL-ABC234',
  bucket: VERIFIED,
  bytes: new Uint8Array([1, 2, 3]),
  mime: 'image/jpeg',
  photoHash: 'hash-1',
}

test('planUpload covers every state', () => {
  assert.equal(planUpload({ approval: null, photoHash: 'hash-1', nowMs: NOW }), 'missing')
  assert.equal(
    planUpload({
      approval: approval({ expires_at: new Date(NOW - 1).toISOString() }),
      photoHash: 'hash-1',
      nowMs: NOW,
    }),
    'expired',
  )
  assert.equal(planUpload({ approval: approval(), photoHash: 'other', nowMs: NOW }), 'mismatch')
  assert.equal(
    planUpload({ approval: approval({ uploaded: true }), photoHash: 'hash-1', nowMs: NOW }),
    'already',
  )
  assert.equal(planUpload({ approval: approval(), photoHash: 'hash-1', nowMs: NOW }), 'upload')
})

test('first upload writes into the verified bucket only', async () => {
  const { deps, state } = makeDeps()
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.alreadyUploaded, false)
  assert.equal(outcome.ok && outcome.bucket, VERIFIED)
  assert.deepEqual(state.stores, [`${VERIFIED}/${photoPathFor('SL-ABC234')}`])
  assert.ok(
    state.stores.every((entry) => entry.startsWith(`${VERIFIED}/`)),
    'no write may target the legacy bucket',
  )
  assert.deepEqual(state.marked, ['SL-ABC234'])
})

test('repeated upload does not rewrite the stored object', async () => {
  const { deps, state } = makeDeps({ loadApproval: async () => approval({ uploaded: true }) })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.alreadyUploaded, true)
  assert.equal(state.stores.length, 0, 'second upload must not write')
})

test('an approval marked uploaded with a different stored object is a conflict', async () => {
  const { deps, state } = makeDeps({
    loadApproval: async () => approval({ uploaded: true }),
    readStoredPhotoHash: async () => 'hash-of-a-different-image',
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'photo_conflict')
  assert.equal(state.stores.length, 0)
})

test('an unreadable stored object is never assumed to be correct', async () => {
  const { deps } = makeDeps({
    loadApproval: async () => approval({ uploaded: true }),
    readStoredPhotoHash: async () => null,
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'photo_conflict')
})

test('a different image cannot reuse an approval', async () => {
  const { deps, state } = makeDeps()
  const outcome = await performUpload(deps, { ...input, photoHash: 'different-image' })

  assert.equal(outcome.ok === false && outcome.code, 'photo_mismatch')
  assert.equal(state.stores.length, 0)
})

test('an expired approval cannot upload', async () => {
  const { deps, state } = makeDeps({
    loadApproval: async () => approval({ expires_at: new Date(NOW - 1000).toISOString() }),
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'verification_expired')
  assert.equal(state.stores.length, 0)
})

test('a missing approval cannot upload', async () => {
  const { deps, state } = makeDeps({ loadApproval: async () => null })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'approval_missing')
  assert.equal(state.stores.length, 0)
})

test('a retry whose bytes were stored correctly is accepted without rewriting', async () => {
  const { deps, state } = makeDeps({
    storePhoto: async () => ({ error: { message: 'The resource already exists', statusCode: 409 } }),
    readStoredPhotoHash: async () => 'hash-1',
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.alreadyUploaded, true)
  assert.deepEqual(state.marked, ['SL-ABC234'])
})

test('a conflicting object at the target path is refused', async () => {
  const { deps, state } = makeDeps({
    storePhoto: async () => ({ error: { message: 'The resource already exists', statusCode: 409 } }),
    readStoredPhotoHash: async () => 'hash-of-photo-B',
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'photo_conflict')
  assert.deepEqual(state.marked, [], 'a conflict must not mark the approval uploaded')
})

test('an unreadable conflicting object is refused', async () => {
  const { deps, state } = makeDeps({
    storePhoto: async () => ({ error: { message: 'already exists', statusCode: 409 } }),
    readStoredPhotoHash: async () => null,
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'upload_failed')
  assert.deepEqual(state.marked, [])
})

test('a real storage failure is reported, not swallowed', async () => {
  const { deps } = makeDeps({
    storePhoto: async () => ({ error: { message: 'permission denied', statusCode: 403 } }),
  })
  const outcome = await performUpload(deps, input)

  assert.equal(outcome.ok === false && outcome.code, 'upload_failed')
})

test('isDuplicateObjectError recognises the storage conflict', () => {
  assert.equal(isDuplicateObjectError({ message: 'x', statusCode: 409 }), true)
  assert.equal(isDuplicateObjectError({ message: 'The resource already exists' }), true)
  assert.equal(isDuplicateObjectError({ message: 'Duplicate' }), true)
  assert.equal(isDuplicateObjectError({ message: 'network down' }), false)
})
