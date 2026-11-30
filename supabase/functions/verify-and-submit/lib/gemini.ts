// Screening orchestration with a hard total deadline.
//
// The whole screening must finish inside SCREEN_BUDGET_MS. Each model attempt
// gets the smaller of its own cap and whatever remains, so the sum can never
// exceed the budget. At most MAX_MODELS models are tried (the configured one
// plus one fallback), and there is a single attempt per model: a second retry
// on a slow provider only makes the citizen wait longer.

import type { Verdict } from './verdict.ts'

export type AttemptResult = {
  verdict: Verdict | null
  retryable: boolean
  status: number
}

export type Attempt = (model: string, timeoutMs: number) => Promise<AttemptResult>

export type ScreenOutcome = {
  verdict: Verdict | null
  lastStatus: number
  modelsTried: string[]
}

export const DEFAULT_SCREEN_BUDGET_MS = 30000
export const MAX_MODELS = 2
export const ATTEMPT_TIMEOUT_MS = 12000
/** Below this there is no point starting another model. */
export const MIN_ATTEMPT_MS = 1500

/**
 * Models verified against Google's model list (ai.google.dev/gemini-api/docs/models,
 * checked 2026-11-30). Every entry accepts image input and supports structured
 * JSON output. Do not add an ID here without confirming both on that page: a
 * text-only or retired ID would silently force every submission to fail.
 */
export const DEFAULT_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']

export async function screenWithinBudget(options: {
  models: string[]
  budgetMs: number
  now: () => number
  attempt: Attempt
}): Promise<ScreenOutcome> {
  const { models, budgetMs, now, attempt } = options

  const ordered: string[] = []
  for (const model of models) {
    const name = (model || '').trim()
    if (name && !ordered.includes(name)) ordered.push(name)
  }
  const candidates = ordered.slice(0, MAX_MODELS)

  const deadline = now() + budgetMs
  const tried: string[] = []
  let lastStatus = 0

  for (const model of candidates) {
    const remaining = deadline - now()
    if (remaining < MIN_ATTEMPT_MS) break

    const timeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, remaining)
    tried.push(model)

    const result = await attempt(model, timeoutMs)
    lastStatus = result.status
    if (result.verdict) return { verdict: result.verdict, lastStatus, modelsTried: tried }

    // An unparsable or rejected-request response may be model-specific, so the
    // one permitted fallback is still worth trying.
    if (!result.retryable) continue
  }

  return { verdict: null, lastStatus, modelsTried: tried }
}
