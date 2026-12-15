import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { q, DAY, fmt } from '../src/core.ts'
import { compare, groups, advance, config } from '../src/experiment.ts'
import { Book } from '../src/book.ts'
import { synthetic } from '../src/market.ts'
import { signals } from '../src/worker.ts'
const folder = () => mkdtempSync(join(tmpdir(), 'cohort-'))
const options = {
  fixed: q('0.01'),
  scenario: 'mixed',
  source: 'synthetic',
  constantCap: false,
  seed: 42,
}
test('pairing keeps all dead instances to the common horizon without double charging', async () => {
  const data = synthetic(4, 42)
  const dir = folder()
  const r = await compare(dir, data, { ...options, fixed: q('45') })
  for (const g of groups) {
    const rows = r.daily[g]
    assert.equal(rows[1].status, 'DEAD')
    assert.equal(rows[3].W, q('10'))
    assert.equal(rows[3].net, 0n)
    assert.equal(rows[3].carried, true)
  }
  assert.equal(r.paired.ED, 0n)
  assert.equal(
    r.summary.reduce((sum, s) => sum + s.death, 0),
    6,
  )
  assert.equal(readFileSync(join(dir, 'daily.jsonl'), 'utf8').trim().split('\n').length, 4)
})
test('manual daily feeds and full comparison agree, including failed trials', async () => {
  const bars = synthetic(16, 42)
  const dir = folder()
  const result = await compare(dir, bars, options)
  const path = join(dir, 'manual.sqlite')
  for (let day = 0; day < 16; day++) {
    const b = new Book(path, day ? undefined : { config: config(bars, 'D') })
    const data = bars.slice(0, (day + 1) * 6)
    const row = await advance(b, data, signals(data), day, 'forward')
    assert.equal(row.W, result.daily.D[day].W)
    assert.equal(b.state().time, bars[0].time + DAY * (day + 1))
    b.close()
  }
  const b = new Book(path)
  assert.equal(b.state().calls, 16)
  assert.match(b.one('SELECT result FROM experiments').result, /INSUFFICIENT_DATA/)
  assert.equal(b.settlement().model, fmt(b.state().model))
  b.close()
  assert.equal(result.paired.ED, result.daily.E.at(-1)!.W - result.daily.D.at(-1)!.W)
  assert.ok(result.summary.every((s) => s.terminal.reportHash))
})
