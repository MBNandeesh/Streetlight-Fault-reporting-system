// Photo validation on the actual bytes, not the filename or the declared type.
//
// A correct magic number is not proof that the file is a usable photograph. A
// truncated JPEG or a PNG with no image data can still start with the right
// bytes, and sending it to the vision model produces an unreliable answer.
// `isCompleteImage` adds a cheap structural check; it is a corruption gate, not
// the classifier.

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

function indexOfAscii(bytes: Uint8Array, text: string, from = 0): number {
  const needle = Array.from(text, (char) => char.charCodeAt(0))
  const last = bytes.length - needle.length
  for (let index = from; index <= last; index += 1) {
    let matched = true
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (bytes[index + offset] !== needle[offset]) {
        matched = false
        break
      }
    }
    if (matched) return index
  }
  return -1
}

/** True when the file has the structure of a complete image of its declared type. */
export function isCompleteImage(bytes: Uint8Array, mime: ImageType): boolean {
  if (mime === 'image/jpeg') {
    if (bytes.length < 4) return false
    // A JPEG ends with EOI. A truncated upload almost never does.
    if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false
    // Start of frame (SOF0..SOF3, SOF5..SOF15, excluding DHT/JPG/DAC) proves
    // there is real image data, not just a header.
    let hasFrame = false
    for (let index = 2; index + 1 < bytes.length; index += 1) {
      if (bytes[index] !== 0xff) continue
      const marker = bytes[index + 1]
      const isFrame =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      if (isFrame) {
        hasFrame = true
        break
      }
    }
    return hasFrame
  }

  if (mime === 'image/png') {
    // Signature, IHDR as the first chunk, and an IEND close to the end.
    if (indexOfAscii(bytes, 'IHDR', 12) !== 12) return false
    const iend = indexOfAscii(bytes, 'IEND')
    return iend > 12 && bytes.length - iend <= 16
  }

  // WebP: RIFF container with a matching size field and one of the image chunks.
  if (bytes.length < 16) return false
  const declared =
    bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)
  if (declared + 8 > bytes.length) return false
  return (
    indexOfAscii(bytes, 'VP8 ') > 0 ||
    indexOfAscii(bytes, 'VP8L') > 0 ||
    indexOfAscii(bytes, 'VP8X') > 0
  )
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
  if (!isCompleteImage(bytes, mime)) {
    return {
      ok: false,
      status: 415,
      error: 'photo_invalid',
      message: 'That image file looks damaged or incomplete. Please choose another photo.',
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
