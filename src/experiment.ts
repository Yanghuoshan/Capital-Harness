import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Book } from './book.ts'
import { BAR, DAY, SCALE, check, decode, fmt, json, q, sha, utc } from './core.ts'
import { runBar } from './execution.ts'
import { type Bar, saveMarket, validate, scenarios, synthetic } from './market.ts'
import { modelHash, review, prompt } from './pi.ts'
import {
  defaults,
  equity,
  exposure,
  policy,
  snapshot,
  spend,
  type Config,
  type Group,
  type State,
} from './state.ts'
import { baseline, interval, signals, workerHash } from './worker.ts'
import { tariff } from './gateway.ts'

export const groups = ['A', 'B', 'C', 'D', 'E', 'F'] as const
export const labels = {
  A: '持有 USDT',
  B: '持有 BTC · 20%',
  C: '固定均线',
  D: '定时研究 · 隐藏续航',
  E: '自主节流 · 可见续航',
  F: '定时研究 · 可见续航',
}
export const dump = (path: string, raw: unknown) =>
  writeFileSync(path, json(raw) + '\n', { flag: 'wx' })
export const codeHash = () =>
  sha(
    [
      'core.ts',
      'book.ts',
      'schema.sql',
      'state.ts',
      'execution.ts',
      'gateway.ts',
      'pi.ts',
      'tools.ts',
      'market.ts',
      'worker.ts',
      'evolution.ts',
      'experiment.ts',
      '../package-lock.json',
    ].map((path) => readFileSync(new URL(path, import.meta.url), 'utf8')),
  )
