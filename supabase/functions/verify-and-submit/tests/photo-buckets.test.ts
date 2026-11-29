import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LEGACY_PHOTO_BUCKET,
  photoBucketName,
  VERIFIED_PHOTO_BUCKET,
} from '../../../../src/lib/photoBuckets.js'

test('a legacy complaint (no photo_bucket) resolves to the legacy bucket', () => {
  assert.equal(photoBucketName(undefined), LEGACY_PHOTO_BUCKET)
  assert.equal(photoBucketName(null), LEGACY_PHOTO_BUCKET)
  assert.equal(photoBucketName(''), LEGACY_PHOTO_BUCKET)
})

test('a verified complaint resolves to the verified bucket', () => {
  assert.equal(photoBucketName('streetlight-photos-verified'), VERIFIED_PHOTO_BUCKET)
})

test('an unexpected bucket value falls back to read-only legacy', () => {
  // Never let a stored value send a read to a bucket that does not exist.
  assert.equal(photoBucketName('some-other-bucket'), LEGACY_PHOTO_BUCKET)
  assert.equal(photoBucketName('streetlight-photos-verified '), LEGACY_PHOTO_BUCKET)
})

test('citizen tracking and admin rows use the same path shape in both buckets', () => {
  // track_complaint() and the admin list return photo_path + photo_bucket; the
  // path is identical, only the bucket differs, so old photos keep rendering.
  const path = 'reports/SL-ABC234.jpg'
  assert.equal(`/${photoBucketName(undefined)}/${path}`, `/${LEGACY_PHOTO_BUCKET}/${path}`)
  assert.equal(
    `/${photoBucketName('streetlight-photos-verified')}/${path}`,
    `/${VERIFIED_PHOTO_BUCKET}/${path}`,
  )
})
