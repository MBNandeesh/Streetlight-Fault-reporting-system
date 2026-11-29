// Atomic rate-limit claim. The counting, the insert and the bounded cleanup
// all happen inside one SQL function under an advisory lock, so two concurrent
// requests cannot both observe "under the limit" and then both proceed.

export type ClaimArgs = {
  p_ip_hash: string
  p_limit: number
  p_window_seconds: number
  p_global_limit: number
  p_global_window_seconds: number
  p_retention_hours: number
  p_cleanup_batch: number
}

export type ClaimResult = { data: unknown; error: { message: string } | null }
export type ClaimFn = (args: ClaimArgs) => PromiseLike<ClaimResult>

export type ThrottleOutcome = 'ok' | 'limited' | 'unavailable'

/**
 * 'unavailable' means the limiter itself could not be evaluated. Callers must
 * treat that as a refusal (fail closed): the alternative is unlimited paid AI
 * calls whenever the database is unhappy.
 */
export async function claimVerifySlot(claim: ClaimFn, args: ClaimArgs): Promise<ThrottleOutcome> {
  try {
    const { data, error } = await claim(args)
    if (error) return 'unavailable'
    if (data === true) return 'ok'
    if (data === false) return 'limited'
    // Anything other than a boolean is not a usable answer.
    return 'unavailable'
  } catch {
    return 'unavailable'
  }
}

/** Bounded approval cleanup; failures are ignored because it is housekeeping. */
export async function purgeExpiredApprovals(
  purge: (args: { p_batch: number }) => PromiseLike<ClaimResult>,
  batch = 200,
): Promise<void> {
  try {
    await purge({ p_batch: batch })
  } catch {
    // Housekeeping must never fail a citizen's submission.
  }
}
