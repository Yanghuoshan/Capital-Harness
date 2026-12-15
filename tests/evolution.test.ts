import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Book } from '../src/book.ts'
import { DAY, q } from '../src/core.ts'
import { synthetic } from '../src/market.ts'
import { generation, confirmWinner, parseProposal, partition, ollama } from '../src/evolution.ts'
const bars = synthetic(1100, 42)
const config = { start: bars[0].time + 1100 * DAY }
const book = () => new Book(':memory:', { config })
const rule = {
  family: 'trend',
  fast: 5,
  slow: 20,
  rangeLimit: 1500,
  threshold: 30,
  gates: ['calm'],
}
const answer = {
  text: JSON.stringify({ hypothesis: '低波动期间入场减少回撤', rule }),
  input: 500,
  output: 100,
}
test('surviving parent, reproducible search across restart, final confirmation single use', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'evo-')), 'book.sqlite')
  let b = new Book(path, { config })
  for (let i = 0; i < 3; i++) assert.equal(await generation(b, bars), 'SEARCH_ONLY')
  b.close()
  b = new Book(path)
  assert.equal(await generation(b, bars), 'SEARCH_ONLY')
  const trials = b
    .all('SELECT result FROM experiments ORDER BY trial_no')
    .map((r) => JSON.parse(r.result).trial)
  assert.equal(new Set(trials.map((t) => t.rule.family)).size, 3)
  assert.ok(trials.slice(0, 3).some((t) => t.id === trials[3].parent))
  assert.equal(new Set(trials.map((t) => t.hash)).size, 4)
  const r = confirmWinner(b, bars)
  assert.ok(r)
  assert.equal(confirmWinner(b, bars), null)
  assert.equal(await generation(b, bars), 'CLOSED')
  assert.equal(b.state().research, q('0.005'))
  assert.equal(b.state().trades, 0)
  assert.equal(b.all("SELECT * FROM strategies WHERE status='BASELINE'").length, 1)
  b.verify()
  b.close()
})
test('changing confirmation or final holdout cannot affect selection', async () => {
  const split = partition(bars)!
  const changed = bars.map((v, i) => (i < split.lo ? v : { ...v, close: q('20000') }))
  const a = book(),
    b = book()
  await generation(a, bars)
  await generation(b, changed)
  assert.deepEqual(a.all('SELECT * FROM experiments'), b.all('SELECT * FROM experiments'))
})
test('local planner gets evidence from previous iteration, WAIT ends without another worker', async () => {
  const b = book()
  assert.equal(await generation(b, bars, async () => answer), 'SEARCH_ONLY')
  assert.equal(
    await generation(b, bars, async (input) => {
      const view = JSON.parse(input)
      assert.deepEqual(view.best.rule, rule)
      assert.equal(view.recent.length, 1)
      return { ...answer, text: '{"action":"WAIT"}' }
    }),
    'WAIT',
  )
  assert.equal(b.state().research, q('0.001'))
  assert.equal(b.state().calls, 2)
  b.verify()
})
test('invalid proposals are billed but cannot run; no dispatch after stop or on short samples', async () => {
  const b = book()
  assert.throws(() => ollama('https://bad'))
  assert.throws(() => parseProposal({ hypothesis: 'abcd', rule: { ...rule, slow: 3 } }))
  assert.equal(await generation(b, bars.slice(0, 480), async () => answer), 'INSUFFICIENT_DATA')
  assert.equal(b.state().calls, 0)
  assert.equal(
    await generation(b, bars, async () => ({
      ...answer,
      text: JSON.stringify({ hypothesis: 'abcd', rule, transfer: 1 }),
    })),
    'INVALID_PROPOSAL',
  )
  assert.equal(b.state().calls, 1)
  assert.equal(b.state().research, 0n)
  b.stop()
  assert.equal(await generation(b, bars), 'BUDGET_DENIED')
})
test('planner timeout preserves hold, manual stop during inference routes to custody', async () => {
  const b = book()
  assert.equal(
    await generation(b, bars, async () => {
      throw Error('timeout')
    }),
    'MODEL_UNRESOLVED',
  )
  assert.equal(b.state().pending[0].timeout, true)
  const c = book()
  assert.equal(
    await generation(c, bars, async () => {
      c.stop()
      return answer
    }),
    'STALE_STATE',
  )
  assert.equal(c.settlement().settlement, 'reconciled')
  assert.equal(c.state().research, 0n)
})
test('research cohort binds confirmation prices before generating any response', async () => {
  const b = book()
  await generation(b, bars)
  const split = partition(bars)!
  const changed = bars.slice()
  changed[split.lo] = { ...changed[split.lo], close: q('1') }
  assert.throws(() => confirmWinner(b, changed), /DATA_CHANGED/)
  await assert.rejects(generation(b, changed), /DATA_CHANGED/)
})
test('Ollama transport uses loopback JSON schema and accounts returned usage', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/generate')
    const body = JSON.parse(String(options.body))
    assert.ok(body.format)
    assert.equal(body.model, 'local:1b')
    return Response.json({ response: answer.text, prompt_eval_count: 500, eval_count: 100 })
  })
  const b = book()
  assert.equal(await generation(b, bars, ollama('local:1b')), 'SEARCH_ONLY')
  assert.equal(request.mock.callCount(), 1)
  assert.equal(b.state().model, q('0.0009'))
})

test('long replay scheduler evolves within the same instance and freezes the first cohort', async () => {
  const { review } = await import('../src/pi.ts')
  const b = new Book(':memory:', { config: { group: 'E', days: 1101, fixed: 0n } })
  for (const day of [1080, 1081]) {
    b.tick(b.state().cfg.start + day * DAY + (5 * DAY) / 6)
    await review(b, bars.slice(0, (day + 1) * 6), true)
  }
  const rows = b.all('SELECT data_hash FROM experiments ORDER BY trial_no')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].data_hash, rows[1].data_hash)
  assert.equal(b.state().research, q('0.002'))
  b.verify()
})
