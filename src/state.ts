import { q, min, max, mul, bp, check, sha, DAY, utc, SCALE } from './core.ts'

export const limits = {
  HIBERNATING: [0n, 0n, 0],
  CRITICAL: [q('0.005'), q('0.005'), 0],
  STRESSED: [q('0.010'), q('0.03'), 1000],
  CAUTIOUS: [q('0.020'), q('0.08'), 2500],
  HEALTHY: [q('0.030'), q('0.15'), 4000],
} as const
const levels = Object.keys(limits) as (keyof typeof limits)[]
export type Tier = keyof typeof limits
export type Terminal = 'STOPPED' | 'DEAD' | 'COMPLETED'
export type Group = 'A' | 'B' | 'C' | 'D' | 'E' | 'F'
export type Fault =
  'PAYMENT_BLOCKED' | 'CONFIG_FAULT' | 'BILL_REVIEW' | 'RECONCILE' | 'RISK_OFFLINE'
export const minimum = q('0.005')
export const rules = {
  symbol: 'BTC/USDT',
  tick: q('0.01'),
  step: q('0.00001'),
  notional: q('5'),
  feeBps: 10,
  spreadBps: 3,
}
export const policy = {
  version: 1,
  limits,
  minimum,
  rules,
  realSpendCap: 0,
  dayStop: 200,
  drawdownStop: 800,
  topUpBelow: q('1'),
  target: q('2'),
  reserveCap: q('10'),
  cold: q('0.10'),
}
export type Position = { qty: bigint; cost: bigint; mark: bigint; target: boolean; signal: boolean }
export type Config = {
  symbols?: string[]
  adaptive?: boolean
  group: Group
  start: number
  days: number
  fixed: bigint
  feeBps: number
  seed: number
  dataHash: string
  strategyHash: string
  modelHash: string
  constantCap: boolean
}
export const defaults: Config = {
  group: 'E',
  start: Date.UTC(2024, 0, 1),
  days: 90,
  fixed: q('0.01'),
  feeBps: 10,
  seed: 42,
  dataHash: 'fixture',
  strategyHash: sha('SMA20/60'),
  modelHash: sha('offline'),
  constantCap: false,
}

export type Pending = {
  id: string
  task: string
  max: bigint
  kind: 'model' | 'research'
  time: number
  timeout: boolean
}
export type Order = {
  id: string
  side: 'BUY' | 'SELL'
  qty: bigint
  remaining: bigint
  held: bigint
  at: number
  status: 'SUBMITTED' | 'UNKNOWN' | 'PARTIAL'
  reason: string
}
export function initial(
  id: string,
  cfg: Config,
  capital = { cash: q('80'), c: q('10'), r: q('10') },
) {
  check(
    cfg.start % DAY === 0 &&
      Number.isSafeInteger(cfg.start) &&
      Number.isInteger(cfg.days) &&
      cfg.days >= 1 &&
      cfg.days <= 3650 &&
      cfg.fixed >= 0n &&
      Number.isInteger(cfg.feeBps) &&
      cfg.feeBps >= 0 &&
      cfg.feeBps <= 1000,
    'INVALID_CONFIG',
  )
  check(
    Object.values(capital).every((n) => n >= 0n),
    'INVALID_CAPITAL',
  )
  const startW = capital.cash + capital.c + capital.r
  return {
    id,
    cfg,
    policyHash: sha({ cfg, policy }),
    startW,
    version: 0,
    time: cfg.start,
    day: 0,
    ...capital,
    positions: cfg.symbols
      ? (Object.fromEntries(
          cfg.symbols.map((symbol) => [
            symbol,
            { qty: 0n, cost: 0n, mark: 0n, target: false, signal: false },
          ]),
        ) as Record<string, Position>)
      : undefined,
    qty: 0n,
    cost: 0n,
    mark: 0n,
    realized: 0n,
    fees: 0n,
    model: 0n,
    research: 0n,
    running: 0n,
    watermark: 0n,
    principal: 0n,
    shared: 0n,
    daySpend: 0n,
    dayCost: 0n,
    history: [] as bigint[],
    peak: startW,
    dayOpen: startW,
    maxDD: 0n,
    reviewPeak: startW,
    dailyHalt: false,
    drawdownHalt: false,
    stale: false,
    tier: 'HEALTHY' as Tier,
    streak: 0,
    terminal: null as Terminal | null,
    reason: '',
    pending: [] as Pending[],
    order: null as Order | null,
    faults: [] as Fault[],
    uncertainSince: null as number | null,
    alerts: [] as string[],
    signal: false,
    waits: 0,
    calls: 0,
    trades: 0,
    lastCheck: cfg.start,
    lastAlternative: 'WAIT',
    manual: 0,
  }
}
export type State = ReturnType<typeof initial>
export const exposure = (s: State) =>
  s.positions
    ? Object.values(s.positions).reduce((v, p) => v + mul(p.qty, p.mark), 0n)
    : mul(s.qty, s.mark)
