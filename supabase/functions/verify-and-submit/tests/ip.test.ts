import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isValidIp, resolveClientIp, UNKNOWN_IP } from '../lib/ip.ts'

function reader(map: Record<string, string>) {
  return (name: string) => map[name.toLowerCase()] ?? null
}

test('uses the platform-set cf-connecting-ip header', () => {
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7')
})

test('spoofed x-forwarded-for is ignored completely', () => {
  assert.equal(resolveClientIp(reader({ 'x-forwarded-for': '1.2.3.4' })), UNKNOWN_IP)
})

test('rotating x-forwarded-for cannot rotate the rate-limit identity', () => {
  const first = resolveClientIp(
    reader({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }),
  )
  const second = resolveClientIp(
    reader({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '8.8.8.8' }),
  )
  const third = resolveClientIp(
    reader({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '9.9.9.9, 203.0.113.7' }),
  )
  assert.equal(first, '203.0.113.7')
  assert.equal(first, second)
  assert.equal(second, third)
})

test('a comma-supplied trusted header is rejected rather than parsed', () => {
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': '1.1.1.1, 2.2.2.2' })), UNKNOWN_IP)
})

test('missing IP information falls back to one shared bucket', () => {
  assert.equal(resolveClientIp(reader({})), UNKNOWN_IP)
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': '   ' })), UNKNOWN_IP)
})

test('invalid trusted values are rejected', () => {
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': 'not-an-ip' })), UNKNOWN_IP)
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': '999.1.1.1' })), UNKNOWN_IP)
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': ':' })), UNKNOWN_IP)
})

test('IPv6 addresses are accepted', () => {
  assert.equal(resolveClientIp(reader({ 'cf-connecting-ip': '2001:db8::1' })), '2001:db8::1')
})

test('a different trusted header can be configured for self-hosting', () => {
  assert.equal(resolveClientIp(reader({ 'x-real-ip': '10.0.0.5' }), 'x-real-ip'), '10.0.0.5')
  // The default header is still not trusted when another is configured.
  assert.equal(
    resolveClientIp(reader({ 'cf-connecting-ip': '10.0.0.6' }), 'x-real-ip'),
    UNKNOWN_IP,
  )
})

test('repeated requests with no IP share one identity', () => {
  const read = reader({})
  const identities = new Set([0, 1, 2, 3, 4].map(() => resolveClientIp(read)))
  assert.equal(identities.size, 1)
  assert.ok(identities.has(UNKNOWN_IP))
})

test('isValidIp sanity checks', () => {
  assert.equal(isValidIp('0.0.0.0'), true)
  assert.equal(isValidIp('255.255.255.255'), true)
  assert.equal(isValidIp('256.0.0.1'), false)
  assert.equal(isValidIp('1.2.3'), false)
  assert.equal(isValidIp(''), false)
  assert.equal(isValidIp('::1'), true)
})
