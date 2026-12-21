// Real-model evaluation. This calls the Gemini API with the SAME prompt and the
// same server-side decision rule as the Edge Function, then reports accuracy.
//
// It is deliberately kept out of `npm run test:functions`: those tests are
// mocked and offline. This one needs a real key and spends real quota.
//
//   GEMINI_API_KEY=... node supabase/functions/verify-and-submit/eval/run-eval.mjs
//
// Layout: eval/images/<expected category>/<file>, where <expected category> is
// a supported folder name. Files are classified by
// the folder they sit in. Never paste the key into the repository.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PHOTO_PROMPT, VERDICT_SCHEMA } from '../lib/prompt.ts'
import {
  DEFAULT_ACCEPT_CONFIDENCE,
  decideVerdict,
  parseVerdict,
  resolveAcceptThreshold,
} from '../lib/verdict.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const IMAGES = process.env.EVAL_IMAGES || join(HERE, 'images')
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash'
const THRESHOLD = resolveAcceptThreshold(process.env.VERIFY_ACCEPT_CONFIDENCE)
const KEY = process.env.GEMINI_API_KEY
const CATEGORIES = [
  'outdoor_streetlight',
  'indoor_light',
  'unrelated',
  'screenshot',
  'screen_photo',
  'printed_photo',
  'stock_photo',
  'ai_generated',
  'manipulated',
  'blurry',
]

if (!KEY) {
  console.error('GEMINI_API_KEY is not set. Export it in your own terminal; never commit it.')
  process.exit(2)
}

function imageFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries
    .filter((name) => /\.(jpe?g|png|webp)$/i.test(extname(name)))
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
}

async function classify(path) {
  const bytes = readFileSync(path)
  const mime = path.toLowerCase().endsWith('.png')
    ? 'image/png'
    : path.toLowerCase().endsWith('.webp')
      ? 'image/webp'
      : 'image/jpeg'

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: PHOTO_PROMPT },
              { inlineData: { mimeType: mime, data: bytes.toString('base64') } },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 1024,
          responseMimeType: 'application/json',
          responseSchema: VERDICT_SCHEMA,
        },
      }),
      signal: AbortSignal.timeout(30000),
    },
  )

  if (!response.ok) {
    return { error: `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}` }
  }
  const payload = await response.json()
  const text = payload?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text ?? '')
    .join('')
  const verdict = text ? parseVerdict(text) : null
  if (!verdict) return { error: 'no parsable verdict' }
  return { verdict, decision: decideVerdict(verdict, THRESHOLD) }
}

let truePositive = 0
let falsePositive = 0
let falseNegative = 0
let trueNegative = 0
let errors = 0
const rows = []

for (const expected of CATEGORIES) {
  for (const path of imageFiles(join(IMAGES, expected))) {
    const result = await classify(path)
    const name = path.slice(IMAGES.length + 1)
    if (result.error) {
      errors += 1
      rows.push([name, expected, `ERROR: ${result.error}`, 'rejected', 'n/a'])
      continue
    }
    const accepted = result.decision === 'accept'
    const positive = expected === 'outdoor_streetlight'
    if (accepted && positive) truePositive += 1
    else if (accepted && !positive) falsePositive += 1
    else if (!accepted && positive) falseNegative += 1
    else trueNegative += 1

    const correct = accepted === positive ? 'yes' : 'NO'
    rows.push([
      name,
      expected,
      `${result.verdict.category} (${result.verdict.confidence})`,
      accepted ? 'accepted' : 'rejected',
      correct,
    ])
  }
}

const pad = (value, width) => String(value).padEnd(width)
console.log(`\nmodel=${MODEL} threshold=${THRESHOLD}\n`)
console.log(`${pad('image', 42)}${pad('actual', 22)}${pad('ai prediction', 34)}${pad('result', 12)}correct`)
for (const row of rows) {
  console.log(row.map((value, index) => pad(value, [42, 22, 34, 12, 6][index])).join(''))
}

const positives = truePositive + falseNegative
const negatives = trueNegative + falsePositive
const rate = (numerator, denominator) =>
  denominator === 0 ? 'n/a' : `${((100 * numerator) / denominator).toFixed(1)}%`

console.log(`
samples: ${rows.length} (errors: ${errors})
false acceptance rate (FAR): ${rate(falsePositive, negatives)}
false rejection rate (FRR): ${rate(falseNegative, positives)}
precision: ${rate(truePositive, truePositive + falsePositive)}
recall:    ${rate(truePositive, positives)}
`)

const predictedLabels = ['outdoor_streetlight', 'reject_manual_review', 'error']
console.log('confusion matrix (actual rows / binary outcome columns):')
console.log(`${pad('actual', 24)}${pad('accepted', 12)}${pad('not accepted', 14)}${pad('error', 8)}`)
for (const category of CATEGORIES) {
  const categoryRows = rows.filter((row) => row[1] === category)
  const accepted = categoryRows.filter((row) => row[3] === 'accepted').length
  const notAccepted = categoryRows.filter((row) => row[3] !== 'accepted' && !String(row[2]).startsWith('ERROR')).length
  const errored = categoryRows.filter((row) => String(row[2]).startsWith('ERROR')).length
  console.log(`${pad(category, 24)}${pad(accepted, 12)}${pad(notAccepted, 14)}${pad(errored, 8)}`)
}
console.log(`\npredicted labels: ${predictedLabels.join(', ')}`)

process.exit(errors === 0 && falsePositive === 0 && falseNegative === 0 ? 0 : 1)