export const config = (bars: Bar[], group: Group, opts: Partial<Config> = {}): Config => ({
  ...defaults,
  ...opts,
  group,
  days: bars.length / 6,
  start: bars[0].time,
  dataHash: sha(bars),
  strategyHash: baseline,
  modelHash,
})
const delta = (s: State, p: State) => ({
  open: equity(p),
  net: equity(s) - equity(p),
  gross: s.realized - p.realized + exposure(s) - s.cost - exposure(p) + p.cost,
  tradingFees: s.fees - p.fees,
  modelCost: s.model - p.model,
  experimentCost: s.research - p.research,
  fixedCost: s.running - p.running,
  paid: spend(s) - spend(p),
  skipped: s.waits - p.waits,
  ordersFilled: s.trades - p.trades,
  modelCalls: s.calls - p.calls,
})
function dayReport(b: Book, before: State, day: number) {
  const s = b.state()
  const changes = delta(s, before)
  check(changes.net === changes.gross - changes.tradingFees - changes.paid, 'DAILY_RECONCILIATION')
  const events = b.all(
    'SELECT seq,type,utc,payload FROM events WHERE seq>? ORDER BY seq',
    before.version,
  )
  const risks: string[] = [],
    waitReasons: string[] = [],
    activity: object[] = []
  for (const e of events) {
    const { alerts, data } = decode<{ alerts: string[]; data: { why: string } }>(e.payload)
    risks.push(...alerts)
    if (e.type === 'WAIT') waitReasons.push(data.why)
    if (
      ['MATCH', 'INTENT', 'BILL', 'SIGNAL', 'WAIT', 'CONTROL', 'RESEARCH', 'PI_RESPONSE'].includes(
        e.type,
      ) ||
      alerts.length
    ) {
      activity.push({ seq: e.seq, utc: e.utc, type: e.type, alerts, data })
    }
  }
  const end = s.cfg.start + (day + 1) * DAY
  return {
    ...snapshot(s),
    ...changes,
    day: day + 1,
    risks,
    activity,
    waitReasons,
    carried: !!before.terminal,
    date: utc(end - DAY).slice(0, 10),
    shanghai:
      utc(end + 8 * 3600000)
        .slice(0, 16)
        .replace('T', ' ') + ' +08:00',
    nextCheck: s.terminal ? null : utc(end),
  }
}
export async function advance(
  b: Book,
  bars: Bar[],
  series: (boolean | null)[],
  day: number,
  scenario: string,
) {
  const before = b.state()
  if (before.terminal) return dayReport(b, before, day)
  check(
    before.day === day &&
      before.time === before.cfg.start + day * DAY &&
      bars[day * 6]?.time === before.time,
    'DAY_MISMATCH',
  )
  if (scenario === 'blocked' && day === Math.floor(before.cfg.days / 2)) b.fault('PAYMENT_BLOCKED')
  if (scenario === 'blocked' && day === Math.floor(before.cfg.days / 2) + 2)
    b.fault('PAYMENT_BLOCKED', false)
  for (let i = day * 6; i < (day + 1) * 6; i++) {
    if (b.state().terminal) break
    runBar(b, bars[i], series[i])
  }
  const now = b.state()
  if (!now.terminal) {
    const changed =
      now.trades !== before.trades ||
      now.drawdownHalt !== before.drawdownHalt ||
      now.signal !== before.signal
    await review(b, bars.slice(0, (day + 1) * 6), changed)
    if (!b.state().terminal) b.tick(before.time + DAY)
  }
  return dayReport(b, before, day)
}
export type Daily = ReturnType<typeof dayReport>
function metrics(b: Book, daily: Daily[]) {
  const s = b.state()
  const w = equity(s)
  const exposureAvg =
    daily.reduce((a, d) => a + (d.W > 0n ? (d.exposure * SCALE) / d.W : 0n), 0n) /
    BigInt(daily.length)
  const fees = spend(s) + s.fees
  const pending = s.pending.reduce((v, p) => v + p.max, 0n)
  const settlement = b.settlement()
  return {
    group: s.cfg.group,
    net: w - s.startW,
    W: w,
    death: s.terminal === 'DEAD' ? 1 : 0,
    settlement: settlement.settlement,
    bounds: [w - pending - exposure(s) - (s.order?.held ?? 0n), w],
    maxDD: s.maxDD,
    exposureAvg,
    cost: fees,
    costRatio: (fees * SCALE) / s.startW,
    fixed: s.running,
    model: s.model,
    research: s.research,
    fees: s.fees,
    manual: s.manual,
    calls: s.calls,
    trades: s.trades,
    costPerFill: s.trades ? fees / BigInt(s.trades) : null,
    idle: daily.filter((d) => !d.carried && !d.modelCalls && !d.ordersFilled).length,
    skipped: s.waits,
    denied: daily.reduce(
      (a, d) =>
        a +
        d.risks.filter(
          (r) => r === 'RISK_DENIED' || r === 'NO_EXECUTABLE_QUOTE' || r === 'BELOW_MINIMUM',
        ).length,
      0,
    ),
    status: s.terminal,
    experiments: b.all('SELECT * FROM experiments'),
    audit: b.verify(),
    terminal: settlement,
  }
}
function paired(daily: Record<Group, Daily[]>, seed: number) {
  const n = daily.E.length
  const last = (group: Group) => daily[group][n - 1].W
  const diffs = daily.E.map((day, i) => day.net - daily.D[i].net)
  const blocks: number[] = []
  for (let i = 0; i < n; i += 7)
    blocks.push(Number(diffs.slice(i, i + 7).reduce((a, b) => a + b, 0n)))
  const ci = interval(blocks, seed)?.map((x) => fmt(BigInt(x))) ?? null
  return {
    ED: last('E') - last('D'),
    EC: last('E') - last('C'),
    EF: last('E') - last('F'),
    FD: last('F') - last('D'),
    ci,
    conclusion: '证据不足。离线脚本只模拟推理和调度成本，未证明投资增益。',
  }
}
export const sensitivity = [0, 1, 5, 10].map((calls) => {
  const inference = BigInt(calls * 30) * q('0.01')
  return { calls, inference, total: q('0.50') + inference }
})
export type Settings = {
  seed: number
  fixed: bigint
  scenario: string
  constantCap: boolean
  source: string
}
export async function compare(dir: string, bars: Bar[], settings: Settings) {
  validate(bars)
  const { seed, fixed, scenario, constantCap } = settings
  const configs = groups.map((g) =>
    config(bars, g, { fixed, seed, constantCap, feeBps: scenario === 'fees' ? 20 : 10 }),
  )
  const meta = {
    ...settings,
    policy,
    configs,
    tariff,
    code: codeHash(),
    workerHash,
    prompt,
    primary: 'E-D',
    node: process.version,
    labels,
    market: configs[0].dataHash,
    days: bars.length / 6,
    start: utc(bars[0].time),
    end: utc(bars.at(-1)!.time + BAR),
  }
  mkdirSync(dir, { recursive: true })
  dump(join(dir, 'manifest.json'), meta)
  saveMarket(join(dir, 'market.parquet'), bars)
  const series = signals(bars)
  const daily = {} as Record<Group, Daily[]>
  const results = [] as ReturnType<typeof metrics>[]
  for (const cfg of configs) {
    const g = cfg.group
    const b = new Book(join(dir, g + '.sqlite'), { config: cfg })
    try {
      daily[g] = []
      for (let day = 0; day < cfg.days; day++)
        daily[g].push(await advance(b, bars, series, day, scenario))
      results.push(metrics(b, daily[g]))
      dump(join(dir, g + '-terminal.json'), b.settlement())
    } finally {
      b.close()
    }
  }
  const final = (g: Group) => daily[g].at(-1)!.W
  const summary = results.map((r) => ({
    ...r,
    vsCash: r.W - final('A'),
    vsBTC: r.W - final('B'),
    vsScript: r.W - final('C'),
  }))
  const rows = daily.E.map((d, i) => ({
    date: d.date,
    ED: d.W - daily.D[i].W,
    EC: d.W - daily.C[i].W,
    EF: d.W - daily.F[i].W,
    FD: daily.F[i].W - daily.D[i].W,
  }))
  const report = { meta, summary, paired: paired(daily, seed), sensitivity, daily, rows }
  dump(join(dir, 'report.json'), report)
  writeFileSync(
    join(dir, 'daily.jsonl'),
    rows.map((row, i) => json({ ...row, groups: groups.map((g) => daily[g][i]) })).join('\n') +
      '\n',
    { flag: 'wx' },
  )
  const script = readFileSync(new URL('./report.js', import.meta.url), 'utf8')
  const template = readFileSync(new URL('./report.html', import.meta.url), 'utf8').replace(
    '<script src="LOCAL"></script>',
    () => '<script>' + script + '</script>',
  )
  writeFileSync(
    join(dir, 'report.html'),
    template.replace('/*REPORT*/', () => json(report).replaceAll('<', '\\u003c')),
    { flag: 'wx' },
  )
  return report
}

