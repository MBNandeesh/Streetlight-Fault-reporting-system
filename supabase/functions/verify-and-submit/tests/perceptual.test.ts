import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decode, encodeJpeg, encodePng } from 'image-js'
import {
  classifyPerceptualDistance,
  decodeAndFingerprint,
  hammingDistance,
  PHASH_BITS,
} from '../lib/perceptual.ts'

const fixture = new Uint8Array(
  readFileSync(new URL('./fixtures/outdoor-streetlight.jpg', import.meta.url)),
)

test('perceptual fingerprints are stable for resized copies', async () => {
  const original = await decodeAndFingerprint(fixture)
  const image = decode(fixture)
  const resized = image.resize({ width: 320, height: 240, preserveAspectRatio: false })
  const copy = await decodeAndFingerprint(encodeJpeg(resized, { quality: 82 }))
  assert.equal(original?.length, PHASH_BITS)
  assert.ok(copy)
  assert.ok(['strong', 'uncertain'].includes(classifyPerceptualDistance(hammingDistance(original!, copy))))
})

test('recompressed and cropped copies remain conservative matches', async () => {
  const original = await decodeAndFingerprint(fixture)
  const image = decode(fixture)
  const recompressed = await decodeAndFingerprint(encodeJpeg(image, { quality: 55 }))
  assert.ok(recompressed)
  assert.ok(['strong', 'uncertain'].includes(
    classifyPerceptualDistance(hammingDistance(original!, recompressed)),
  ))

  const cropped = image.crop({
    origin: { column: 20, row: 20 },
    width: image.width - 40,
    height: image.height - 40,
  })
  const croppedHash = await decodeAndFingerprint(encodePng(cropped))
  assert.ok(croppedHash)
  assert.ok(['strong', 'uncertain'].includes(classifyPerceptualDistance(hammingDistance(original!, croppedHash))))
})

test('slightly edited copies and different images are classified separately', async () => {
  const original = await decodeAndFingerprint(fixture)!
  const image = decode(fixture)
  for (let index = 0; index < 100; index += 1) {
    const x = (index * 17) % image.width
    const y = (index * 29) % image.height
    image.setPixel(x, y, [255, 255, 255])
  }
  const edited = await decodeAndFingerprint(encodePng(image))
  assert.ok(edited)
  assert.ok(hammingDistance(original, edited) <= 10)

  const different = decode(fixture)
  for (let y = 0; y < different.height; y += 1) {
    for (let x = 0; x < different.width; x += 1) {
      different.setPixel(x, y, [(x * 13 + y * 7) % 256, (x * 3 + y * 19) % 256, (x + y) % 256])
    }
  }
  const differentHash = await decodeAndFingerprint(encodePng(different))
  assert.ok(differentHash)
  assert.equal(classifyPerceptualDistance(hammingDistance(original, differentHash)), 'none')
})

test('hamming distance and thresholds are explicit', () => {
  assert.equal(hammingDistance('0000', '0000'), 0)
  assert.equal(hammingDistance('0000', '1111'), 4)
  assert.equal(classifyPerceptualDistance(5), 'strong')
  assert.equal(classifyPerceptualDistance(8), 'strong')
  assert.equal(classifyPerceptualDistance(9), 'uncertain')
  assert.equal(classifyPerceptualDistance(18), 'uncertain')
  assert.equal(classifyPerceptualDistance(24), 'uncertain')
  assert.equal(classifyPerceptualDistance(25), 'none')
})
