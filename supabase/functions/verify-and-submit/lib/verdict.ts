// Strict parsing of the model's structured verdict, and the server-side
// meaning of that verdict. No Deno or network APIs, so this is unit-testable.

export type Category = 'outdoor_streetlight' | 'indoor_light' | 'unrelated' | 'unclear'

export type Verdict = {
  accepted: boolean
  category: Category
  confidence: number
  reason: string
}

export type Decision = 'accept' | 'reject' | 'retake'

export const CATEGORIES: Category[] = [
  'outdoor_streetlight',
  'indoor_light',
  'unrelated',
  'unclear',
]

/** Below this the model is not sure enough to accept the photo. */
export const MIN_CONFIDENCE = 0.6

/** Returns null for anything that is not a complete, well-typed verdict. */
export function parseVerdict(text: string): Verdict | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const raw = value as Record<string, unknown>
  if (typeof raw.accepted !== 'boolean') return null
  if (typeof raw.category !== 'string' || !CATEGORIES.includes(raw.category as Category)) return null
  if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence)) return null
  if (raw.confidence < 0 || raw.confidence > 1) return null
  if (typeof raw.reason !== 'string') return null

  return {
    accepted: raw.accepted,
    category: raw.category as Category,
    confidence: raw.confidence,
    reason: raw.reason.slice(0, 300),
  }
}

/**
 * The server, not the client and not the model's own `accepted` flag alone,
 * decides what happens next. Nothing is stored for 'reject' or 'retake'.
 */
export function decideVerdict(verdict: Verdict): Decision {
  if (verdict.category === 'unclear') return 'retake'
  if (verdict.category === 'indoor_light' || verdict.category === 'unrelated') return 'reject'
  if (verdict.category === 'outdoor_streetlight') {
    return verdict.accepted && verdict.confidence >= MIN_CONFIDENCE ? 'accept' : 'retake'
  }
  return 'retake'
}
