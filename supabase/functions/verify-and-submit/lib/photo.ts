// Photo validation on the actual bytes, not the filename or the declared type.

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp'

export const MAX_PHOTO_BYTES = 6 * 1024 * 1024
export const MIN_PHOTO_BYTES = 1024
/** Multipart envelope allowance on top of the photo itself. */
export const MAX_BODY_BYTES = MAX_PHOTO_BYTES + 1024 * 1024

export type PhotoRead =
  | { ok: true; bytes: Uint8Array; mime: ImageType }
  | { ok: false; status: number; error: string; message: string }

export function detectImageType(bytes: Uint8Array): ImageType | null {
  if (bytes.length < 12) return null
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'

  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (png.every((value, index) => bytes[index] === value)) return 'image/png'

  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11])
  if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'

  return null
}

export async function readPhoto(form: FormData): Promise<PhotoRead> {
  const entry = form.get('photo')
  if (!entry || typeof entry === 'string') {
    return { ok: false, status: 400, error: 'photo_required', message: 'No photo was received.' }
  }
  if (entry.size > MAX_PHOTO_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'photo_too_large',
      message: 'That photo is too large. Please choose a smaller one.',
    }
  }
  if (entry.size < MIN_PHOTO_BYTES) {
    return {
      ok: false,
      status: 400,
      error: 'photo_invalid',
      message: 'That file is too small to be a photo.',
    }
  }

  const bytes = new Uint8Array(await entry.arrayBuffer())
  const mime = detectImageType(bytes)
  if (!mime) {
    return {
      ok: false,
      status: 415,
      error: 'photo_invalid',
      message: 'That file is not a JPG, PNG or WebP image.',
    }
  }
  return { ok: true, bytes, mime }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = new Uint8Array(bytes).buffer
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}
