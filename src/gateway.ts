import { Book } from './book.ts'
import { check, fmt, min, q, validId, BAR } from './core.ts'
import {
  available,
  dailyLeft,
  deadline,
  limits,
  minimum,
  uncertain,
  type Pending,
} from './state.ts'

export const tariff = {
  id: 'offline-pi-v1',
  frozenAt: '2024-01-01T00:00:00Z',
  currency: 'USDT',
  fx: q('1'),
  input: q('0.000001'),
  cached: q('0.0000002'),
  output: q('0.000004'),
  extra: 0n,
  realCap: 0,
}
export const jobs = {
  diagnostic: { input: 2000, output: 750 },
  review: { input: 3000, output: 1000 },
  deep: { input: 4000, output: 1500 },
  research: { input: 0, output: 0 },
}
export type Job = keyof typeof jobs
export type Usage = { input: number; output: number; cached?: number }
export function price({ input, output, cached = 0 }: Usage) {
  check(
    [input, output, cached].every((n) => Number.isSafeInteger(n) && n >= 0),
    'UNKNOWN_PRICE',
  )
  return (
    BigInt(input) * tariff.input +
    BigInt(output) * tariff.output +
    BigInt(cached) * tariff.cached +
    tariff.extra
  )
}
export const quote = (job: Job) => {
  check(Object.hasOwn(jobs, job), 'UNKNOWN_PRICE')
  return job === 'research' ? q('0.001') : price(jobs[job])
}
check(quote('diagnostic') === minimum, 'INVALID_TEMPLATE')

export function reserve(
  b: Book,
  id: string,
  job: Job,
  expected: number,
  task = id,
  taskLimit = quote(job),
) {
  validId(id)
  validId(task)
  const cost = quote(job)
  return b.change(
    'RESERVE',
    (s) => {
      check(!b.one('SELECT * FROM reservations WHERE call_id=?', id), 'DUPLICATE_CALL')
      check(
        !uncertain(s) &&
          s.tier !== 'HIBERNATING' &&
          cost <= available(s) &&
          cost <= dailyLeft(s) &&
          cost <= limits[s.tier][0] &&
          (s.tier !== 'CRITICAL' || job === 'diagnostic') &&
          (job !== 'research' || ['HEALTHY', 'CAUTIOUS'].includes(s.tier)),
        'BUDGET_DENIED',
      )
      const expires = min(BigInt(deadline(s)), BigInt(s.time + BAR))
      b.db
        .prepare('INSERT OR IGNORE INTO tasks VALUES(?,?,?,?,?)')
        .run(task, fmt(taskLimit), fmt(0n), 0, Number(expires))
      const row = b.one('SELECT * FROM tasks WHERE id=?', task)
      const remaining =
        q(row.maximum) -
        q(row.spent) -
        s.pending.filter((p) => p.task === task).reduce((n, p) => n + p.max, 0n)
      check(
        remaining >= cost && Number(row.steps) < 2 && Number(row.expires) > s.time,
        'TASK_DENIED',
      )
      b.db.prepare('UPDATE tasks SET steps=steps+1 WHERE id=?').run(task)
      b.db
        .prepare("INSERT INTO reservations VALUES(?,?,?,NULL,'RESERVED',NULL)")
        .run(id, task, fmt(cost))
      const p: Pending = {
        id,
        task,
        max: cost,
        time: s.time,
        kind: job === 'research' ? 'research' : 'model',
        timeout: false,
      }
      s.pending.push(p)
      s.lastAlternative = 'diagnostic ' + fmt(minimum)
      return { p, job, tariff }
    },
    expected,
  ).p
}
export function timeout(b: Book, id: string) {
  b.change('TIMEOUT', (s) => {
    const p = s.pending.find((p) => p.id === id)
    check(p, 'NOT_PENDING')
    p.timeout = true
    b.db.prepare("UPDATE reservations SET status='TIMEOUT' WHERE call_id=?").run(id)
    return { id }
  })
}
// Provider-side receipts are never accepted as Pi tool arguments.
export function settle(b: Book, id: string, receipt: string, amount: bigint, usage?: Usage) {
  validId(receipt)
  check(amount >= 0n && (!usage || amount === price(usage)), 'INVALID_BILL')
  const old = b.one('SELECT * FROM bills WHERE id=?', receipt)
  if (old) {
    check(old.call_id === id && old.amount === fmt(amount), 'CONFLICT')
    return false
  }
  if (b.state().terminal) return b.adjust(receipt, -amount, id)
  b.change('BILL', (s) => {
    const p = s.pending.find((x) => x.id === id)
    check(p, 'NOT_PENDING')
    s.pending = s.pending.filter((x) => x.id !== id)
    s.c -= amount
    s[p.kind] += amount
    s.daySpend += amount
    s.dayCost += amount
    if (p.kind === 'model') s.calls++
    if (amount > p.max) {
      s.alerts.push('OVER_QUOTE')
      if (!s.faults.includes('BILL_REVIEW')) s.faults.push('BILL_REVIEW')
    }
    b.db
      .prepare(
        "UPDATE reservations SET status='SETTLED',actual_cost=?,provider_event_id=? WHERE call_id=?",
      )
      .run(fmt(amount), receipt, id)
    b.db.prepare('INSERT INTO bills VALUES(?,?,?,?)').run(receipt, id, fmt(amount), p.kind)
    const task = b.one('SELECT * FROM tasks WHERE id=?', p.task)
    b.db.prepare('UPDATE tasks SET spent=? WHERE id=?').run(fmt(q(task.spent) + amount), p.task)
    return { id, receipt, amount, usage }
  })
  return true
}
export function cancelUnsent(b: Book, id: string) {
  b.change('RELEASE', (s) => {
    check(
      s.pending.some((p) => p.id === id && !p.timeout),
      'CANNOT_RELEASE',
    )
    s.pending = s.pending.filter((x) => x.id !== id)
    b.db.prepare("UPDATE reservations SET status='CANCELED' WHERE call_id=?").run(id)
    return { id }
  })
}

