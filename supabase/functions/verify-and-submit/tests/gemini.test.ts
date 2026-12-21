import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTEMPT_TIMEOUT_MS,
  MAX_MODELS,
  screenWithinBudget,
} from '../lib/gemini.ts'
import type { Verdict } from '../lib/verdict.ts'

const VERDICT: Verdict = {
  accepted: true,
  category: 'outdoor_streetlight',
  confidence: 0.92,
  reason: 'A streetlight pole and lamp beside a road.',
}

test('returns the first verdict and stops screening', async () => {
  const tried: string[] = []
  const outcome = await screenWithinBudget({
    models: ['primary', 'fallback'],
    budgetMs: 30000,
    now: () => 0,
    attempt: async (model) => {
      tried.push(model)
      return { verdict: VERDICT, status: 200, retryable: false }
    },
  })

  assert.deepEqual(tried, ['primary'])
  assert.deepEqual(outcome.verdict, VERDICT)
})

test('tries at most one fallback model', async () => {
  const tried: string[] = []
  const outcome = await screenWithinBudget({
    models: ['primary', 'fallback', 'third'],
    budgetMs: 30000,
    now: () => 0,
    attempt: async (model) => {
      tried.push(model)
      return { verdict: null, status: 503, retryable: true }
    },
  })

  assert.equal(tried.length, MAX_MODELS)
  assert.deepEqual(tried, ['primary', 'fallback'])
  assert.equal(outcome.verdict, null)
  assert.equal(outcome.lastStatus, 503)
})

test('falls back when the first model is unavailable', async () => {
  const tried: string[] = []
  const outcome = await screenWithinBudget({
    models: ['retired-model', 'current-model'],
    budgetMs: 30000,
    now: () => 0,
    attempt: async (model) => {
      tried.push(model)
      if (model === 'retired-model') return { verdict: null, status: 404, retryable: true }
      return { verdict: VERDICT, status: 200, retryable: false }
    },
  })

  assert.deepEqual(tried, ['retired-model', 'current-model'])
  assert.deepEqual(outcome.verdict, VERDICT)
})

test('falls back when the first response is not parsable JSON', async () => {
  const tried: string[] = []
  const outcome = await screenWithinBudget({
    models: ['primary', 'fallback'],
    budgetMs: 30000,
    now: () => 0,
    attempt: async (model) => {
      tried.push(model)
      if (model === 'primary') return { verdict: null, status: 200, retryable: true }
      return { verdict: VERDICT, status: 200, retryable: false }
    },
  })

  assert.deepEqual(tried, ['primary', 'fallback'])
  assert.deepEqual(outcome.verdict, VERDICT)
})

test('per-attempt timeout is capped by the remaining budget', async () => {
  const timeouts: number[] = []
  let clock = 0

  await screenWithinBudget({
    models: ['primary', 'fallback'],
    budgetMs: 35000,
    now: () => clock,
    attempt: async (_model, timeoutMs) => {
      timeouts.push(timeoutMs)
      clock += timeoutMs
      return { verdict: null, status: 504, retryable: true }
    },
  })

  assert.deepEqual(timeouts, [20000, 15000])
  assert.ok(timeouts[0] <= ATTEMPT_TIMEOUT_MS)
  assert.ok(timeouts[1] < ATTEMPT_TIMEOUT_MS)
})

test('total screening time never exceeds the budget', async () => {
  let clock = 0
  const budget = 30000

  await screenWithinBudget({
    models: ['primary', 'fallback'],
    budgetMs: budget,
    now: () => clock,
    attempt: async (_model, timeoutMs) => {
      clock += timeoutMs
      return { verdict: null, status: 504, retryable: true }
    },
  })

  assert.ok(clock <= budget, `screening took ${clock}ms of a ${budget}ms budget`)
})

test('stops when the budget is already exhausted', async () => {
  let clock = 0
  const tried: string[] = []

  const outcome = await screenWithinBudget({
    models: ['primary', 'fallback'],
    budgetMs: 5000,
    now: () => clock,
    attempt: async (model, timeoutMs) => {
      tried.push(model)
      clock += timeoutMs
      return { verdict: null, status: 504, retryable: true }
    },
  })

  assert.equal(tried.length, 1)
  assert.equal(outcome.verdict, null)
})

test('duplicate model ids are screened once', async () => {
  const tried: string[] = []
  await screenWithinBudget({
    models: ['same', 'same'],
    budgetMs: 30000,
    now: () => 0,
    attempt: async (model) => {
      tried.push(model)
      return { verdict: null, status: 500, retryable: true }
    },
  })

  assert.deepEqual(tried, ['same'])
})
