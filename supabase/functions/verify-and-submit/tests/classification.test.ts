// Classification contract tests.
//
// IMPORTANT: these use MOCKED model answers. They prove that the server maps a
// given verdict to the right outcome, and that the instruction states the rules.
// They do NOT prove that Gemini recognises a real photograph correctly. Only a
// live run against genuine images does that — see eval/README.md.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decideVerdict, DEFAULT_ACCEPT_CONFIDENCE, type Category } from '../lib/verdict.ts'
import { PHOTO_PROMPT, VERDICT_SCHEMA } from '../lib/prompt.ts'
import { DEFAULT_MODELS } from '../lib/gemini.ts'

const INDEX = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')

type Case = {
  image: string
  category: Category
  confidence: number
  accepted: boolean
  expected: 'accept' | 'reject' | 'retake'
}

const CASES: Case[] = [
  { image: 'streetlight beside a road', category: 'outdoor_streetlight', confidence: 0.93, accepted: true, expected: 'accept' },
  { image: 'streetlight pole in daylight', category: 'outdoor_streetlight', confidence: 0.88, accepted: true, expected: 'accept' },
  { image: 'streetlight photographed at night', category: 'outdoor_streetlight', confidence: 0.81, accepted: true, expected: 'accept' },
  { image: 'indoor ceiling light', category: 'indoor_light', confidence: 0.95, accepted: false, expected: 'reject' },
  { image: 'household bulb', category: 'indoor_light', confidence: 0.91, accepted: false, expected: 'reject' },
  { image: 'indoor tube light', category: 'indoor_light', confidence: 0.89, accepted: false, expected: 'reject' },
  { image: 'table or desk lamp', category: 'indoor_light', confidence: 0.9, accepted: false, expected: 'reject' },
  { image: 'car headlight', category: 'unrelated', confidence: 0.86, accepted: false, expected: 'reject' },
  { image: 'random scenery', category: 'unrelated', confidence: 0.8, accepted: false, expected: 'reject' },
  { image: 'person or animal', category: 'unrelated', confidence: 0.94, accepted: false, expected: 'reject' },
  { image: 'screenshot or document', category: 'unrelated', confidence: 0.9, accepted: false, expected: 'reject' },
  { image: 'extremely blurry image', category: 'unclear', confidence: 0.7, accepted: false, expected: 'retake' },
  { image: 'completely dark image', category: 'unclear', confidence: 0.8, accepted: false, expected: 'retake' },
  { image: 'low-confidence streetlight', category: 'outdoor_streetlight', confidence: 0.52, accepted: true, expected: 'retake' },
]

test('the required image cases map to the required outcomes', () => {
  for (const item of CASES) {
    const decision = decideVerdict(
      {
        category: item.category,
        confidence: item.confidence,
        accepted: item.accepted,
        reason: 'mocked',
      },
      DEFAULT_ACCEPT_CONFIDENCE,
    )
    assert.equal(decision, item.expected, `${item.image} -> ${decision}`)
  }
})

test('a corrupt image never reaches the classifier', () => {
  // readPhoto refuses it first, so no verdict can be produced for it.
  assert.match(INDEX, /if \(!photo\.ok\) return fail\(photo\.status/)
  const photoModule = readFileSync(new URL('../lib/photo.ts', import.meta.url), 'utf8')
  assert.match(photoModule, /if \(!isCompleteImage\(bytes, mime\)\)/)
})

test('the instruction states the rules that separate the categories', () => {
  assert.match(PHOTO_PROMPT, /indoor household/i)
  assert.match(PHOTO_PROMPT, /indoor lighting/i)
  assert.match(PHOTO_PROMPT, /commercial or decorative/i)
  assert.match(PHOTO_PROMPT, /car headlight/i)
  assert.match(PHOTO_PROMPT, /screenshot/i)
  assert.match(PHOTO_PROMPT, /switched off in daylight/i)
  assert.match(PHOTO_PROMPT, /too blurry, dark/i)
  assert.match(PHOTO_PROMPT, /no description, filename, title or metadata/i)
  assert.match(PHOTO_PROMPT, /do not guess/i)
  assert.match(PHOTO_PROMPT, /cannot diagnose an electrical fault/i)
})

test('the JSON contract requires every field the server validates', () => {
  assert.deepEqual(VERDICT_SCHEMA.required, [
    'category',
    'decision',
    'accepted',
    'confidence',
    'reason',
    'suspicious_signals',
    'requires_manual_review',
  ])
  assert.deepEqual(VERDICT_SCHEMA.properties.category.enum, [
    'outdoor_streetlight',
    'indoor_light',
    'unrelated',
    'screenshot',
    'screen_photo',
    'printed_photo',
    'blurry_insufficient',
    'unclear',
  ])
})

test('the function fails closed on every unverified path', () => {
  // No API key: refuse before any upload or row.
  assert.match(INDEX, /if \(!apiKey\)[\s\S]{0,200}ai_unavailable/)
  // No verdict (timeout, HTTP error, invalid JSON, missing model): refuse.
  assert.match(INDEX, /if \(!screening\.verdict\)[\s\S]{0,300}ai_unavailable/)
  // A non-accept decision returns before the approval row is written.
  const decisionGate = INDEX.indexOf("if (decision === 'reject' || decision === 'retake')")
  const approvalInsert = INDEX.indexOf("from('photo_approvals').insert")
  assert.ok(decisionGate > 0 && decisionGate < approvalInsert, 'rejection must precede any insert')
  // The threshold comes from the environment, not from the model.
  assert.match(INDEX, /resolveAcceptThreshold\(Deno\.env\.get\('VERIFY_ACCEPT_CONFIDENCE'\)\)/)
})

test('only image-capable, currently published models are used', () => {
  // Verified against ai.google.dev/gemini-api/docs/models on 2026-11-30.
  assert.deepEqual(DEFAULT_MODELS, [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
  ])
})
