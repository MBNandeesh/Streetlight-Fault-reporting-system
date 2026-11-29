import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createComplaint, type ComplaintRow, type CreateDeps } from '../lib/create.ts'
import type { ApprovalView } from '../lib/upload.ts'

const NOW = 1_000_000

const APPROVAL: ApprovalView = {
  tracking_id: 'SL-ABC234',
  photo_sha256: 'hash-1',
  uploaded: true,
  expires_at: new Date(NOW + 60000).toISOString(),
  category: 'outdoor_streetlight',
  confidence: 0.9,
  reason: 'Streetlight pole beside a road.',
}

const VERIFIED = 'streetlight-photos-verified'

const INPUT = {
  trackingId: 'SL-ABC234',
  description: 'The lamp has not worked for three nights.',
  photoBucket: VERIFIED,
  latitude: 12.9716,
  longitude: 77.5946,
  duplicateWarning: false,
}

function makeDeps(overrides: Partial<CreateDeps> = {}) {
  const state = {
    rows: new Map<string, ComplaintRow>(),
    removed: [] as string[],
    approvalsDeleted: [] as string[],
  }

  const deps: CreateDeps = {
    loadApproval: async () => APPROVAL,
    insertComplaint: async (row) => {
      if (state.rows.has(row.tracking_id)) {
        return { error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
      }
      state.rows.set(row.tracking_id, row)
      return { error: null }
    },
    findComplaint: async (id) => {
      const row = state.rows.get(id)
      return row ? { tracking_id: row.tracking_id, photo_path: row.photo_path } : null
    },
    photoReferenced: async (path) =>
      [...state.rows.values()].some((row) => row.photo_path === path),
    removePhoto: async (path) => {
      state.removed.push(path)
    },
    deleteApproval: async (id) => {
      state.approvalsDeleted.push(id)
    },
    now: () => NOW,
    ...overrides,
  }

  return { deps, state }
}

test('two concurrent creates for one tracking id never delete the photo', async () => {
  const { deps, state } = makeDeps()

  const [first, second] = await Promise.all([
    createComplaint(deps, INPUT),
    createComplaint(deps, INPUT),
  ])

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(first.ok && first.created, true)
  assert.equal(second.ok && second.created, false)

  assert.deepEqual(state.removed, [], 'the committed complaint photo must survive')
  assert.equal(state.rows.size, 1)
  assert.equal(state.approvalsDeleted.length, 1, 'only the winner consumes the approval')
})

test('a sequential duplicate submit is idempotent', async () => {
  const { deps, state } = makeDeps()

  const first = await createComplaint(deps, INPUT)
  const second = await createComplaint(deps, INPUT)

  assert.equal(first.ok && first.created, true)
  assert.equal(second.ok && second.created, false)
  assert.deepEqual(state.removed, [])
})

test('a genuine insert failure cleans up an unreferenced photo', async () => {
  const { deps, state } = makeDeps({
    insertComplaint: async () => ({ error: { code: '42501', message: 'permission denied' } }),
  })

  const outcome = await createComplaint(deps, INPUT)

  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok === false && outcome.code, 'insert_failed')
  assert.deepEqual(state.removed, ['reports/SL-ABC234.jpg'])
  assert.equal(state.approvalsDeleted.length, 1)
  assert.match(
    outcome.ok === false ? outcome.message : '',
    /checked once more/,
    'the citizen is told a fresh AI check will happen',
  )
})

test('a failure never deletes a photo another complaint already references', async () => {
  const { deps, state } = makeDeps({
    insertComplaint: async () => ({ error: { code: '42501', message: 'permission denied' } }),
    photoReferenced: async () => true,
  })

  const outcome = await createComplaint(deps, INPUT)

  assert.equal(outcome.ok === false, true)
  assert.deepEqual(state.removed, [])
})

test('a row committed by a racing request is reported as success, not failure', async () => {
  // The insert reports an unrelated error, but the row is already there.
  const { deps, state } = makeDeps({
    insertComplaint: async () => ({ error: { code: '40001', message: 'serialization failure' } }),
  })
  state.rows.set(INPUT.trackingId, {
    tracking_id: INPUT.trackingId,
    description: INPUT.description,
    photo_path: 'reports/SL-ABC234.jpg',
    photo_bucket: VERIFIED,
    latitude: INPUT.latitude,
    longitude: INPUT.longitude,
    status: 'submitted',
    duplicate_warning: false,
    ai_category: 'outdoor_streetlight',
    ai_confidence: 0.9,
    ai_reason: 'x',
  })

  const outcome = await createComplaint(deps, INPUT)

  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.created, false)
  assert.deepEqual(state.removed, [])
})

test('an expired approval cannot create a complaint', async () => {
  const { deps, state } = makeDeps({
    loadApproval: async () => ({ ...APPROVAL, expires_at: new Date(NOW - 1).toISOString() }),
  })

  const outcome = await createComplaint(deps, INPUT)

  assert.equal(outcome.ok === false && outcome.code, 'verification_expired')
  assert.equal(state.rows.size, 0)
  assert.deepEqual(state.removed, [])
})

test('an approval that was never uploaded cannot create a complaint', async () => {
  const { deps, state } = makeDeps({ loadApproval: async () => ({ ...APPROVAL, uploaded: false }) })

  const outcome = await createComplaint(deps, INPUT)

  assert.equal(outcome.ok === false && outcome.code, 'verification_expired')
  assert.equal(state.rows.size, 0)
})

test('the complaint row is created server-side with status submitted', async () => {
  const { deps, state } = makeDeps()
  await createComplaint(deps, INPUT)

  const row = state.rows.get(INPUT.trackingId)
  assert.ok(row)
  assert.equal(row?.status, 'submitted')
  assert.equal(row?.photo_path, 'reports/SL-ABC234.jpg')
  assert.equal(row?.photo_bucket, VERIFIED, 'complaints must point at the verified bucket')
  assert.equal(row?.ai_category, 'outdoor_streetlight')
})
