import { BAR, check, q, DAY } from './core.ts'
import { candle, loadMarket, validQuote, type Bar } from './market.ts'
import { universe } from './portfolio.ts'
import { join } from 'node:path'

export async function fetchBars(symbol: string, start: number, count: number, now: number) {
  check(
    universe.includes(symbol) &&
      Number.isInteger(count) &&
      count >= 1 &&
      count <= 1000 &&
      start % BAR === 0 &&
      start + count * BAR <= now,
    'BAD_REQUEST',
  )
  const res = await fetch(
    'https://data-api.binance.vision/api/v3/klines?symbol=' +
      symbol +
      'USDT&interval=4h&startTime=' +
      start +
      '&limit=' +
      count,
    { redirect: 'error', signal: AbortSignal.timeout(15000) },
  )
  check(res.ok, 'MARKET_HTTP_' + res.status)
  const rows = (await res.json()) as unknown[][]
  check(Array.isArray(rows) && rows.length === count, 'MARKET_GAP')
  return rows.map((row, i) => {
    const t = start + i * BAR
    check(row[0] === t && row[6] === t + BAR - 1, 'MARKET_CLOCK')
    return candle(t, q(String(row[4])), q(String(row[5])))
  })
}
export async function batch(
  symbols: string[],
  start: number,
  end: number,
  dir?: string,
  now = Date.now(),
) {
  const count = Math.min(720, Math.floor((Math.min(end, now) - start) / BAR))
  if (count < 1) return []
  const data: Record<string, Bar[]> = {}
  for (const symbol of symbols) {
    check(universe.includes(symbol), 'BAD_SYMBOL')
    if (dir) {
      const rows = await loadMarket(join(dir, symbol + 'USDT.csv'))
      check(rows[0].time % DAY === 0, 'BAD_DATE')
      data[symbol] = rows.filter((b) => b.time >= start).slice(0, count)
    } else data[symbol] = await fetchBars(symbol, start, count, now)
    check(
      data[symbol].length === count &&
        data[symbol].every(
          (b, i) =>
            b.time === start + i * BAR && validQuote(b) && b.bid <= b.close && b.close <= b.ask,
        ),
      'MARKET_GAP',
    )
  }
  return Array.from({ length: count }, (_, i) =>
    Object.fromEntries(symbols.map((k) => [k, data[k][i]])),
  )
}