// Signed delta relative to a previously posted provider bill (negative = credit).
export function correct(b: Book, id: string, receipt: string, delta: bigint) {
  validId(receipt)
  const previous = b.one('SELECT * FROM bills WHERE id=?', receipt)
  if (previous) {
    check(previous.call_id === id && q(previous.amount) === delta, 'CONFLICT')
    return false
  }
  const call = b.one("SELECT * FROM reservations WHERE call_id=? AND status='SETTLED'", id)
  check(call, 'UNKNOWN_BILL')
  const original = b.one('SELECT kind FROM bills WHERE id=?', call.provider_event_id)
  const kind = original.kind as 'model' | 'research'
  const total = b
    .all('SELECT amount FROM bills WHERE call_id=?', id)
    .reduce((n, x) => n + q(x.amount), delta)
  check(total >= 0n, 'NEGATIVE_BILL')
  if (b.state().terminal) return b.adjust(receipt, -delta)
  b.change('BILL_ADJUSTMENT', (s) => {
    s.c -= delta
    s[kind] += delta
    s.dayCost += delta
    if (delta > 0n) s.daySpend += delta
    if (total > q(call.max_cost) && !s.faults.includes('BILL_REVIEW')) {
      s.faults.push('BILL_REVIEW')
      s.alerts.push('OVER_QUOTE')
    }
    const task = b.one('SELECT * FROM tasks WHERE id=?', call.task_id)
    b.db
      .prepare('UPDATE tasks SET spent=? WHERE id=?')
      .run(fmt(q(task.spent) + delta), call.task_id)
    b.db.prepare('INSERT INTO bills VALUES(?,?,?,?)').run(receipt, id, fmt(delta), kind)
    return { id, receipt, delta, total }
  })
  return true
}
