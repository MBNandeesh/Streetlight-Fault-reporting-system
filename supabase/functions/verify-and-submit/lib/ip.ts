// Trusted client-IP resolution for the rate limiter.
//
// Hosted Supabase Edge Functions sit behind Cloudflare, which overwrites
// `cf-connecting-ip` with the address of the socket that reached the edge.
// A caller cannot set it.
//
// `x-forwarded-for` is NOT usable here:
//   * the first hop is whatever the client typed (Cloudflare appends), so it
//     can be rotated per request to get a fresh rate-limit bucket;
//   * the last hop is the gateway that forwarded to the runtime, which would
//     put every caller in one shared bucket.
// So XFF is ignored entirely, and a request with no trusted header falls into
// a single `unknown` bucket. That is deliberately the strict option: callers
// cannot mint new identities, and the global cap still lets legitimate traffic
// through.
//
// A self-hosted deployment whose proxy overwrites a different header can set
// TRUSTED_IP_HEADER. Only do that if the proxy guarantees it is overwritten.

export type HeaderReader = (name: string) => string | null

export const UNKNOWN_IP = 'unknown'
export const DEFAULT_TRUSTED_HEADER = 'cf-connecting-ip'

const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const IPV6 = /^[0-9a-f:]+$/i

export function isValidIp(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (IPV4.test(trimmed)) return true
  if (!trimmed.includes(':') || !IPV6.test(trimmed)) return false
  // A bare "::" or malformed run of colons is not an address.
  if (trimmed === ':' || trimmed === '::' ) return false
  if (trimmed.split(':').length > 9) return false
  return true
}

/** Returns the trusted client IP, or `unknown` when nothing trustworthy exists. */
export function resolveClientIp(
  read: HeaderReader,
  trustedHeader: string = DEFAULT_TRUSTED_HEADER,
): string {
  const header = (trustedHeader || DEFAULT_TRUSTED_HEADER).trim().toLowerCase()
  const raw = read(header)
  if (!raw) return UNKNOWN_IP

  const value = raw.trim()
  if (value === '') return UNKNOWN_IP
  // Cloudflare sends exactly one address. A comma means someone appended to
  // the header, so the value cannot be trusted as a single identity.
  if (value.includes(',')) return UNKNOWN_IP
  if (!isValidIp(value)) return UNKNOWN_IP
  return value
}
