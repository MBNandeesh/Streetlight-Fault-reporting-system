import { createClient } from '@supabase/supabase-js'
import { LEGACY_PHOTO_BUCKET } from './photoBuckets'

const url = import.meta.env.VITE_SUPABASE_URL
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

// The app is useless without the backend, so the UI refuses to render
// until both values are present instead of failing with cryptic errors.
export const isConfigured = Boolean(url && anonKey)

export const supabase = isConfigured ? createClient(url, anonKey) : null

// Needed to call the verify-and-submit Edge Function, which expects the
// project key in the `apikey` header (publishable keys are not JWTs).
// The key is public by design; the service-role key never reaches the browser.
export const SUPABASE_URL = url
export const SUPABASE_ANON_KEY = anonKey

// Legacy bucket, kept exported for compatibility. Use photoBucketName(row)
// when resolving a specific complaint's photo.
export const PHOTO_BUCKET = LEGACY_PHOTO_BUCKET
export {
  LEGACY_PHOTO_BUCKET,
  VERIFIED_PHOTO_BUCKET,
  photoBucketName,
} from './photoBuckets'
