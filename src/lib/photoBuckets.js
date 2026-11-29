// Photos live in two buckets during and after the cutover:
//
//   streetlight-photos           legacy rows; readable, no longer writable
//   streetlight-photos-verified  written only by the verify-and-submit function
//
// Complaints record the bucket in `photo_bucket`, so a row written today keeps
// working if the bucket layout changes again. Rows created before that column
// existed resolve to the legacy bucket.

export const LEGACY_PHOTO_BUCKET = 'streetlight-photos'
export const VERIFIED_PHOTO_BUCKET = 'streetlight-photos-verified'

/** Anything that is not the verified bucket is read from the legacy bucket. */
export function photoBucketName(value) {
  return value === VERIFIED_PHOTO_BUCKET ? VERIFIED_PHOTO_BUCKET : LEGACY_PHOTO_BUCKET
}
