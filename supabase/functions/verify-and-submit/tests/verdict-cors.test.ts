import { test } from 'node:test'
import assert from 'node:assert/strict'
import { corsHeaders, DEFAULT_ALLOWED_ORIGINS, parseAllowedOrigins } from '../lib/cors.ts'
import { decideVerdict, parseVerdict } from '../lib/verdict.ts'

test('default allowlist contains the production domain and local dev', () => {
  assert.ok(DEFAULT_ALLOWED_ORIGINS.includes('https://streetlight-fault-reporting-system.vercel.app'))
  assert.ok(DEFAULT_ALLOWED_ORIGINS.includes('http://localhost:5173'))
})

test('ALLOWED_ORIGIN parsing', () => {
  assert.deepEqual(parseAllowedOrigins('https://a.example, https://b.example'), [
    'https://a.example',
    'https://b.example',
  ])
  assert.deepEqual(parseAllowedOrigins(''), DEFAULT_ALLOWED_ORIGINS)
  assert.deepEqual(parseAllowedOrigins(null), DEFAULT_ALLOWED_ORIGINS)
})

test('an allowed origin is echoed and an unlisted one is not', () => {
  const allowed = parseAllowedOrigins('https://streetlight.example')
  assert.equal(
    corsHeaders('https://streetlight.example', allowed)['Access-Control-Allow-Origin'],
    'https://streetlight.example',
  )
  assert.equal(
    corsHeaders('https://evil.example', allowed)['Access-Control-Allow-Origin'],
    undefined,
  )
})

test('non-browser calls and wildcard configuration', () => {
  assert.equal(corsHeaders(null, ['https://a.example'])['Access-Control-Allow-Origin'], undefined)
  assert.equal(corsHeaders('https://any.example', ['*'])['Access-Control-Allow-Origin'], '*')
})

test('malformed verdicts are rejected', () => {
  const good = { accepted: true, category: 'outdoor_streetlight', confidence: 0.9, reason: 'pole' }
  assert.deepEqual(parseVerdict(JSON.stringify(good)), good)

  const bad = [
    'not json',
    '[]',
    JSON.stringify({ ...good, accepted: 'true' }),
    JSON.stringify({ ...good, category: 'streetlight' }),
    JSON.stringify({ ...good, confidence: 2 }),
    JSON.stringify({ ...good, confidence: Number.NaN }),
    JSON.stringify({ ...good, reason: 42 }),
    JSON.stringify({ accepted: true }),
  ]
  for (const value of bad) assert.equal(parseVerdict(value), null, value)
})

test('the server decision follows the category, not the model flag alone', () => {
  const base = { category: 'outdoor_streetlight' as const, reason: 'x' }
  assert.equal(decideVerdict({ ...base, accepted: true, confidence: 0.9 }), 'accept')
  assert.equal(decideVerdict({ ...base, accepted: false, confidence: 0.9 }), 'retake')
  assert.equal(decideVerdict({ ...base, accepted: true, confidence: 0.4 }), 'retake')
  assert.equal(
    decideVerdict({ accepted: false, confidence: 0.99, reason: 'x', category: 'indoor_light' }),
    'reject',
  )
  assert.equal(
    decideVerdict({ accepted: false, confidence: 0.99, reason: 'x', category: 'unrelated' }),
    'reject',
  )
  assert.equal(
    decideVerdict({ accepted: true, confidence: 0.99, reason: 'x', category: 'unclear' }),
    'retake',
  )
})
