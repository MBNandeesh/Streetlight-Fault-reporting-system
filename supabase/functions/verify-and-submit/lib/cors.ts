// CORS for the citizen-facing verification endpoint.
//
// The endpoint has no cookies and no user session, so the origin check is not a
// data protection control — it stops other sites from spending this project's
// Gemini quota through a visitor's browser.

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://streetlight-fault-reporting-system.vercel.app',
  'https://streetlight-fault-reporting-system-git-fix-c938d6-team-vision-1.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]

export const BASE_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
}

/** `ALLOWED_ORIGIN` accepts a comma-separated list; `*` allows everything. */
export function parseAllowedOrigins(raw: string | null | undefined): string[] {
  const list = (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  return list.length > 0 ? list : DEFAULT_ALLOWED_ORIGINS
}

export function corsHeaders(
  origin: string | null,
  allowed: string[],
): Record<string, string> {
  if (allowed.includes('*')) {
    return { ...BASE_CORS_HEADERS, 'Access-Control-Allow-Origin': '*' }
  }
  // No Origin header: a non-browser caller or a same-origin fetch. CORS does
  // not apply, so no allow-origin header is needed.
  if (!origin) return { ...BASE_CORS_HEADERS }
  if (allowed.includes(origin)) {
    return { ...BASE_CORS_HEADERS, 'Access-Control-Allow-Origin': origin }
  }
  // Unlisted origin: no ACAO header, so the browser blocks the response.
  return { ...BASE_CORS_HEADERS }
}
