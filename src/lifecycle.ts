import { Book } from './book.ts'
import { DAY, q, check, fmt } from './core.ts'
import { reserve, settle, timeout } from './gateway.ts'
import { snapshot } from './state.ts'

// One reproducible accelerated stress path. The high fixed cost is a fault fixture.
export function lifecycle(path: string) {
  const b = new Book(path, { config: { fixed: q('9.4977'), days: 20 } })
  try {
    const start = b.state().time
    const timeline = [snapshot(b.state())]
    for (const [i, pl] of ['5', '-3', '3', '0', '0', '0', '0', '0', '0', '0'].entries()) {
      b.fixturePnl(q(pl))
      const id = 'test-' + i
      reserve(b, id, 'diagnostic', b.state().version)
      timeout(b, id)
      check(!b.state().terminal, 'PREMATURE_DEATH')
      settle(b, id, id, q('0.002'))
      check(!settle(b, id, id, q('0.002')), 'DUPLICATE')
      b.tick(start + (i + 1) * DAY)
      timeline.push(snapshot(b.state()))
      if (b.state().terminal) break
    }
    check(b.state().terminal === 'DEAD', 'EXPECTED_EXHAUSTION')
    return {
      timeline: timeline.map((t) => ({ day: t.day, W: fmt(t.W), C: fmt(t.C), status: t.status })),
      audit: b.verify(),
      report: b.settlement(),
    }
  } finally {
    b.close()
  }
}
