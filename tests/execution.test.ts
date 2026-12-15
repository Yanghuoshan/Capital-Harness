import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Book } from '../src/book.ts'
import { BAR, q, DAY } from '../src/core.ts'
import { canBuy, equity, exposure, cap } from '../src/state.ts'
import { candle, synthetic, saveMarket, loadMarket } from '../src/market.ts'
import { submit, mark, orderTimeout, match, runBar } from '../src/execution.ts'
import { signals, study, training, worker } from '../src/worker.ts'

test('T10 unknown survives reopen, no replacement, partial IOC, unique trade', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'btc-')), 'b.sqlite')
  let b = new Book(path, {})
  const first = candle(b.state().time, q('40000'))
  mark(b, first)
  const { id } = submit(b, first, q('20'), 'TEST')
  assert.throws(() => match(b, first, id, 't'), /NEXT_QUOTE/)
  orderTimeout(b)
  const frozen = b.state().order!.held
  b.close()
  b = new Book(path)
  assert.equal(b.state().order?.held, frozen)
  assert.throws(() => submit(b, first, q('20'), 'TEST'), /ORIGINAL/)
  const next = candle(first.time + BAR, q('40200'), q('0.00020'))
  b.tick(next.time)
  mark(b, next)
  assert.throws(() => match(b, next, id, 't'), /ORIGINAL/)
  assert.equal(match(b, next, id, 't', true), true)
  assert.equal(match(b, next, id, 't', true), false)
  assert.equal(b.state().qty, q('0.0002'))
  assert.equal(b.state().order, null)
  assert.deepEqual(
    b.all('SELECT status FROM order_events ORDER BY seq').map((x) => x.status),
    ['INTENT', 'RESERVED', 'SUBMITTED', 'UNKNOWN', 'PARTIAL', 'CANCELED'],
  )
  b.verify()
  b.close()
})
test('T11 cap and step cannot be raised to meet the minimum', () => {
  const b = new Book(':memory:', { capital: { cash: q('6'), c: q('4'), r: 0n } })
  const f = candle(b.state().time, q('40000'))
  mark(b, f)
  assert.equal(submit(b, f, q('100'), 'TEST').denied, 'BELOW_MINIMUM')
  assert.equal(b.state().order, null)
})
test('price gap, risk halts, no duplicate fees or realized gains', () => {
  const b = new Book(':memory:')
  const start = b.state().time
  for (const [i, p] of ['40000', '40000', '20000', '20000'].entries()) {
    runBar(b, candle(start + i * BAR, q(p)), i < 2)
    if (i === 1) assert.ok(exposure(b.state()) <= cap(b.state()))
  }
  const s = b.state()
  assert.equal(s.trades, 2)
  assert.equal(s.qty, 0n)
  assert.equal(s.drawdownHalt, true)
  assert.equal(s.dailyHalt, true)
  assert.equal(equity(s), q('100') + s.realized - s.fees)
  b.tick(start + DAY)
  assert.equal(b.state().dailyHalt, false)
  assert.equal(canBuy(b.state()), false)
  b.verify()
})
test('missing next quote cancels without filling at a stale price', () => {
  const b = new Book(':memory:')
  const first = candle(b.state().time, q('40000'))
  runBar(b, first, true)
  runBar(b, { ...first, time: first.time + BAR, bid: 0n, ask: 0n }, true)
  assert.equal(b.state().order, null)
  assert.equal(b.state().trades, 0)
  assert.equal(canBuy(b.state()), false)
})
test('Parquet round trip, MA warm up and prefix invariance', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'market-')), 'market.parquet')
  const bars = synthetic(90, 5)
  saveMarket(path, bars)
  assert.deepEqual(await loadMarket(path), bars)
  const series = signals(bars)
  assert.deepEqual(series.slice(0, 59), Array(59).fill(null))
  assert.equal(typeof series[59], 'boolean')
  assert.deepEqual(signals(bars.slice(0, 130)), series.slice(0, 130))
})
test('isolation and holdout, 4+ chronological windows and stress tests', () => {
  assert.equal(worker({ job: 'probe' }), 'sealed')
  assert.equal(study(synthetic(90, 1), 10, 1).status, 'INSUFFICIENT_DATA')
  const data = synthetic(930, 1)
  const a = study(data, 10, 1)
  assert.equal(a.windows.length, 4)
  assert.ok(a.windows[0].partial)
  assert.ok(a.ci)
  assert.equal(training(data).visible.at(-1)!.time + BAR, Date.parse(a.cutoff))
  data.at(-1)!.close = q('1')
  assert.deepEqual(study(data, 10, 1), a)
})
test('custodian settles a stopped unknown IOC once without placing a new order', () => {
  const b = new Book(':memory:')
  const bar = candle(b.state().time, q('40000'))
  mark(b, bar)
  const { id } = submit(b, bar, q('20'), 'TEST')
  orderTimeout(b)
  b.stop()
  assert.equal(b.settlement().settlement, 'pending')
  assert.equal(b.resolveOrder(id, q('0.0002'), q('40000')), true)
  assert.equal(b.resolveOrder(id, q('0.0002'), q('40000')), false)
  assert.equal(b.settlement().W, '99.99200000')
  assert.equal(b.settlement().remainingBTC, '0.00020000')
  assert.equal(b.settlement().status, 'STOPPED')
  assert.throws(() => submit(b, bar, q('10'), 'TEST'), /TERMINAL/)
  b.verify()
})
test('drawdown stays latched until human review and preserves maximum loss', () => {
  const b = new Book(':memory:')
  b.fixturePnl(q('-9'))
  b.tick(b.state().time + DAY)
  assert.equal(canBuy(b.state()), false)
  b.review()
  assert.equal(canBuy(b.state()), true)
  assert.equal(b.state().maxDD, q('0.0901'))
})
test('a revoked baseline cannot increase exposure even with an in-flight intent', () => {
  const b = new Book(':memory:')
  const start = b.state().time
  runBar(b, candle(start, q('40000')), true)
  b.db.exec("UPDATE strategies SET status='DISABLED'")
  runBar(b, candle(start + BAR, q('40000')), true)
  assert.equal(b.state().trades, 0)
  assert.equal(b.state().cash, q('80'))
})