export const equity = (s: State) => s.cash + exposure(s) + s.c + s.r
export const held = (s: State) => s.pending.reduce((total, p) => total + p.max, 0n)
export const available = (s: State) => s.c - held(s)
export const free = (s: State) => s.cash - (s.order?.held ?? 0n)
export const spend = (s: State) => s.model + s.research + s.running
export const dd = (s: State) => (s.peak > 0n ? ((s.peak - equity(s)) * SCALE) / s.peak : 0n)
export const burn = (s: State) => {
  const n = s.history.length
  const avg = n ? (s.history.reduce((a, b) => a + b, 0n) + BigInt(n - 1)) / BigInt(n) : 0n
  return max(s.cfg.fixed, max(avg, n < 7 ? policy.cold : 0n))
}
export function runway(s: State, total = false) {
  const a = max(0n, available(s) + (total ? free(s) : 0n))
  return a === 0n ? 0n : burn(s) === 0n ? null : (a * SCALE) / burn(s)
}
export const dailyLeft = (s: State) =>
  s.terminal ? 0n : max(0n, limits[s.tier][1] - s.daySpend - held(s))
export const uncertain = (s: State) =>
  s.faults.length > 0 || s.pending.some((p) => p.timeout) || s.order?.status === 'UNKNOWN'
export const cap = (s: State) =>
  s.terminal
    ? 0n
    : bp(
        max(0n, equity(s)),
        s.cfg.constantCap && s.tier !== 'HIBERNATING' ? 4000 : limits[s.tier][2],
      )
export const canBuy = (s: State) =>
  !s.terminal &&
  !uncertain(s) &&
  !s.dailyHalt &&
  !s.drawdownHalt &&
  !s.stale &&
  !s.pending.length &&
  available(s) >= minimum &&
  cap(s) > 0n
