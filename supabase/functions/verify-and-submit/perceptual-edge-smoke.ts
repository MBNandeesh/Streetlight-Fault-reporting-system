// Deployable smoke entrypoint for owner/staging validation.
// Run through the Supabase/Deno environment:
//   deno run --allow-read perceptual-edge-smoke.ts <image>
//
// This script is NOT Edge Runtime validation until executed in a Supabase
// staging function; local execution here was unavailable.

import { decodeAndFingerprint, PHASH_BITS } from './lib/perceptual.ts'

const path = Deno.args[0]
if (!path) {
  console.error('Usage: deno run --allow-read perceptual-edge-smoke.ts <image>')
  Deno.exit(2)
}

const bytes = await Deno.readFile(path)
const hash = await decodeAndFingerprint(bytes)
if (!hash || hash.length !== PHASH_BITS || !/^[01]+$/.test(hash)) {
  console.error('perceptual decoder smoke test failed')
  Deno.exit(1)
}
console.log(`perceptual decoder smoke test passed (${hash.length} bits)`)
