import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_ACCEPT_CONFIDENCE,
  decideVerdict,
  MAX_ACCEPT_CONFIDENCE,
  MIN_ACCEPT_CONFIDENCE,
  parseVerdict,
  resolveAcceptThreshold,
  type Category,
  type Verdict,
} from '../lib/verdict.ts'

function verdict(
  category: Category,
  confidence: number,
  accepted = category === 'outdoor_streetlight',
): Verdict {
  return { category, accepted, confidence, reason: 'Visible pole and lamp beside a road.' }
}

test('the threshold defaults to a conservative value and never reaches 0', () => {
  assert.equal(resolveAcceptThreshold(undefined), DEFAULT_ACCEPT_CONFIDENCE)
  assert.equal(resolveAcceptThreshold(''), DEFAULT_ACCEPT_CONFIDENCE)
  assert.equal(resolveAcceptThreshold('   '), DEFAULT_ACCEPT_CONFIDENCE)
  assert.equal(resolveAcceptThreshold('not-a-number'), DEFAULT_ACCEPT_CONFIDENCE)
  assert.equal(resolveAcceptThreshold('0'), MIN_ACCEPT_CONFIDENCE)
  assert.equal(resolveAcceptThreshold('1'), MAX_ACCEPT_CONFIDENCE)
  assert.equal(resolveAcceptThreshold('0.8'), 0.8)
  assert.ok(DEFAULT_ACCEPT_CONFIDENCE > 0.5)
})

test('only an outdoor streetlight above the threshold is accepted', () => {
  assert.equal(decideVerdict(verdict('outdoor_streetlight', 0.9)), 'accept')
  assert.equal(decideVerdict(verdict('outdoor_streetlight', 0.7), 0.7), 'accept')
  assert.equal(decideVerdict(verdict('outdoor_streetlight', 0.69), 0.7), 'retake')
  assert.equal(decideVerdict(verdict('outdoor_streetlight', 0.55), 0.7), 'retake')
  // A model that says it is not acceptable must not be overruled by the server.
  assert.equal(decideVerdict(verdict('outdoor_streetlight', 0.99, false)), 'retake')
})

test('indoor lights and unrelated photos are rejected, however confident', () => {
  assert.equal(decideVerdict(verdict('indoor_light', 0.99, false)), 'reject')
  assert.equal(decideVerdict(verdict('unrelated', 0.99, false)), 'reject')
  // Even a contradictory model answer cannot turn an indoor light into a report.
  assert.equal(decideVerdict(verdict('indoor_light', 0.99, true)), 'reject')
  assert.equal(decideVerdict(verdict('unrelated', 0.99, true)), 'reject')
})

test('unclear is always a retake, never an acceptance', () => {
  assert.equal(decideVerdict(verdict('unclear', 0.99)), 'retake')
  assert.equal(decideVerdict(verdict('unclear', 0.2)), 'retake')
})

test('an incomplete or malformed verdict is refused rather than defaulted', () => {
  const good = { category: 'outdoor_streetlight', accepted: true, confidence: 0.9, reason: 'x' }
  assert.deepEqual(parseVerdict(JSON.stringify(good)), good)

  const bad = [
    '',
    'Sure! The photo shows a streetlight.',
    '```json\n{"category":"outdoor_streetlight"}\n```',
    '[]',
    'null',
    JSON.stringify({ ...good, category: 'streetlight' }),
    JSON.stringify({ ...good, accepted: 'true' }),
    JSON.stringify({ ...good, confidence: 'high' }),
    JSON.stringify({ ...good, confidence: 2 }),
    JSON.stringify({ ...good, confidence: -0.1 }),
    JSON.stringify({ category: 'outdoor_streetlight', accepted: true, confidence: 0.9 }),
  ]
  for (const value of bad) assert.equal(parseVerdict(value), null, value)
})
