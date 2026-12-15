import { Book } from './book.ts'
import { BAR, check, decode, fmt, json, sha, utc } from './core.ts'
import { equity, exposure, spend } from './state.ts'
import type { Frame } from './portfolio.ts'

function read(path: string) {
  const b = new Book(path)
  try {
    const s = b.state()
    check(
      s.cfg.symbols && s.terminal === 'COMPLETED' && !b.verify().quarantined,
      'COMPLETE_PORTFOLIO_REQUIRED',
    )
    const frames = b
      .all("SELECT payload FROM events WHERE type='FRAME' ORDER BY seq")
      .map(
        (row) =>
          decode<{
            data: {
              bars: Frame
              failed: boolean
              labs?: Record<
                string,
                { method: string; active: unknown[]; candidate: unknown[]; shadow: unknown }
              >
            }
          }>(row.payload).data,
      )
    check(frames.length === s.cfg.days * 6 && !frames.some((d) => d.failed), 'INCOMPLETE_SERIES')
    const { adaptive, ...conditions } = s.cfg
    const market = sha(frames.map((d) => d.bars))
    const net = equity(s) - s.startW
    const gross = s.realized + exposure(s) - s.cost
    check(net === gross - s.fees - spend(s), 'UNBALANCED')
    const rounds = frames
      .filter((f) => f.labs)
      .map((f) => ({
        closedAt: utc(Object.values(f.bars)[0].time + BAR),
        decisions: Object.entries(f.labs!).map(([symbol, l]) => ({
          symbol,
          method: l.method,
          applied: l.active,
          challenger: l.candidate,
          validation: l.shadow,
        })),
      }))
    return {
      conditions,
      adaptive,
      market,
      rounds,
      instance: s.id,
      W: equity(s),
      net,
      gross,
      maxDrawdown: s.maxDD,
      fees: s.fees,
      fixed: s.running,
      research: s.research,
      trades: s.trades,
      positions: s.positions,
    }
  } finally {
    b.close()
  }
}
const [a, b] = process.argv.slice(2)
check(a && b, 'Usage: npm run contrast -- ADAPTIVE.sqlite BASELINE.sqlite')
const trial = read(a),
  baseline = read(b)
check(
  trial.adaptive &&
    !baseline.adaptive &&
    trial.market === baseline.market &&
    sha(trial.conditions) === sha(baseline.conditions),
  'NOT_PAIRED',
)
console.log(
  json({
    deltaUSDT: fmt(trial.W - baseline.W),
    drawdownDelta: fmt(trial.maxDrawdown - baseline.maxDrawdown),
    trial,
    baseline,
  }),
)
