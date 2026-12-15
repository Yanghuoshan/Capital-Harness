import { once } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { Book } from '../src/book.ts'
import { BAR, DAY, fmt, q } from '../src/core.ts'
import { candle } from '../src/market.ts'
import { Portfolio, portfolioConfig } from '../src/portfolio.ts'
import { cap, equity, exposure } from '../src/state.ts'
import { worker } from '../src/worker.ts'
import { fetchBars } from '../src/feed.ts'
const start = Date.UTC(2024, 0, 1)
const config = portfolioConfig(['BTC', 'ETH'], start, 11)
function frame(i: number) {
  return {
    BTC: candle(start + i * BAR, q(String(40000 + i * 10))),
    ETH: candle(start + i * BAR, q(String(2000 + i))),
  }
}
test('one capital pool, atomic resume across next quote, terminal handoff', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'paper-')), 'portfolio.sqlite')
  let b = new Book(path, { config })
  let p = new Portfolio(b)
  for (let i = 0; i < 61; i++) p.step(frame(i))
  assert.equal(b.state().trades, 0)
  assert.equal(equity(b.state()), q('99.9'))
  b.close()
  b = new Book(path)
  p = new Portfolio(b)
  assert.throws(() => p.step(frame(60)), /BAD_FRAME/)
  assert.equal(p.step(frame(61)).fills.length, 2)
  const s = b.state()
  assert.ok(s.positions!.BTC.qty && s.positions!.ETH.qty)
  assert.ok(exposure(s) <= cap(s))
  assert.equal(s.cash + s.cost + s.fees, q('80'))
  assert.throws(() => p.step(frame(61)), /BAD_FRAME/)
  for (let i = 62; i < 66; i++) p.step(frame(i))
  assert.equal(b.state().terminal, 'COMPLETED')
  assert.equal(b.settlement().W, fmt(equity(b.state())))
  assert.equal(b.settlement().T, fmt(b.state().cash + exposure(b.state())))
  assert.equal(b.settlement().settlement, 'manual_review')
  b.verify()
  b.close()
  b = new Book(path)
  assert.throws(() => new Portfolio(b).step(frame(66)), /STALE_FRAME/)
  b.close()
})
test('bad symbol, missing quote or skew cannot advance a portfolio', () => {
  assert.throws(() => portfolioConfig(['BTC', 'BTC'], start, 4))
  assert.throws(() => portfolioConfig(['BTC', '../../host'], start, 4))
  const b = new Book(':memory:', { config }),
    p = new Portfolio(b)
  assert.throws(() => p.step({ BTC: frame(0).BTC }), /INCOMPLETE/)
  assert.throws(() => p.step({ ...frame(0), ETH: frame(1).ETH }), /BAD_FRAME/)
  assert.throws(() => p.step({ ...frame(0), ETH: { ...frame(0).ETH, bid: 0n } }), /BAD_FRAME/)
  assert.equal(b.state().version, 1)
  p.step(frame(0))
  b.stop()
  assert.throws(() => p.step(frame(1)), /STALE_FRAME/)
})
test('public feed refuses unclosed candles and inconsistent exchange timestamps', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json([[start, 0, 0, 0, '100', '2', start + 1]]),
  )
  await assert.rejects(fetchBars('BTC', start, 1, start), /BAD_REQUEST/)
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(fetchBars('BTC', start, 1, start + DAY), /MARKET_CLOCK/)
})
test('generated tool programs are bounded, mutate and face unseen prices before adoption', () => {
  const prices = { BTC: Array.from({ length: 360 }, (_, i) => 100000 + i * 5) }
  const input = { job: 'portfolio', prices, learn: true, prior: {}, seed: 123 }
  type Lab = {
    candidate: unknown[]
    active: unknown[]
    method: string
    methods: Record<string, number[]>
    trials: unknown[]
    shadow: { passed: boolean } | null
  }
  const first = worker<{ BTC: { lab: Lab } }>(input).BTC.lab
  assert.equal(first.trials.length, 8)
  assert.equal(first.active.length, 0)
  assert.equal(first.shadow, null)
  const second = worker<{ BTC: { lab: Lab } }>({
    ...input,
    prices: { BTC: Array(540).fill(1000) },
    prior: { BTC: first },
  }).BTC.lab
  assert.equal(second.shadow?.passed, false)
  assert.equal(second.active.length, 0)
  assert.equal(second.methods[first.method][2], 11)
  assert.notEqual(second.method, first.method)
  for (const op of ['open', 'import', 'eval', 'exec', 'transfer', 'socket']) {
    assert.throws(
      () => worker({ ...input, learn: false, prior: { BTC: { active: [[op, 10]] } } }),
      /ISOLATED_WORKER_FAILED/,
    )
  }
})
test('watch shuts down and resumes without starting another instance', async () => {
  const { spawn } = await import('node:child_process')
  const path = join(mkdtempSync(join(tmpdir(), 'paper-watch-')), 'book.sqlite')
  const date = new Date(Date.now() + DAY * 2).toISOString().slice(0, 10)
  async function watch(options: string[]) {
    const child = spawn(process.execPath, ['src/paper.ts', path, '--watch', ...options], {
      timeout: 12000,
    })
    const exit = once(child, 'exit')
    const data = await Promise.race([
      once(child.stdout, 'data'),
      exit.then(() => {
        throw Error('no heartbeat')
      }),
    ])
    child.kill('SIGTERM')
    assert.equal((await exit)[0], 0)
    return JSON.parse(data[0].toString()).instance
  }
  const id = await watch(['--start', date])
  assert.equal(await watch(['--resume']), id)
  const b = new Book(path)
  b.stop()
  b.close()
  const stopped = spawn(process.execPath, ['src/paper.ts', path, '--watch', '--resume'], {
    timeout: 5000,
  })
  assert.equal((await once(stopped, 'exit'))[0], 0)
  const op = new Book(path)
  assert.equal(op.state().terminal, 'STOPPED')
  op.close()
})