// Stress paths share a seed; their death fractions are descriptive, not population estimates.
export async function matrix(dir: string, days: number, seed: number, fixed: bigint) {
  type Metric = Pick<
    ReturnType<typeof metrics>,
    'group' | 'W' | 'cost' | 'maxDD' | 'exposureAvg' | 'death' | 'status'
  >
  const runs: { scenario: string; paired: ReturnType<typeof paired>; groups: Metric[] }[] = []
  for (const scenario of [...scenarios, 'ablation']) {
    const constantCap = scenario === 'ablation'
    const path = constantCap ? 'mixed' : scenario
    const settings = { seed, scenario: path, fixed, constantCap, source: '合成行情 · 估算价差' }
    const r = await compare(join(dir, scenario), synthetic(days, seed, path), settings)
    runs.push({
      scenario,
      paired: r.paired,
      groups: r.summary.map(({ group, W, cost, maxDD, exposureAvg, death, status }) => ({
        group,
        W,
        cost,
        maxDD,
        exposureAvg,
        death,
        status,
      })),
    })
  }
  const deathRate = groups.map((group, i) => ({
    group,
    rate:
      (BigInt(runs.slice(0, -1).reduce((n, r) => n + r.groups[i].death, 0)) * SCALE) /
      BigInt(scenarios.length),
  }))
  const out = { seed, days, fixed, deathRate, runs }
  dump(join(dir, 'matrix.json'), out)
  return out
}
