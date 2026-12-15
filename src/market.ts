import { readFileSync, writeFileSync } from 'node:fs'
import { parquetReadObjects, asyncBufferFromFile } from 'hyparquet'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { BAR, DAY, check, q, fmt, bp, utc } from './core.ts'
import { rules } from './state.ts'

export type Bar = { time: number; close: bigint; bid: bigint; ask: bigint; volume: bigint }
export const validQuote = (b: Bar) =>
  b.bid > 0n &&
  b.ask >= b.bid &&
  b.volume > 0n &&
  b.ask % rules.tick === 0n &&
  b.bid % rules.tick === 0n
export function candle(time: number, close: bigint, volume = q('1')): Bar {
  const half = bp(close, rules.spreadBps)
  return {
    time,
    close,
    bid: ((close - half) / rules.tick) * rules.tick,
    ask: ((close + half + rules.tick - 1n) / rules.tick) * rules.tick,
    volume,
  }
}
export const scenarios = [
  'mixed',
  'bull',
  'bear',
  'flat',
  'jump',
  'missing',
  'fees',
  'blocked',
] as const
export function synthetic(
  days: number,
  seed: number,
  scenario: string = 'mixed',
  start = Date.UTC(2024, 0, 1),
) {
  check(
    scenarios.some((x) => x === scenario) && Number.isInteger(days) && days > 0 && days <= 3650,
    'BAD_SCENARIO',
  )
  let x = seed >>> 0
  const rand = () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return x / 2 ** 32
  }
  let price = 40000
  return Array.from({ length: days * 6 }, (_, i) => {
    const drift =
      scenario === 'bull'
        ? 0.0013
        : scenario === 'bear'
          ? -0.0013
          : 0.00022 + Math.sin(i / 19) * 0.0028
    if (scenario !== 'flat') price *= 1 + drift + (rand() - 0.5) * 0.009
    if (scenario === 'jump' && i === Math.floor(days * 3)) price *= 0.54
    const bar = candle(start + i * BAR, q(Math.max(1, price).toFixed(2)))
    if ((scenario === 'missing' && i % 80 < 5) || (scenario === 'mixed' && i % 231 === 142))
      bar.bid = bar.ask = 0n
    return bar
  })
}
export function validate(bars: Bar[]) {
  check(
    bars.length > 0 && bars.length % 6 === 0 && bars.length <= 3650 * 6 && bars[0].time % DAY === 0,
    'REQUIRE_COMPLETE_UTC_DAYS',
  )
  bars.forEach((b, i) => {
    check(
      b.time === bars[0].time + BAR * i &&
        b.close > 0n &&
        b.volume >= 0n &&
        ((b.bid === 0n && b.ask === 0n) ||
          (b.ask >= b.bid && b.bid > 0n && b.ask % rules.tick === 0n && b.bid % rules.tick === 0n)),
      'BAD_BAR_' + i,
    )
  })
  return bars
}
const cols = ['utc', 'close', 'bid', 'ask', 'volume'] as const
export function saveMarket(path: string, bars: Bar[]) {
  validate(bars)
  const data = parquetWriteBuffer({
    columnData: cols.map((name) => ({
      name,
      type: 'STRING',
      data: bars.map((b) => (name === 'utc' ? utc(b.time) : fmt(b[name]))),
    })),
  })
  writeFileSync(path, new Uint8Array(data), { flag: 'wx' })
}
function parse(row: Record<string, unknown>): Bar {
  const time = Date.parse(String(row.utc))
  check(
    typeof row.utc === 'string' && row.utc.endsWith('Z') && Number.isSafeInteger(time),
    'REQUIRE_UTC',
  )
  const close = q(String(row.close))
  if (row.bid === undefined && row.ask === undefined)
    return candle(time, close, q(String(row.volume ?? '1')))
  return {
    time,
    close,
    bid: q(String(row.bid)),
    ask: q(String(row.ask)),
    volume: q(String(row.volume)),
  }
}
export async function loadMarket(path: string) {
  if (path.endsWith('.csv')) {
    const [header, ...rows] = readFileSync(path, 'utf8').trim().split(/\r?\n/)
    check(
      header === cols.join(',') || header === 'utc,close' || header === 'utc,close,volume',
      'INVALID_HEADER',
    )
    const names = header.split(',')
    return validate(
      rows.map((r) => {
        const values = r.split(',')
        check(names.length === values.length, 'INVALID_CSV')
        return parse(Object.fromEntries(names.map((k, i) => [k, values[i]])))
      }),
    )
  }
  return validate((await parquetReadObjects({ file: await asyncBufferFromFile(path) })).map(parse))
}
