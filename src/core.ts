import { createHash } from 'node:crypto'

export const SCALE = 100_000_000n
export const DAY = 86400000
export const BAR = DAY / 6
export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code)
}
export function q(text: string) {
  check(typeof text === 'string' && /^-?\d{1,15}(\.\d{1,8})?$/.test(text), 'INVALID_DECIMAL')
  const [whole, fraction = ''] = text.replace('-', '').split('.')
  return (
    (text.startsWith('-') ? -1n : 1n) * (BigInt(whole) * SCALE + BigInt(fraction.padEnd(8, '0')))
  )
}
export function fmt(x: bigint) {
  const n = x < 0n ? -x : x
  return (x < 0n ? '-' : '') + n / SCALE + '.' + String(n % SCALE).padStart(8, '0')
}
export const min = (a: bigint, b: bigint) => (a < b ? a : b)
export const max = (a: bigint, b: bigint) => (a > b ? a : b)
export const mul = (a: bigint, b: bigint) => (a * b) / SCALE
export const bp = (a: bigint, points: number) => (a * BigInt(points)) / 10000n
export const utc = (ts: number) => new Date(ts).toISOString()
export const json = (x: unknown) =>
  JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? fmt(v) : v))
export const encode = (x: unknown) =>
  JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? { $units: String(v) } : v))
export const decode = <T>(s: string): T =>
  JSON.parse(s, (_, v) =>
    v && typeof v.$units === 'string' && Object.keys(v).length === 1 ? BigInt(v.$units) : v,
  )
export const sha = (x: unknown) =>
  createHash('sha256')
    .update(typeof x === 'string' ? x : encode(x))
    .digest('hex')
export function validId(id: string) {
  check(typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id), 'INVALID_ID')
}
