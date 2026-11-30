import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { detectImageType, isCompleteImage } from '../lib/photo.ts'

const OUTDOOR = new Uint8Array(
  readFileSync(new URL('./fixtures/outdoor-streetlight.jpg', import.meta.url)),
)
const INDOOR = new Uint8Array(
  readFileSync(new URL('./fixtures/indoor-ceiling-light.jpg', import.meta.url)),
)

test('real JPEG photographs pass the structural check', () => {
  for (const bytes of [OUTDOOR, INDOOR]) {
    assert.equal(detectImageType(bytes), 'image/jpeg')
    assert.equal(isCompleteImage(bytes, 'image/jpeg'), true)
  }
})

test('a truncated JPEG is refused before it can be sent to the model', () => {
  const truncated = OUTDOOR.slice(0, Math.floor(OUTDOOR.length / 2))
  assert.equal(detectImageType(truncated), 'image/jpeg', 'magic bytes still look right')
  assert.equal(isCompleteImage(truncated, 'image/jpeg'), false, 'but the file is damaged')
})

test('header bytes plus an end marker are not a photograph', () => {
  const fake = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0, 0, 0, 0, 0, 0, 0xff, 0xd9])
  assert.equal(detectImageType(fake), 'image/jpeg')
  assert.equal(isCompleteImage(fake, 'image/jpeg'), false, 'no frame data')
})

test('a PNG signature without image data is refused', () => {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const fake = new Uint8Array([...png, 0, 0, 0, 13, ...Array.from('IHDR', (c) => c.charCodeAt(0))])
  assert.equal(detectImageType(fake), 'image/png')
  assert.equal(isCompleteImage(fake, 'image/png'), false)
})

test('text, PDFs and screenshots saved as other formats are refused', () => {
  const text = new Uint8Array(Array.from('%PDF-1.7\nnot an image at all', (c) => c.charCodeAt(0)))
  assert.equal(detectImageType(text), null)

  const screenshot = new Uint8Array(
    Array.from('Screenshot 2026-11-30 at 10.12.44.png', (c) => c.charCodeAt(0)),
  )
  assert.equal(detectImageType(screenshot), null)
})
