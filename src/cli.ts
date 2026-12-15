import { parseArgs } from 'node:util'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Book } from './book.ts'
import { check, fmt, q, json, decode, sha } from './core.ts'
import { snapshot } from './state.ts'
import { advance, compare, config, dump, matrix } from './experiment.ts'
import { loadMarket, synthetic, type Bar } from './market.ts'
import { lifecycle } from './lifecycle.ts'
import { signals, study } from './worker.ts'
import { generation, confirmWinner, ollama, evolutionHash } from './evolution.ts'
import { DAY } from './core.ts'
import { settle } from './gateway.ts'
const {
  positionals: [cmd, arg, extra, amount, price],
  values: v,
} = parseArgs({
  allowPositionals: true,
  options: {
    days: { type: 'string', default: '90' },
    seed: { type: 'string', default: '42' },
    scenario: { type: 'string', default: 'mixed' },
    fixed: { type: 'string', default: '0.01' },
    out: { type: 'string' },
    rounds: { type: 'string', default: '12' },
    ollama: { type: 'string' },
    ablation: { type: 'boolean', default: false },
    help: { type: 'boolean' },
  },
})
const print = (x: unknown) => console.log(json(x))
async function main() {
  const days = Number(v.days),
    seed = Number(v.seed),
    fixed = q(v.fixed)
  check(
    Number.isSafeInteger(seed) &&
      seed >= 0 &&
      seed < 2 ** 32 &&
      Number.isInteger(days) &&
      days >= 1 &&
      days <= 3650 &&
      fixed >= 0n,
    'INVALID_OPTIONS',
  )
  const dir =
    v.out ??
    join('runs', new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 6))
  if (v.help || !cmd) {
    console.log(`Capital Harness 0.2 · 仅离线模拟
  evolve [FILE.csv|FILE.parquet] [--rounds 12 --ollama MODEL --out DIR]
  demo [--days 90 --seed 42 --scenario mixed --fixed 0.01 --ablation --out DIR]
  replay FILE.csv|FILE.parquet [--out DIR]
  matrix [--days 90 --seed 42 --out DIR]
  lifecycle [--out DIR]
  study FILE.csv|FILE.parquet [--out DIR]
  forward BOOK.sqlite DAY.csv [--days 90]
  verify|status|stop|review-risk BOOK.sqlite
  resolve BOOK.sqlite ORDER_ID QTY PRICE
  refund BOOK.sqlite RECEIPT AMOUNT
  settle BOOK.sqlite CALL_ID AMOUNT`)
    return
  }
  if (cmd === 'evolve') {
    const rounds = Number(v.rounds)
    check(Number.isInteger(rounds) && rounds >= 1 && rounds <= 24, 'INVALID_ROUNDS')
    const planner = v.ollama ? ollama(v.ollama) : undefined
    const bars = arg ? await loadMarket(arg) : synthetic(1100, seed)
    const strategy = config(bars, 'E', {
      seed,
      fixed,
      modelHash: sha([evolutionHash, v.ollama ?? 'UCB']),
    })
    const cfg = { ...strategy, start: bars.at(-1)!.time + DAY / 6, days: 1 }
    mkdirSync(dir, { recursive: true })
    dump(join(dir, 'manifest.json'), {
      cfg,
      rounds,
      planner: v.ollama ?? 'UCB',
      source: arg ? 'local' : 'synthetic',
      evolutionHash,
    })
    const b = new Book(join(dir, 'research.sqlite'), { config: cfg })
    try {
      const decisions = []
      for (let i = 0; i < rounds; i++) {
        const status = await generation(b, bars, planner)
        decisions.push(status)
        if (status !== 'SEARCH_ONLY') break
      }
      const confirmation = ['SEARCH_ONLY', 'WAIT'].includes(decisions.at(-1)!)
        ? confirmWinner(b, bars)
        : null
      const trials = b
        .all('SELECT result FROM experiments ORDER BY trial_no')
        .map((r) => JSON.parse(r.result))
      if (!b.state().terminal && !b.state().pending.length) b.tick(cfg.start + DAY)
      const report = {
        decisions,
        trials,
        confirmation,
        snapshot: snapshot(b.state()),
        pending: b.state().pending,
        audit: b.verify(),
      }
      dump(join(dir, 'evolution.json'), report)
      console.table(
        trials.map(({ trial: t }) => ({
          id: t.id,
          parent: t.parent,
          ...t.rule,
          score: t.score / 1e8,
        })),
      )
      print({
        decisions,
        confirmation,
        model: report.snapshot.model,
        research: report.snapshot.research,
      })
      console.log(join(dir, 'evolution.json'))
      if (['MODEL_UNRESOLVED', 'INVALID_PROPOSAL', 'FAILED'].includes(decisions.at(-1)!))
        process.exitCode = 1
    } finally {
      b.close()
    }
    return
  }
  if (cmd === 'matrix') {
    print(await matrix(dir, days, seed, fixed))
    console.log(join(dir, 'matrix.json'))
    return
  }
  if (cmd === 'demo' || cmd === 'replay') {
    const bars = cmd === 'demo' ? synthetic(days, seed, v.scenario) : await loadMarket(arg)
    const source =
      cmd === 'demo'
        ? '合成行情 · 估算价差'
        : arg.endsWith('.csv') && !readFileSync(arg, 'utf8').split('\n')[0].includes('bid')
          ? '本地 CSV · 估算价差'
          : '本地行情 · 文件报价'
    const r = await compare(dir, bars, {
      source,
      seed,
      fixed,
      scenario: cmd === 'demo' ? v.scenario : 'historical',
      constantCap: v.ablation,
    })
    console.table(
      r.summary.map((s) => ({
        组: s.group,
        期末权益: fmt(s.W),
        总费用: fmt(s.cost),
        最大回撤: fmt(s.maxDD),
        调用: s.calls,
        成交: s.trades,
        终态: s.status,
      })),
    )
    print(r.paired)
    console.log(join(dir, 'report.html'))
    return
  }
  if (cmd === 'study' || cmd === 'lifecycle') {
    mkdirSync(dir, { recursive: true })
    const result =
      cmd === 'study'
        ? study(await loadMarket(arg), 10, seed)
        : lifecycle(join(dir, 'lifecycle.sqlite'))
    dump(join(dir, cmd + '.json'), result)
    print(result)
    console.log(dir)
    return
  }
  if (cmd === 'forward') {
    const bars = await loadMarket(extra)
    check(bars.length === 6, 'ONE_DAY_REQUIRED')
    mkdirSync(dirname(arg), { recursive: true })
    const b = existsSync(arg)
      ? new Book(arg)
      : new Book(arg, {
          config: { ...config(bars, 'E', { seed, fixed }), days, dataHash: 'forward' },
        })
    try {
      const s = b.state()
      check(
        !s.terminal && s.cfg.dataHash === 'forward' && s.time === bars[0].time,
        'UNEXPECTED_DAY',
      )
      const expected = config(bars, 'E')
      check(
        s.cfg.strategyHash === expected.strategyHash && s.cfg.modelHash === expected.modelHash,
        'VERSION_MISMATCH',
      )
      const past = b
        .all("SELECT payload FROM events WHERE type='MARK' ORDER BY seq")
        .map((e) => decode<{ data: Bar }>(e.payload).data)
      check(past.length === 6 * s.day, 'INCOMPLETE_DAY')
      const all = [...past, ...bars]
      const daily = await advance(b, all, signals(all), s.day, 'forward')
      print({ market: sha(bars), daily, audit: b.verify() })
    } finally {
      b.close()
    }
    return
  }
  check(
    ['status', 'verify', 'stop', 'refund', 'settle', 'resolve', 'review-risk'].includes(cmd) && arg,
    'UNKNOWN_COMMAND_OR_MISSING_PATH',
  )
  const b = new Book(arg)
  try {
    if (cmd === 'verify') {
      print(b.verify())
      return
    }
    if (cmd === 'stop') b.stop()
    if (cmd === 'review-risk') b.review()
    if (cmd === 'resolve') b.resolveOrder(extra, q(amount), q(price))
    if (cmd === 'refund') {
      check(q(amount) > 0n, 'BAD_REFUND')
      b.adjust(extra, q(amount))
    }
    if (cmd === 'settle') settle(b, extra, 'receipt-' + extra, q(amount))
    print(b.state().terminal ? b.settlement() : snapshot(b.state()))
  } finally {
    b.close()
  }
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
