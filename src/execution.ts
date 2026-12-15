import { Book } from './book.ts'
import { bp, check, min, max, mul, SCALE, utc, validId, fmt, BAR } from './core.ts'
import {
  cap,
  canBuy,
  equity,
  exposure,
  rules,
  risk,
  available,
  minimum,
  type State,
  type Order,
} from './state.ts'
import { type Bar, validQuote } from './market.ts'

const round = (n: bigint) => (n / rules.step) * rules.step
function affordable(n: bigint, price: bigint, feeBps: number) {
  const conservative = round((n * SCALE * 10000n) / (price * BigInt(10000 + feeBps)))
  const value = mul(conservative + rules.step, price)
  // A fee rounded down to 8 decimals can leave room for the final step.
  return value + bp(value, feeBps) <= n ? conservative + rules.step : conservative
}
function approved(b: Book, s: State) {
  return !!b.one(
    "SELECT hash FROM strategies WHERE hash=? AND status='BASELINE' AND approver IS NOT NULL AND expires_at>?",
    s.cfg.strategyHash,
    s.time,
  )
}
function transition(b: Book, s: State, o: Order, status: string) {
  b.db
    .prepare('UPDATE orders SET status=?,remaining=?,held=? WHERE id=?')
    .run(status, fmt(o.remaining), fmt(o.held), o.id)
  b.db
    .prepare('INSERT INTO order_events(id,status,utc) VALUES(?,?,?)')
    .run(o.id, status, utc(s.time))
}
function cancel(b: Book, s: State, reason: string) {
  const o = s.order
  check(o && o.status !== 'UNKNOWN', 'QUERY_ORIGINAL_ORDER')
  o.held = 0n
  transition(b, s, o, 'CANCELED')
  s.order = null
  s.alerts.push(reason)
}
export function mark(b: Book, bar: Bar) {
  b.change('MARK', (s) => {
    check(bar.time === s.time && bar.close > 0n, 'CLOCK_SKEW')
    s.mark = bar.close
    s.stale = !validQuote(bar)
    if (s.stale) s.alerts.push('NO_QUOTE')
    risk(s)
    return bar
  })
}
export function submit(b: Book, bar: Bar, target: bigint, reason: string) {
  const version = b.state().version
  return b.change(
    'INTENT',
    (s) => {
      check(!s.order, 'QUERY_ORIGINAL_ORDER')
      check(s.time === bar.time && bar.close === s.mark && target >= 0n, 'STALE_MARKET')
      const id = s.id + '-' + s.version
      const safeTarget = min(cap(s), target)
      const buy = safeTarget > exposure(s)
      const side = buy ? 'BUY' : 'SELL'
      const price = buy ? bar.ask : bar.bid
      const room = min(s.cash, max(0n, safeTarget - exposure(s)))
      const qty = !validQuote(bar)
        ? 0n
        : buy
          ? affordable(room, max(s.mark, price), s.cfg.feeBps)
          : round(s.qty - (safeTarget * SCALE) / s.mark)
      const value = mul(qty, price)
      const denied =
        s.stale || !validQuote(bar)
          ? 'NO_QUOTE'
          : s.faults.includes('RISK_OFFLINE') ||
              s.faults.includes('RECONCILE') ||
              (buy && (!canBuy(s) || !approved(b, s)))
            ? 'RISK_DENIED'
            : value < rules.notional
              ? 'BELOW_MINIMUM'
              : ''
      const order: Order = {
        id,
        side,
        qty,
        remaining: qty,
        held: 0n,
        at: s.time,
        status: 'SUBMITTED',
        reason,
      }
      b.db
        .prepare("INSERT INTO orders VALUES(?,?,?,'INTENT',?,?)")
        .run(id, side, fmt(qty), fmt(qty), fmt(0n))
      transition(b, s, order, 'INTENT')
      if (denied) {
        transition(b, s, order, 'REJECTED')
        s.alerts.push(denied)
        return { id, reason, side, denied, target }
      }
      if (buy) order.held = value + bp(value, s.cfg.feeBps)
      s.order = order
      transition(b, s, order, 'RESERVED')
      transition(b, s, order, 'SUBMITTED')
      return { id, side, target, qty, reason, held: order.held }
    },
    version,
  )
}
export function orderTimeout(b: Book) {
  b.change('ORDER_TIMEOUT', (s) => {
    check(s.order, 'NO_ORDER')
    s.order.status = 'UNKNOWN'
    transition(b, s, s.order, 'UNKNOWN')
    return { query: s.order.id }
  })
}
// Simulated IOC. Unknown orders must be resolved explicitly by their original ID.
export function match(b: Book, bar: Bar, id: string, tradeId: string, confirm = false) {
  validId(tradeId)
  if (b.one('SELECT trade_id FROM fills WHERE order_id=? AND trade_id=?', id, tradeId)) return false
  b.change('MATCH', (s) => {
    const o = s.order
    check(o && o.id === id && (o.status === 'UNKNOWN') === confirm, 'QUERY_ORIGINAL_ORDER')
    check(
      bar.time === s.time && s.time >= o.at + BAR && s.mark === bar.close,
      'NEXT_QUOTE_REQUIRED',
    )
    const buy = o.side === 'BUY'
    const price = buy ? bar.ask : bar.bid
    if (o.status === 'UNKNOWN') o.status = 'SUBMITTED'
    if (
      !validQuote(bar) ||
      s.stale ||
      (!confirm && (s.faults.includes('RISK_OFFLINE') || (buy && (!canBuy(s) || !approved(b, s)))))
    ) {
      cancel(b, s, 'NO_EXECUTABLE_QUOTE')
      return { id, skip: true }
    }
    let qty = round(min(o.remaining, bar.volume))
    if (buy) {
      const room = confirm ? o.held : min(o.held, max(0n, cap(s) - exposure(s)))
      qty = min(qty, affordable(room, max(price, s.mark), s.cfg.feeBps))
    }
    const value = mul(qty, price)
    if (value < rules.notional) {
      cancel(b, s, 'BELOW_MINIMUM')
      return { id, skip: true }
    }
    const fee = bp(value, s.cfg.feeBps)
    if (buy) {
      s.cash -= value + fee
      s.qty += qty
      s.cost += value
      o.held -= value + fee
    } else {
      const basis = (s.cost * qty) / s.qty
      s.qty -= qty
      s.cost -= basis
      s.realized += value - basis
      s.cash += value - fee
    }
    s.fees += fee
    s.trades++
    o.remaining -= qty
    b.db
      .prepare('INSERT INTO fills VALUES(?,?,?,?,?)')
      .run(tradeId, id, fmt(qty), fmt(price), fmt(fee))
    if (o.remaining) {
      o.status = 'PARTIAL'
      transition(b, s, o, 'PARTIAL')
      cancel(b, s, 'IOC_REMAINDER')
    } else {
      o.held = 0n
      transition(b, s, o, 'FILLED')
      s.order = null
    }
    return {
      id,
      tradeId,
      side: o.side,
      qty,
      price,
      fee,
      slippage: mul(qty, buy ? price - s.mark : s.mark - price),
    }
  })
  return true
}
export function runBar(b: Book, bar: Bar, signal: boolean | null) {
  b.tick(bar.time)
  if (b.state().terminal) return
  mark(b, bar)
  const pending = b.state().order
  if (pending && pending.status !== 'UNKNOWN') match(b, bar, pending.id, 'ioc')
  const s = b.state()
  if (s.terminal || s.order || s.cfg.group === 'A' || s.pending.length || s.faults.length) return
  const desired = s.cfg.group === 'B' ? true : signal
  const change = desired !== null && desired !== s.signal
  if (change)
    b.change('SIGNAL', (v) => {
      v.signal = desired
      return { desired }
    })
  if (s.qty && available(s) < minimum && !s.pending.length && !s.faults.length)
    submit(b, bar, 0n, 'RECOVER')
  else if (change) submit(b, bar, desired ? bp(equity(s), 2000) : 0n, 'SWITCH')
  else if (exposure(s) > cap(s) && !s.faults.length) submit(b, bar, cap(s), 'REDUCE')
}
