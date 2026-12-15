import { Book } from './book.ts'
import { BAR, DAY, bp, check, decode, fmt, min, max, mul, q, SCALE, sha, utc } from './core.ts'
import {
  available,
  canBuy,
  cap,
  closeDay,
  dailyLeft,
  equity,
  exposure,
  minimum,
  risk,
  rules,
  uncertain,
  type State,
} from './state.ts'
import { validQuote, type Bar } from './market.ts'
import { worker, workerHash } from './worker.ts'

type Program = (string | [string, number])[]
type Lab = {
  active: Program
  candidate: Program
  method: string
  methods: Record<string, number[]>
  shadow: null | {
    passed: boolean
    result: { net: number; dd: number; trades: number }
    benchmark: { net: number; dd: number }
  }
  trials: unknown[]
}
type Decision = { signal: boolean; lab: Lab | null }
export type Frame = Record<string, Bar>
const cycle = 180
const price = q('0.008') // 8 bounded trials per symbol
export const universe = ['BTC', 'ETH', 'SOL', 'BNB']
export const portfolioHash = sha({ workerHash, cycle, price, universe, version: 1 })
export function portfolioConfig(
  symbols: string[],
  start: number,
  days: number,
  adaptive = true,
  source = 'local',
) {
  check(
    symbols.length >= 2 &&
      symbols.length <= 4 &&
      new Set(symbols).size === symbols.length &&
      symbols.every((x) => universe.includes(x)),
    'BAD_SYMBOLS',
  )
  return {
    symbols: [...symbols].sort(),
    start,
    days,
    adaptive,
    dataHash: 'paper-' + source,
    strategyHash: portfolioHash,
  }
}
function trade(b: Book, s: State, symbol: string, bar: Bar, target: bigint) {
  const p = s.positions![symbol],
    value = mul(p.qty, p.mark)
  const buy = target > value
  if (buy && !canBuy(s)) return
  const px = buy ? bar.ask : bar.bid
  const limit = buy
    ? min(s.cash, min(target - value, max(0n, cap(s) - exposure(s))))
    : value - target
  const raw = buy
    ? (limit * SCALE * 10000n) / (px * BigInt(10000 + s.cfg.feeBps))
    : p.qty - (target * SCALE) / p.mark
  const qty = (min(raw, bar.volume) / rules.step) * rules.step
  const total = mul(qty, px)
  if (total < rules.notional) {
    s.alerts.push(symbol + '_BELOW_MINIMUM')
    return
  }
  const fee = bp(total, s.cfg.feeBps)
  if (buy) {
    p.qty += qty
    p.cost += total
    s.cash -= total + fee
  } else {
    const basis = (p.cost * qty) / p.qty
    s.realized += total - basis
    p.qty -= qty
    p.cost -= basis
    s.cash += total - fee
  }
  s.trades++
  s.fees += fee
  const id = symbol + ':' + s.version
  b.db
    .prepare("INSERT INTO orders VALUES(?,?,?,'FILLED','0','0')")
    .run(id, buy ? 'BUY' : 'SELL', fmt(qty))
  b.db.prepare('INSERT INTO fills VALUES(? ,?,?,?,?)').run('ioc', id, fmt(qty), fmt(px), fmt(fee))
  risk(s)
  return { symbol, side: buy ? 'BUY' : 'SELL', qty, px, fee }
}
function checkCode(code: Program) {
  check(Array.isArray(code) && code.length <= 9, 'BAD_PROGRAM')
  let depth = 0
  for (const op of code) {
    if (Array.isArray(op)) {
      check(
        op.length === 2 &&
          ['roc', 'mean', 'range', 'channel'].includes(op[0]) &&
          Number.isInteger(op[1]) &&
          op[1] >= 2 &&
          op[1] <= 60,
        'BAD_PROGRAM',
      )
      depth++
    } else {
      check(depth >= 2 && ['add', 'sub', 'min', 'max'].includes(op), 'BAD_PROGRAM')
      depth--
    }
  }
  check(!code.length || depth === 1, 'BAD_PROGRAM')
}
export class Portfolio {
  book: Book
  history: Record<string, number[]> = {}
  labs: Record<string, Lab> = {}
  cursor: number
  constructor(book: Book) {
    this.book = book
    const s = book.state()
    check(s.cfg.symbols && s.cfg.strategyHash === portfolioHash, 'PAPER_VERSION_MISMATCH')
    this.cursor = s.time
    for (const symbol of s.cfg.symbols) this.history[symbol] = []
    const frames = book
      .all("SELECT payload FROM events WHERE type='FRAME' ORDER BY seq DESC LIMIT 540")
      .reverse()
    for (const row of frames) {
      const { data } = decode<{ data: { bars: Frame; labs?: Record<string, Lab> } }>(row.payload)
      for (const symbol of s.cfg.symbols) this.history[symbol].push(Number(data.bars[symbol].close))
      if (data.labs) this.labs = data.labs
    }
    // Research can be suspended longer than the rolling price buffer.
    if (!Object.keys(this.labs).length && frames.length === 540) {
      const latest = book.one(
        "SELECT payload FROM events WHERE type='FRAME' AND json_type(payload,'$.data.labs')='object' ORDER BY seq DESC LIMIT 1",
      )
      if (latest)
        this.labs = decode<{ data: { labs: Record<string, Lab> } }>(latest.payload).data.labs
    }
  }
  step(bars: Frame) {
    const b = this.book,
      s = b.state(),
      symbols = s.cfg.symbols!
    check(!s.terminal && s.time === this.cursor, 'STALE_FRAME')
    check(Object.keys(bars).length === symbols.length, 'INCOMPLETE_FRAME')
    const prices: Record<string, number[]> = {}
    for (const symbol of symbols) {
      const bar = bars[symbol]
      check(
        bar &&
          bar.time === s.time &&
          validQuote(bar) &&
          bar.bid <= bar.close &&
          bar.close <= bar.ask &&
          Number.isSafeInteger(Number(bar.close)),
        'BAD_FRAME_' + symbol,
      )
      prices[symbol] = [...this.history[symbol].slice(-539), Number(bar.close)]
    }
    const n = (s.time - s.cfg.start) / BAR + 1
    const cost = price * BigInt(symbols.length)
    const learn =
      !!s.cfg.adaptive &&
      n >= 360 &&
      n % cycle === 0 &&
      !uncertain(s) &&
      !s.pending.length &&
      s.tier === 'HEALTHY' &&
      available(s) >= cost &&
      dailyLeft(s) >= cost
    const next: Record<string, Lab> = {}
    const targets: Record<string, boolean> = {}
    let failed = false
    try {
      const result = worker<Record<string, Decision>>({
        job: 'portfolio',
        prices,
        prior: this.labs,
        learn,
        seed: s.cfg.seed + n,
      })
      for (const symbol of symbols) {
        const { signal, lab } = result[symbol]
        check(typeof signal === 'boolean', 'BAD_SIGNAL')
        if (learn) {
          check(lab && lab.trials.length === 8, 'BAD_LAB')
          checkCode(lab.candidate)
          checkCode(lab.active)
          const previous = this.labs[symbol]
          if (lab.shadow?.passed) {
            const { result, benchmark } = lab.shadow
            check(
              result.net > Math.max(0, benchmark.net) &&
                result.dd <= benchmark.dd &&
                result.trades >= 2,
              'INVALID_SHADOW',
            )
          }
          if (lab.active.length)
            check(
              !!previous &&
                sha(lab.active) === sha(lab.shadow?.passed ? previous.candidate : previous.active),
              'NOT_SHADOWED',
            )
          next[symbol] = lab
        }
        // An evolved filter can only veto an approved trend, never create leverage.
        const series = prices[symbol]
        const sum = (length: number) => series.slice(-length).reduce((a, x) => a + BigInt(x), 0n)
        const trend = series.length >= 61 && sum(20) * 3n > sum(60)
        targets[symbol] = signal && trend
      }
    } catch {
      failed = true
    }
    const event = b.change(
      'FRAME',
      (v) => {
        const positions = v.positions!
        for (const symbol of symbols) positions[symbol].mark = bars[symbol].close
        v.mark = positions.BTC?.mark ?? 0n
        v.time += BAR
        v.stale = failed
        if (failed) {
          v.alerts.push('WORKER_FAILURE')
          for (const k of Object.keys(targets)) delete targets[k]
        }
        if (learn) {
          // Fixed-price local compute, with no external payment or unresolved usage.
          const id = 'lab-' + n
          b.db.prepare('INSERT INTO tasks VALUES(?,?,?,1,?)').run(id, fmt(cost), fmt(cost), v.time)
          b.db
            .prepare("INSERT INTO reservations VALUES(?,?,?,?,'SETTLED',?)")
            .run(id, id, fmt(cost), fmt(cost), id)
          b.db.prepare("INSERT INTO bills VALUES(?,?,?,'research')").run(id, id, fmt(cost))
          v.c -= cost
          v.research += cost
          v.dayCost += cost
          v.daySpend += cost
        }
        risk(v)
        const approved = b.one(
          "SELECT hash FROM strategies WHERE hash=? AND status='BASELINE' AND expires_at>=?",
          portfolioHash,
          v.time,
        )
        const fills = []
        // Only the previous close's signal can trade. Sell before buying.
        if (!uncertain(v) && !v.pending.length) {
          for (const symbol of symbols) {
            const p = positions[symbol]
            const room = cap(v) / BigInt(symbols.length)
            if (p.qty && (!p.target || available(v) < minimum || mul(p.qty, p.mark) > room)) {
              const f = trade(
                b,
                v,
                symbol,
                bars[symbol],
                p.target && available(v) >= minimum ? room : 0n,
              )
              if (f) fills.push(f)
            }
          }
          for (const symbol of symbols) {
            const p = positions[symbol]
            if (approved && !failed && p.target && !p.signal && !p.qty && canBuy(v)) {
              const room = min(cap(v) / BigInt(symbols.length), bp(equity(v), 1000))
              const f = trade(b, v, symbol, bars[symbol], room)
              if (f) fills.push(f)
            }
            p.signal = p.target
            if (!failed) p.target = targets[symbol]
          }
        }
        v.qty = positions.BTC?.qty ?? 0n
        v.cost = Object.values(positions).reduce((sum, p) => sum + p.cost, 0n)
        if (v.time % DAY === 0) closeDay(v)
        v.lastCheck = v.time + BAR
        return {
          bars,
          targets,
          fills,
          failed,
          labs: learn && !failed ? next : undefined,
          closed: utc(v.time),
        }
      },
      s.version,
    )
    if (event.labs) this.labs = next
    this.history = prices
    this.cursor += BAR
    return event
  }
}
