// Strict parsing of the model's structured verdict, and the server-side
// meaning of that verdict. No Deno or network APIs, so this is unit-testable.
//
// The model's own `accepted` flag is never enough. The server decides, using
// the category, that flag, and a confidence threshold configured by the
// operator. A model that claims "accepted: true" for an indoor light is
// rejected here, because the category is checked first.

export type Category =
  | 'outdoor_streetlight'
  | 'indoor_light'
  | 'unrelated'
  | 'screenshot'
  | 'screen_photo'
  | 'printed_photo'
  | 'blurry_insufficient'
  | 'unclear'

export type AiDecision = 'ACCEPT' | 'REJECT' | 'MANUAL_REVIEW'
export type SuspiciousSignal =
  | 'suspected_stock'
  | 'suspected_ai_generated'
  | 'suspected_manipulation'
  | 'none'

export type Verdict = {
  accepted: boolean
  category: Category
  confidence: number
  reason: string
  decision?: AiDecision
  suspicious_signals?: SuspiciousSignal[]
  requires_manual_review?: boolean
}

export type Decision = 'accept' | 'reject' | 'retake' | 'manual_review'

export const CATEGORIES: Category[] = [
  'outdoor_streetlight',
  'indoor_light',
  'unrelated',
  'screenshot',
  'screen_photo',
  'printed_photo',
  'blurry_insufficient',
  'unclear',
]

export const DECISIONS: AiDecision[] = ['ACCEPT', 'REJECT', 'MANUAL_REVIEW']
export const SUSPICIOUS_SIGNALS: SuspiciousSignal[] = [
  'suspected_stock',
  'suspected_ai_generated',
  'suspected_manipulation',
  'none',
]

/**
 * Conservative default. A model's self-reported confidence is not a calibrated
 * probability, so this is deliberately above the 0.5 coin-flip and is measured
 * against real photographs (see eval/README.md) rather than assumed correct.
 */
export const DEFAULT_ACCEPT_CONFIDENCE = 0.7
export const MIN_ACCEPT_CONFIDENCE = 0.5
export const MAX_ACCEPT_CONFIDENCE = 0.95

/**
 * Reads `VERIFY_ACCEPT_CONFIDENCE`, clamped to a sane range. A missing,
 * empty or non-numeric value falls back to the default rather than to 0, which
 * would accept everything.
 */
export function resolveAcceptThreshold(raw?: string | null): number {
  const text = (raw ?? '').trim()
  if (text === '') return DEFAULT_ACCEPT_CONFIDENCE
  const value = Number(text)
  if (!Number.isFinite(value)) return DEFAULT_ACCEPT_CONFIDENCE
  return Math.min(MAX_ACCEPT_CONFIDENCE, Math.max(MIN_ACCEPT_CONFIDENCE, value))
}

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

  const hasNewContract =
    typeof raw.decision === 'string' ||
    Array.isArray(raw.suspicious_signals) ||
    typeof raw.requires_manual_review === 'boolean'

  if (hasNewContract) {
    if (typeof raw.decision !== 'string' || !DECISIONS.includes(raw.decision as AiDecision)) return null
    if (!Array.isArray(raw.suspicious_signals)) return null
    if (!raw.suspicious_signals.every((signal) =>
      typeof signal === 'string' && SUSPICIOUS_SIGNALS.includes(signal as SuspiciousSignal)
    )) return null
    if (typeof raw.requires_manual_review !== 'boolean') return null

    return {
      accepted: raw.accepted,
      category: raw.category as Category,
      confidence: raw.confidence,
      reason: raw.reason.trim().slice(0, 300),
      decision: raw.decision as AiDecision,
      suspicious_signals: raw.suspicious_signals as SuspiciousSignal[],
      requires_manual_review: raw.requires_manual_review,
    }
  }

  return {
    accepted: raw.accepted,
    category: raw.category as Category,
    confidence: raw.confidence,
    reason: raw.reason.trim().slice(0, 300),
  }
}

/**
 * The server, not the client and not the model's own `accepted` flag alone,
 * decides what happens next. Nothing is stored for 'reject' or 'retake'.
 *
 *   indoor_light / unrelated -> reject (choose another photo)
 *   unclear                 -> retake (the photo is not usable evidence)
 *   outdoor_streetlight     -> accept only when the model accepted it AND its
 *                              confidence clears the operator's threshold
 */
export function decideVerdict(
  verdict: Verdict,
  threshold: number = DEFAULT_ACCEPT_CONFIDENCE,
): Decision {
  if (verdict.decision === 'MANUAL_REVIEW' || verdict.requires_manual_review) return 'manual_review'
  if (verdict.decision === 'REJECT') return 'reject'
  if (verdict.decision === 'ACCEPT') {
    if (
      verdict.category === 'outdoor_streetlight'
      && verdict.accepted
      && verdict.confidence >= threshold
    ) return 'accept'
    return 'retake'
  }
  if (verdict.category === 'unclear') return 'retake'
  if (
    verdict.category === 'indoor_light'
    || verdict.category === 'unrelated'
    || verdict.category === 'screenshot'
    || verdict.category === 'screen_photo'
    || verdict.category === 'printed_photo'
  ) return 'reject'
  if (verdict.category === 'blurry_insufficient') return 'retake'
  if (verdict.category === 'outdoor_streetlight') {
    // `accepted: false` from the model is a real signal, not noise: a photo it
    // flags as not accepted must not become evidence because the category
    // slipped through.
    return verdict.accepted && verdict.confidence >= threshold ? 'accept' : 'retake'
  }
  return 'retake'
}
