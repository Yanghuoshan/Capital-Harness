import { parseArgs } from 'node:util'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Book } from './book.ts'
import { BAR, DAY, check, json, utc } from './core.ts'
import { deadline, snapshot } from './state.ts'
import { Portfolio, portfolioConfig } from './portfolio.ts'
import { batch } from './feed.ts'
const {
  values: v,
  positionals: [path],
} = parseArgs({
  allowPositionals: true,
  options: {
    start: { type: 'string' },
    days: { type: 'string' },
    symbols: { type: 'string' },
    dir: { type: 'string' },
    watch: { type: 'boolean' },
    resume: { type: 'boolean' },
    baseline: { type: 'boolean' },
  },
})
const controller = new AbortController()
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => controller.abort())
async function main() {
  check(
    path,
    'Usage: npm run paper -- BOOK.sqlite [--watch] [--start YYYY-MM-DD --days 365 --symbols BTC,ETH --dir PATH --baseline]',
  )
  const start = v.start ? Date.parse(v.start + 'T00:00:00Z') : Math.floor(Date.now() / DAY) * DAY
  const days = Number(v.days ?? 365)
  check(
    Number.isSafeInteger(start) && Number.isInteger(days) && days >= 1 && days <= 3650,
    'BAD_HORIZON',
  )
  check(!v.resume || existsSync(path), 'MISSING_EXISTING_INSTANCE')
  const source = v.dir ? 'local' : 'binance'
  mkdirSync(dirname(path), { recursive: true })
  const b = existsSync(path)
    ? new Book(path)
    : new Book(path, {
        config: portfolioConfig(
          (v.symbols ?? 'BTC,ETH').split(','),
          start,
          days,
          !v.baseline,
          source,
        ),
      })
  let backoff = 5000
  function heartbeat(error?: string) {
    const state = b.state()
    const health = {
      observed: utc(Date.now()),
      error: error ?? (state.stale ? 'WORKER_FAILURE' : undefined),
      lagBars: Math.max(0, Math.floor((Math.min(deadline(state), Date.now()) - state.time) / BAR)),
      ...snapshot(state),
    }
    const temp = path + '.health.' + process.pid
    writeFileSync(temp, json(health))
    renameSync(temp, path + '.health.json')
    console.log(json(health))
  }
  try {
    const cfg = b.state().cfg
    check(
      cfg.dataHash === 'paper-' + source &&
        (!v.start || cfg.start === start) &&
        (!v.days || cfg.days === days) &&
        (!v.symbols || cfg.symbols?.join(',') === v.symbols.split(',').sort().join(',')) &&
        (!v.baseline || !cfg.adaptive),
      'CONFIG_MISMATCH',
    )
    const engine = new Portfolio(b)
    while (!controller.signal.aborted && !b.state().terminal) {
      const s = b.state()
      let frames
      try {
        frames = await batch(cfg.symbols!, s.time, deadline(s), v.dir, Date.now() - 30000)
        backoff = 5000
      } catch (e) {
        heartbeat(String(e))
        if (!v.watch) throw e
        await sleep(backoff, undefined, { signal: controller.signal })
        backoff = Math.min(300000, backoff * 2)
        continue
      }
      if (!frames.length) {
        if (!v.watch) break
        heartbeat()
        await sleep(60000, undefined, { signal: controller.signal })
      }
      for (const bars of frames) {
        if (controller.signal.aborted || b.state().terminal) break
        const result = engine.step(bars)
        if (result.failed || engine.cursor % DAY === 0)
          heartbeat(result.failed ? 'WORKER_FAILURE' : undefined)
      }
    }
    heartbeat()
    console.log(json(b.verify()))
  } finally {
    b.close()
  }
}
main().catch((e) => {
  if (!controller.signal.aborted) {
    console.error(e.message)
    process.exitCode = 1
  }
})