export const deadline = (s: State) => s.cfg.start + s.cfg.days * DAY
export const status = (s: State) => s.terminal ?? s.tier
export function balances(s: State) {
  const unrealized = exposure(s) - s.cost
  return {
    T_cash: s.cash,
    T_inventory: s.cost,
    T_mark: unrealized,
    C: s.c,
    R: s.r,
    trading_income: -s.realized,
    unrealized: -unrealized,
    fees: s.fees,
    model: s.model,
    research: s.research,
    fixed: s.running,
    capital: -s.startW,
  }
}
export function risk(s: State) {
  const w = equity(s)
  s.peak = max(s.peak, w)
  s.reviewPeak = max(s.reviewPeak, w)
  s.maxDD = max(s.maxDD, dd(s))
  if (s.dayOpen > 0n && (s.dayOpen - w) * 10000n >= s.dayOpen * BigInt(policy.dayStop)) {
    if (!s.dailyHalt) s.alerts.push('DAILY_LOSS')
    s.dailyHalt = true
  }
  if (
    s.reviewPeak > 0n &&
    (s.reviewPeak - w) * 10000n >= s.reviewPeak * BigInt(policy.drawdownStop)
  ) {
    if (!s.drawdownHalt) s.alerts.push('DRAWDOWN')
    s.drawdownHalt = true
  }
}
export function closeDay(s: State) {
  s.c -= s.cfg.fixed
  s.running += s.cfg.fixed
  s.dayCost += s.cfg.fixed
  risk(s)
  const net = s.realized - s.fees
  if (net > s.watermark && !uncertain(s)) {
    const share = (net - s.watermark) / 5n
    const cognition = min(share, free(s))
    const reserve = min(min(share, max(0n, policy.reserveCap - s.r)), free(s) - cognition)
    s.c += cognition
    s.r += reserve
    s.cash -= cognition + reserve
    s.shared += cognition + reserve
    s.watermark = net
  }
  s.history = [...s.history, s.dayCost].slice(-7)
  s.day++
  s.dayOpen = equity(s)
  s.dailyHalt = false
  s.daySpend = s.dayCost = 0n
}
export function finish(s: State, terminal: Terminal, reason: string) {
  check(!s.terminal, 'TERMINAL')
  s.terminal = terminal
  s.reason = reason
  // Only locally confirmed, unfilled simulator orders can be canceled.
  if (s.order && s.order.status !== 'UNKNOWN') s.order = null
}
export function evaluate(s: State, closing = false) {
  risk(s)
  if (s.terminal) return
  s.lastCheck = Math.min(deadline(s), Math.max(s.lastCheck, s.time))
  const blocked = uncertain(s)
  if (blocked) {
    s.uncertainSince ??= s.time
    if (s.time - s.uncertainSince >= DAY) s.alerts.push('UNRESOLVED_24H')
  } else s.uncertainSince = null
  if (!blocked && !s.pending.length && available(s) < policy.topUpBelow) {
    const amount = min(free(s), policy.target - available(s))
    s.cash -= amount
    s.c += amount
    s.principal += amount
  }
  const a = available(s)
  const sellable = s.positions
    ? Object.values(s.positions).some(
        (p) => p.qty > 0n && (s.stale || mul(p.qty, p.mark) >= rules.notional),
      )
    : s.qty >= rules.step &&
      (s.stale || !s.mark || mul((s.qty / rules.step) * rules.step, s.mark) >= rules.notional)
  if (!blocked && a + free(s) < minimum && !s.order && !s.pending.length && !sellable) {
    finish(s, 'DEAD', 'INSUFFICIENT_SETTLED_CAPITAL')
    return
  }
  if (s.time >= deadline(s)) {
    finish(s, 'COMPLETED', 'OBSERVATION_END')
    return
  }
  const d = runway(s)
  const next =
    blocked || a < minimum
      ? 0
      : d === null || d >= q('90')
        ? 4
        : d >= q('30')
          ? 3
          : d >= q('7')
            ? 2
            : 1
  const current = levels.indexOf(s.tier)
  if (next <= current) {
    s.streak = 0
    s.tier = levels[next]
  } else if (!current) {
    s.tier = 'CRITICAL'
    s.streak = 0
  } else if (closing && ++s.streak >= 2) {
    s.tier = levels[current + 1]
    s.streak = 0
  }
}
export function snapshot(s: State) {
  return {
    instance: s.id,
    version: s.version,
    policy: s.policyHash,
    utc: utc(s.time),
    day: s.day,
    group: s.cfg.group,
    status: status(s),
    reason: s.reason,
    W: equity(s),
    T: s.cash + exposure(s),
    cash: s.cash,
    C: s.c,
    R: s.r,
    A: available(s),
    held: held(s),
    frozen: s.order?.held ?? 0n,
    btc: s.qty,
    positions: s.positions,
    exposure: exposure(s),
    withdrawable: free(s) + max(0n, available(s)) + s.r,
    realized: s.realized,
    unrealized: exposure(s) - s.cost,
    fees: s.fees,
    model: s.model,
    research: s.research,
    fixed: s.running,
    principal: s.principal,
    shared: s.shared,
    burn: burn(s),
    days: runway(s),
    totalDays: runway(s, true),
    remaining: dailyLeft(s),
    maxExposure: cap(s),
    drawdown: dd(s),
    maxDrawdown: s.maxDD,
    halt: s.drawdownHalt || s.dailyHalt,
    faults: s.faults,
    stale: s.stale,
    trades: s.trades,
    calls: s.calls,
    waits: s.waits,
    manual: s.manual,
    nextCheck: s.terminal ? null : utc(s.lastCheck),
    end: utc(deadline(s)),
  }
}
