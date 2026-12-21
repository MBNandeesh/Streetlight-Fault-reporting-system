// Server-side perceptual fingerprinting. This module is deliberately isolated
// so unsupported/failed decoding cannot silently turn into a duplicate match.

export const PHASH_SIZE = 9
export const PHASH_BITS = (PHASH_SIZE - 1) * (PHASH_SIZE - 1)
export const PHASH_ALGORITHM = 'dhash-8x8-v1'

export type PerceptualMatch = 'exact' | 'strong' | 'uncertain' | 'none'

export function hammingDistance(a: string, b: string): number {
  if (!/^[01]+$/.test(a) || !/^[01]+$/.test(b) || a.length !== b.length) {
    throw new Error('Perceptual hashes must be binary strings of equal length.')
  }
  let distance = 0
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) distance += 1
  }
  return distance
}

export function classifyPerceptualDistance(distance: number): Exclude<PerceptualMatch, 'exact'> {
  // Conservative defaults: most resized/recompressed copies should land in the
  // strong band; the adjacent uncertain band is never an automatic rejection.
  if (distance <= 8) return 'strong'
  if (distance <= 24) return 'uncertain'
  return 'none'
}

export async function decodeAndFingerprint(bytes: Uint8Array): Promise<string | null> {
  let decoded: { width: number; height: number; data: Uint8Array }
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      const jpegJs = (typeof (globalThis as { Deno?: unknown }).Deno === 'undefined')
        ? await import('jpeg-js')
        : await import('npm:jpeg-js@0.4.4')
      decoded = jpegJs.decode(bytes, {
        useTArray: true,
        formatAsRGBA: true,
        maxResolutionInMP: 40,
        maxMemoryUsageInMB: 128,
      })
    } else if (
      bytes.length >= 8
      && bytes[0] === 0x89
      && String.fromCharCode(...bytes.slice(1, 4)) === 'PNG'
    ) {
      const fastPng = (typeof (globalThis as { Deno?: unknown }).Deno === 'undefined')
        ? await import('fast-png')
        : await import('npm:fast-png@8.0.0')
      const png = fastPng.decode(bytes)
      decoded = { width: png.width, height: png.height, data: rgbaFromPng(png) }
    } else {
      // WebP and unsupported formats are not silently decoded; callers route
      // these photos to manual review.
      return null
    }
  } catch {
    return null
  }

  if (decoded.width * decoded.height > 40_000_000) return null
  const gray = resizeGrayscale(decoded.data, decoded.width, decoded.height, PHASH_SIZE, PHASH_SIZE - 1)
  let hash = ''
  for (let row = 0; row < PHASH_SIZE - 1; row += 1) {
    for (let column = 0; column < PHASH_SIZE - 1; column += 1) {
      const left = gray[row * PHASH_SIZE + column]
      const right = gray[row * PHASH_SIZE + column + 1]
      hash += left < right ? '1' : '0'
    }
  }
  return hash
}

function rgbaFromPng(png: {
  width: number
  height: number
  channels: number
  data: Uint8Array | Uint16Array | Uint8ClampedArray
}): Uint8Array {
  const pixels = png.width * png.height
  const output = new Uint8Array(pixels * 4)
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const source = pixel * png.channels
    const scale = png.data instanceof Uint16Array ? 257 : 1
    const channel = (index: number) => {
      const value = png.data[index] * scale
      return value > 255 ? 255 : value
    }
    output[pixel * 4] = channel(source)
    output[pixel * 4 + 1] =
      png.channels > 1 ? channel(source + 1) : output[pixel * 4]
    output[pixel * 4 + 2] =
      png.channels > 2 ? channel(source + 2) : output[pixel * 4 + 1]
    output[pixel * 4 + 3] =
      png.channels === 2 || png.channels === 4
        ? channel(source + (png.channels - 1))
        : 255
  }
  return output
}

function resizeGrayscale(
  rgba: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): number[] {
  const output: number[] = []
  for (let y = 0; y < targetHeight; y += 1) {
    const sourceY = Math.min(sourceHeight - 1, Math.floor((y + 0.5) * sourceHeight / targetHeight))
    for (let x = 0; x < targetWidth; x += 1) {
      const sourceX = Math.min(sourceWidth - 1, Math.floor((x + 0.5) * sourceWidth / targetWidth))
      const offset = (sourceY * sourceWidth + sourceX) * 4
      output.push(
        Math.round(
          0.299 * rgba[offset]
          + 0.587 * rgba[offset + 1]
          + 0.114 * rgba[offset + 2],
        ),
      )
    }
  }
  return output
}
