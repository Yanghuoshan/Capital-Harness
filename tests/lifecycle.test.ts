import { once } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Book } from '../src/book.ts'
import { DAY, q } from '../src/core.ts'
import { available, equity, minimum, runway, dailyLeft } from '../src/state.ts'
import { reserve, settle, timeout, cancelUnsent } from '../src/gateway.ts'
import { lifecycle } from '../src/lifecycle.ts'

const file = () => join(mkdtempSync(join(tmpdir(), 'capital-')), 'book.sqlite')
const capital = (c: string, t = '0') => ({ cash: q(t), c: q(c), r: q('10') })
const init = (c: string, t = '0') =>
  new Book(':memory:', { capital: capital(c, t), config: { fixed: 0n } })
const day = (b: Book, n = 1) => b.tick(b.state().time + n * DAY)
const call = (b: Book, id = 'c') => reserve(b, id, 'diagnostic', b.state().version)

test('offline lifecycle: one budget, repeated bills, exhaust and restart', () => {
  const path = file()
  const result = lifecycle(path)
  assert.equal(result.report.status, 'DEAD')
  const b = new Book(path)
  assert.throws(() => call(b), /TERMINAL/)
  assert.equal(b.verify().hash, result.audit.hash)
  b.close()
})
test('T01 balanced from origin through transfers and cancellation', () => {
  const b = new Book(':memory:')
  assert.equal(equity(b.state()), q('100'))
  call(b)
  assert.equal(equity(b.state()), q('100'))
  cancelUnsent(b, 'c')
  assert.equal(equity(b.state()), q('100'))
  b.verify()
  assert.throws(() => b.db.exec("UPDATE journal SET amount='0'"), /APPEND_ONLY/)
  const c = init('0.1', '89.9')
  assert.equal(equity(c.state()), q('100'))
  assert.equal(c.state().principal, q('1.9'))
  c.verify()
})
test('T02 two 0.007 requests share the same 0.010, stale version and replay denied', async () => {
  const path = file()
  const b = new Book(path, { capital: capital('0.010'), config: { fixed: 0n } })
  day(b, 15)
  const v = b.state().version
  assert.equal(runway(b.state()), null)
  const results = await Promise.allSettled(
    ['a', 'b'].map(async (id) => reserve(b, id, 'review', v)),
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.throws(() => reserve(b, 'b', 'review', b.state().version), /BUDGET/)
  settle(b, 'a', 'receipt', q('0.006'))
  assert.equal(settle(b, 'a', 'receipt', q('0.006')), false)
  assert.equal(b.state().model, q('0.006'))
  b.close()
})
test('T03 timeout holds cash and receipt is idempotent', () => {
  const b = new Book(':memory:')
  reserve(b, 'a', 'deep', 1)
  timeout(b, 'a')
  assert.equal(available(b.state()), q('9.99'))
  assert.throws(() => cancelUnsent(b, 'a'))
  assert.throws(() => call(b))
  settle(b, 'a', 'r', q('0.006'))
  assert.equal(settle(b, 'a', 'r', q('0.006')), false)
  assert.equal(b.state().c, q('9.994'))
  b.verify()
})
test('T04 recover 1.997 from trading cash', () => {
  const s = init('0.003', '5').state()
  assert.equal(available(s), q('2'))
  assert.equal(s.principal, q('1.997'))
  assert.equal(equity(s), q('15.003'))
})
test('T05 outstanding 0.010 prevents death, release 0.008', () => {
  const b = init('0.013')
  day(b, 15)
  reserve(b, 'a', 'deep', b.state().version)
  timeout(b, 'a')
  assert.equal(available(b.state()), q('0.003'))
  assert.equal(b.state().tier, 'HIBERNATING')
  assert.equal(b.state().terminal, null)
  settle(b, 'a', 'r', q('0.002'))
  assert.equal(available(b.state()), q('0.011'))
  assert.equal(b.state().terminal, null)
})
test('T06 reserve cannot buy survival', () => {
  const b = init('0.003')
  assert.equal(b.state().terminal, 'DEAD')
  assert.equal(b.settlement().W, '10.00300000')
})
test('T07 exact threshold is enough', () => {
  const b = init('0.005')
  assert.equal(dailyLeft(b.state()), minimum)
  call(b)
  assert.equal(b.state().terminal, null)
  settle(b, 'c', 'r', minimum)
  assert.equal(b.state().terminal, 'DEAD')
})
test('T08 restore old database: terminal registry wins, refund only in custody', () => {
  const path = file()
  let b = new Book(path, { capital: capital('0.005') })
  b.close()
  copyFileSync(path, path + '.old')
  b = new Book(path)
  call(b)
  settle(b, 'c', 'r', minimum)
  b.close()
  copyFileSync(path + '.old', path)
  b = new Book(path)
  assert.equal(b.verify().quarantined, true)
  assert.equal(b.state().terminal, 'DEAD')
  assert.equal(b.adjust('refund', q('1')), true)
  assert.equal(b.adjust('refund', q('1')), false)
  assert.equal(b.settlement().W, '11.00000000')
  assert.throws(() => call(b), /TERMINAL/)
  b.close()
})
test('T09 payment and configuration failures alarm without death', () => {
  for (const f of ['PAYMENT_BLOCKED', 'CONFIG_FAULT'] as const) {
    const b = new Book(':memory:', { capital: capital('0.006') })
    b.fault(f)
    day(b)
    assert.equal(b.state().terminal, null)
    assert.ok(b.state().alerts.includes('UNRESOLVED_24H'))
    assert.throws(() => call(b))
  }
})
test('T13 second supervisor can stop during a call, only custody may settle', () => {
  const path = file(),
    b = new Book(path, {})
  call(b)
  const op = new Book(path)
  assert.throws(() => call(op, 'new'), /LEASE_BUSY/)
  op.stop()
  assert.throws(() => call(b), /TERMINAL/)
  assert.equal(settle(b, 'c', 'r', q('0.002')), true)
  assert.equal(b.settlement().W, '99.99800000')
  assert.equal(b.settlement().status, 'STOPPED')
  assert.equal(b.settlement().settlement, 'reconciled')
  op.close()
  b.close()
})
test('T14 only new realized profit is distributed', () => {
  const b = new Book(':memory:', { config: { fixed: 0n } })
  for (const p of ['5', '-3', '3']) {
    b.fixturePnl(q(p))
    day(b)
  }
  assert.equal(b.state().watermark, q('5'))
  assert.equal(b.state().shared, q('1'))
  assert.equal(b.state().c, q('11'))
  b.verify()
})
test('T15 no fictitious fees on empty days, censor at horizon', () => {
  const b = new Book(':memory:', { config: { fixed: 0n, days: 12 } })
  day(b, 12)
  assert.equal(b.state().terminal, 'COMPLETED')
  assert.equal(runway(b.state()), null)
  assert.equal(equity(b.state()), q('100'))
  assert.equal(b.state().trades, 0)
})
test('over quote posts full bill and blocks; service cannot mint a new instance', () => {
  const path = file(),
    b = new Book(path, {})
  call(b)
  settle(b, 'c', 'r', q('0.03'))
  assert.equal(b.state().c, q('9.97'))
  assert.throws(() => call(b, 'x'), /BUDGET/)
  assert.throws(() => new Book(path, {}), /EXISTS/)
  b.close()
})

test('T02 independent writers race on the same database and quote', async () => {
  const { Worker } = await import('node:worker_threads')
  const path = file(),
    b = new Book(path, { capital: capital('0.010'), config: { fixed: 0n } })
  day(b, 15)
  const version = b.state().version
  b.close()
  const workers = ['first', 'second'].map(
    (id) =>
      new Worker(new URL('race-worker.ts', import.meta.url), { workerData: { path, id, version } }),
  )
  await Promise.all(workers.map((w) => once(w, 'message')))
  const results = await Promise.all(
    workers.map(async (w) => {
      const response = once(w, 'message')
      w.postMessage('start')
      return (await response)[0]
    }),
  )
  assert.deepEqual(results.sort(), ['STALE_STATE', 'ok'])
  const audit = new Book(path)
  assert.equal(audit.state().pending.length, 1)
  assert.equal(available(audit.state()), q('0.003'))
  audit.verify()
  audit.close()
})
test('late price correction is an immutable delta, excess freezes new calls', async () => {
  const { correct } = await import('../src/gateway.ts')
  const b = new Book(':memory:')
  call(b)
  settle(b, 'c', 'est', q('0.004'))
  correct(b, 'c', 'final', q('0.002'))
  assert.equal(correct(b, 'c', 'final', q('0.002')), false)
  assert.equal(b.state().model, q('0.006'))
  assert.throws(() => call(b, 'more'), /BUDGET_DENIED/)
  assert.equal(b.all('SELECT * FROM bills').length, 2)
  assert.equal(b.state().c, q('9.994'))
  assert.throws(() => correct(b, 'c', 'credit', q('-1')), /NEGATIVE_BILL/)
  b.verify()
})
test('terminal registration required and corrupted projections fail closed', () => {
  const path = file()
  const b = new Book(path, {})
  call(b)
  b.db.exec("UPDATE reservations SET max_cost='0'")
  b.close()
  assert.throws(() => new Book(path), /RESERVATION_MISMATCH/)
  const copy = file()
  copyFileSync(path, copy)
  assert.throws(() => new Book(copy), /MISSING_LEDGER_OR_REGISTRY/)
})
test('survival upgrades take two complete days per tier; downgrades are immediate', () => {
  const b = init('0.02')
  assert.equal(b.state().tier, 'CRITICAL')
  day(b, 7)
  assert.equal(b.state().tier, 'CRITICAL')
  day(b)
  assert.equal(b.state().tier, 'STRESSED')
  day(b, 2)
  assert.equal(b.state().tier, 'CAUTIOUS')
  day(b, 2)
  assert.equal(b.state().tier, 'HEALTHY')
  b.fault('CONFIG_FAULT')
  assert.equal(b.state().tier, 'HIBERNATING')
  b.fault('CONFIG_FAULT', false)
  assert.equal(b.state().tier, 'CRITICAL')
})
