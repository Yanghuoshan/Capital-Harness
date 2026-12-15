import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { BAR, check, sha, utc } from './core.ts'
import type { Bar } from './market.ts'

const script = fileURLToPath(new URL('../worker/isolated.py', import.meta.url))
export const workerHash = sha([
  readFileSync(script, 'utf8'),
  readFileSync(new URL('../worker/factors.py', import.meta.url), 'utf8'),
])
export const baseline = sha([workerHash, '20/60', '20%'])
export const candidate = sha([workerHash, '10/50', '20%'])
export function worker<T>(data: unknown): T {
  const input = JSON.stringify(data)
  check(Buffer.byteLength(input) < 4 * 1024 * 1024, 'SNAPSHOT_TOO_LARGE')
  const child = spawnSync('python3', ['-I', '-S', script], {
    input,
    timeout: 5000,
    maxBuffer: 1024 * 1024,
    cwd: '/',
    env: { PATH: process.env.PATH },
    encoding: 'utf8',
    killSignal: 'SIGKILL',
  })
  check(
    !child.error && child.status === 0,
    'ISOLATED_WORKER_FAILED: ' + (child.error?.message ?? child.stderr.slice(-300)),
  )
  return JSON.parse(child.stdout)
}
export function signals(bars: Bar[]) {
  const result = worker<(boolean | null)[]>({
    job: 'signals',
    closes: bars.map((b) => {
      check(Number.isSafeInteger(Number(b.close)), 'PRICE_OUT_OF_RANGE')
      return Number(b.close)
    }),
  })
  check(
    result.length === bars.length &&
      result.every((x, i) => (i < 59 ? x === null : typeof x === 'boolean')),
    'INVALID_SIGNAL',
  )
  return result
}
function shift(time: number, months: number) {
  const t = new Date(time)
  const day = t.getUTCDate()
  t.setUTCDate(1)
  t.setUTCMonth(t.getUTCMonth() + months)
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()
  t.setUTCDate(Math.min(day, last))
  return t.getTime()
}
type Score = { net: number; maxDD: number; fills: number }
export type Window = Record<
  'normal' | 'double' | 'missing' | 'partial' | 'delay',
  { baseline: Score; trial: Score; delta: number }
>
// Use whole week blocks, in integer 1e-8 USDT. The final block in a window can be shorter.
export function interval(blocks: number[], seed: number, trials = 1) {
  if (blocks.length < 4) return null
  const values = Array.from({ length: 2000 }, () => {
    let sum = 0
    for (let i = 0; i < blocks.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      sum += blocks[Math.floor((seed * blocks.length) / 2 ** 32)]
    }
    return sum
  }).sort((a, b) => a - b)
  const k = Math.floor(50 / trials)
  return [values[k], values[1999 - k]]
}
export function training(bars: Bar[]) {
  check(bars.length > 0, 'EMPTY_DATA')
  const start = bars[0].time
  const cutoff = Math.max(start, shift(bars.at(-1)!.time + BAR, -6))
  const visible = bars.filter((b) => b.time < cutoff)
  const windows: number[][] = []
  for (let m = 12; shift(start, m + 3) <= cutoff; m += 3) {
    windows.push([(shift(start, m) - start) / BAR, (shift(start, m + 3) - start) / BAR])
  }
  return { visible, windows, cutoff }
}
export function study(bars: Bar[], fee: number, seed: number, trials = 1) {
  const { visible, windows, cutoff } = training(bars)
  const meta = {
    cutoff: utc(cutoff),
    observations: visible.length,
    dataHash: sha(visible),
    codeHash: candidate,
    seed,
    trials,
    ranges: windows.map(([lo, hi]) => [utc(visible[lo].time), utc(visible[hi - 1].time)]),
  }
  if (windows.length < 4) return { ...meta, status: 'INSUFFICIENT_DATA', windows: [], ci: null }
  const rows = visible.map((b) =>
    [b.close, b.bid, b.ask, b.volume].map((x) => {
      const n = Number(x)
      check(Number.isSafeInteger(n), 'OUT_OF_RANGE')
      return n
    }),
  )
  const result = worker<{ windows: Window[]; blocks: number[] }>({
    job: 'study',
    rows,
    windows,
    fee,
  })
  const scores = result.windows
  check(scores.length === windows.length, 'INCOMPLETE_STUDY')
  const ci = interval(result.blocks, seed, trials)
  const passes =
    scores.filter((w) => w.normal.delta > 0).length >= 3 &&
    scores.reduce((n, w) => n + w.double.delta, 0) > 0 &&
    scores.every((w) => w.normal.trial.maxDD <= w.normal.baseline.maxDD)
  return {
    ...meta,
    windows: scores,
    ci,
    status: passes ? 'SHADOW_ONLY' : 'REJECTED',
    conclusion: ci && ci[0] > 0 && passes ? 'REVIEW' : 'UNCERTAIN',
  }
}
