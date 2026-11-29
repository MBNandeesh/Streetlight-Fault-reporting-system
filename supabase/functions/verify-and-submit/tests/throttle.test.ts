import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claimVerifySlot, purgeExpiredApprovals, type ClaimArgs } from '../lib/throttle.ts'

const ARGS: ClaimArgs = {
  p_ip_hash: 'a'.repeat(64),
  p_limit: 8,
  p_window_seconds: 600,
  p_global_limit: 120,
  p_global_window_seconds: 3600,
  p_retention_hours: 24,
  p_cleanup_batch: 500,
}

test('a true claim is allowed', async () => {
  assert.equal(await claimVerifySlot(async () => ({ data: true, error: null }), ARGS), 'ok')
})

test('a false claim is limited', async () => {
  assert.equal(await claimVerifySlot(async () => ({ data: false, error: null }), ARGS), 'limited')
})

test('a database error fails closed', async () => {
  assert.equal(
    await claimVerifySlot(async () => ({ data: null, error: { message: 'connection refused' } }), ARGS),
    'unavailable',
  )
})

test('a thrown error fails closed', async () => {
  assert.equal(
    await claimVerifySlot(async () => {
      throw new Error('socket hang up')
    }, ARGS),
    'unavailable',
  )
})

test('a non-boolean answer fails closed', async () => {
  assert.equal(await claimVerifySlot(async () => ({ data: 'yes', error: null }), ARGS), 'unavailable')
  assert.equal(await claimVerifySlot(async () => ({ data: null, error: null }), ARGS), 'unavailable')
})

test('the provided arguments are passed through unchanged', async () => {
  let seen: ClaimArgs | null = null
  await claimVerifySlot(async (args) => {
    seen = args
    return { data: true, error: null }
  }, ARGS)
  assert.deepEqual(seen, ARGS)
})

test('approval housekeeping never throws into the request path', async () => {
  await purgeExpiredApprovals(async () => {
    throw new Error('purge exploded')
  })
  await purgeExpiredApprovals(async () => ({ data: 0, error: { message: 'nope' } }))
  assert.ok(true)
})
