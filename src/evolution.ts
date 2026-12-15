import { compile, int, obj, oneOf, str, arr, opt, lit, union } from '@earendil-works/pi-schema'
import { readFileSync } from 'node:fs'
import { Book } from './book.ts'
import { BAR, check, fmt, json, sha, utc } from './core.ts'
import { price, quote, reserve, settle, timeout } from './gateway.ts'
import { available, dailyLeft, deadline, runway, uncertain } from './state.ts'
import { worker, workerHash, training, interval, type Window } from './worker.ts'
import type { Bar } from './market.ts'

const families = ['trend', 'breakout', 'reversion'] as const
const filters = ['risingMean', 'aboveSlow', 'positiveMomentum', 'calm', 'pullback'] as const
type Gate = (typeof filters)[number]
type Rule = {
  gates: Gate[]
  family: (typeof families)[number]
  fast: number
  slow: number
  threshold: number
  rangeLimit: number
}
const ruleSchema = obj({
  gates: opt(arr(oneOf(filters), { maxItems: 3 })),
  family: oneOf(families),
  fast: int({ minimum: 3, maximum: 48 }),
  slow: int({ minimum: 15, maximum: 180 }),
  threshold: int({ minimum: 0, maximum: 500 }),
  rangeLimit: int({ minimum: 100, maximum: 5000 }),
})
const proposal = obj({ hypothesis: str({ minLength: 4, maxLength: 256 }), rule: ruleSchema })
const responseSchema = union([proposal, obj({ action: lit('WAIT') })])
const validator = compile(proposal)
export function parseProposal(raw: unknown) {
  const result = validator.validate(raw)
  check(result.ok, 'INVALID_PROPOSAL')
  const { hypothesis, rule } = result.value
  check(rule.fast < rule.slow, 'INVALID_PERIODS')
  const { family, fast, slow, threshold, rangeLimit } = rule
  const gates = Array.from(new Set(rule.gates ?? [])).sort()
  return { hypothesis, rule: { family, fast, slow, threshold, rangeLimit, gates } }
}
const instruction =
  'Design a falsifiable long-only BTC rule improving fee-adjusted return and drawdown vs SMA20/60. Use feedback to revise the best rule or explore another family. fast < slow in 4h bars. threshold is minimum momentum, breakout margin or dip in bps. rangeLimit caps high-low range in bps. Return a new JSON hypothesis and rule matching schema. Compose up to three entry gates with AND. Return {"action":"WAIT"} if no worthwhile change. Never send code.'
export const evolutionHash = sha([
  workerHash,
  readFileSync(new URL('./evolution.ts', import.meta.url), 'utf8'),
])
type Trial = {
  id: string
  parent: string | null
  rule: Rule
  hypothesis: string
  score: number
  net: number
  double: number
  extraDD: number
  fills: number
  wins: number
  hash: string
}
function history(b: Book): Trial[] {
  return b
    .all("SELECT payload FROM events WHERE type='EVOLUTION' ORDER BY seq")
    .map((r) => JSON.parse(r.payload).data.trial)
}
function champion(trials: Trial[]) {
  return trials.reduce<Trial | undefined>(
    (best, t) => (!best || t.score > best.score ? t : best),
    undefined,
  )
}
// UCB exploration across families, then mutate the strongest member of that family.
function propose(trials: Trial[], seed: number, drift: number) {
  const n = trials.length
  const arms = families
    .map((family) => {
      const members = trials.filter((t) => t.rule.family === family)
      const reward = members.reduce((a, t) => a + Math.tanh(t.score / 1e8), 0)
      return {
        family,
        parent: champion(members),
        value: members.length
          ? reward / members.length + Math.sqrt((2 * Math.log(n + 1)) / members.length)
          : 10 + (family === (drift < 0 ? 'reversion' : 'trend') ? 1 : 0),
      }
    })
    .sort((a, b) => b.value - a.value)
  const { family, parent } = arms[0]
  let x = (seed + n * 2654435761) >>> 0
  const rand = (m: number) => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    return Math.floor((x * m) / 2 ** 32)
  }
  const base = parent?.rule ?? {
    fast: 6 + rand(12),
    slow: 30 + rand(66),
    threshold: rand(70),
    rangeLimit: 1200 + rand(2200),
  }
  const clip = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x))
  for (let i = 0; i < 32; i++) {
    const fast = clip(base.fast + rand(13) - 6, 3, 48)
    const slow = clip(base.slow + rand(41) - 20, Math.max(15, fast + 1), 180)
    const threshold = clip(
      base.threshold + rand(41) - (parent && parent.double < parent.net ? 5 : 20),
      0,
      500,
    )
    const rangeLimit = clip(
      base.rangeLimit + rand(801) - (parent && parent.extraDD > 0 ? 650 : 400),
      100,
      5000,
    )
    const gates = new Set<Gate>(parent?.rule.gates)
    if (n >= 3 && rand(3) !== 0) {
      const gate = filters[rand(filters.length)]
      if (gates.has(gate)) gates.delete(gate)
      else if (gates.size < 3) gates.add(gate)
    }
    const rule = { family, fast, slow, threshold, rangeLimit, gates: Array.from(gates).sort() }
    if (!trials.some((t) => sha(t.rule) === sha(rule)))
      return {
        parent: parent?.id ?? null,
        rule,
        hypothesis:
          {
            trend: '均线趋势叠加动量确认',
            breakout: '突破前高后以短窗低点退出',
            reversion: '回落买入并在短均线退出',
          }[family] +
          '，窗口 ' +
          fast +
          '/' +
          slow +
          '，阈值 ' +
          threshold +
          ' bp，振幅上限 ' +
          rangeLimit +
          ' bp，过滤条件 ' +
          (rule.gates.join('+') || '无') +
          '，预计双倍费率下仍优于基线且不扩大回撤。',
      }
  }
  throw Error('SEARCH_EXHAUSTED')
}
export type Planner = (input: string) => Promise<{ text: string; input: number; output: number }>
export function ollama(model: string): Planner {
  check(
    /^[a-zA-Z0-9._-]+(:[a-zA-Z0-9._-]+)?$/.test(model) && !/cloud/i.test(model),
    'LOCAL_MODEL_REQUIRED',
  )
  return async (input) => {
    const res = await fetch('http://127.0.0.1:11434/api/generate', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json' },
      body: json({
        model,
        prompt: input,
        stream: false,
        think: false,
        format: responseSchema,
        options: { temperature: 0.4, num_ctx: 3000, num_predict: 512 },
      }),
    })
    check(res.ok, 'LOCAL_MODEL_ERROR')
    const r = (await res.json()) as {
      response: string
      prompt_eval_count: number
      eval_count: number
    }
    return { text: r.response, input: r.prompt_eval_count, output: r.eval_count }
  }
}
function evaluate(bars: Bar[], windows: number[][], spec: Rule, fee: number) {
  const rows = bars.map((b) =>
    [b.close, b.bid, b.ask, b.volume].map((v) => {
      check(Number.isSafeInteger(Number(v)), 'PRICE_OUT_OF_RANGE')
      return Number(v)
    }),
  )
  return worker<{ windows: Window[]; blocks: number[] }>({ job: 'study', rows, windows, fee, spec })
}
function stats(w: Window[]) {
  const total = (k: keyof Window) => w.reduce((n, v) => n + v[k].delta, 0)
  const net = total('normal'),
    double = total('double')
  const extraDD = Math.max(0, ...w.map((v) => v.normal.trial.maxDD - v.normal.baseline.maxDD))
  const worst = Math.min(net, double, total('delay'), total('partial'), total('missing'))
  const fills = w.reduce((n, v) => n + v.normal.trial.fills, 0)
  const wins = w.filter((v) => v.normal.delta > 0).length
  return {
    net,
    double,
    extraDD,
    fills,
    wins,
    score: Math.floor((net + double + worst) / 3) - 100 * extraDD,
  }
}
export function partition(bars: Bar[]) {
  const { visible, windows } = training(bars)
  if (windows.length < 5) return null
  const [lo, hi] = windows.at(-1)!
  return {
    data: visible.slice(0, lo),
    windows: windows.slice(0, -1),
    confirmation: visible.slice(0, hi),
    lo,
    hi,
  }
}
function permitted(b: Book, cost: bigint) {
  const s = b.state()
  return (
    !s.terminal &&
    !s.pending.length &&
    !uncertain(s) &&
    !s.stale &&
    s.tier === 'HEALTHY' &&
    available(s) >= cost &&
    dailyLeft(s) >= cost
  )
}
export async function generation(b: Book, bars: Bar[], planner?: Planner) {
  const s = b.state()
  const cost = quote('research'),
    budget = cost + (planner ? quote('review') : 0n)
  if (!permitted(b, budget)) return 'BUDGET_DENIED'
  const split = partition(bars.filter((v) => v.time <= s.time))
  if (!split) return 'INSUFFICIENT_DATA'
  const { data, windows } = split
  const trials = history(b)
  const digest = sha(data)
  const cohort = sha([evolutionHash, split.confirmation])
  const first = b.one("SELECT payload FROM events WHERE type='EVOLUTION' ORDER BY seq LIMIT 1")
  if (first) check(JSON.parse(first.payload).data.cohort === cohort, 'DATA_CHANGED')
  if (trials.length >= 24 || b.one("SELECT seq FROM events WHERE type='CONFIRMATION'"))
    return 'CLOSED'
  const trialNo = Number(b.one('SELECT count(*) n FROM experiments').n) + 1
  if (b.one("SELECT seq FROM events WHERE type IN ('INVALID_PROPOSAL','MODEL_WAIT')"))
    return 'CLOSED'
  const id = 'evo-' + trialNo
  const drift = Math.round((Number(data.at(-1)!.close) / Number(data.at(-181)!.close) - 1) * 10000)
  let action
  if (planner) {
    const call = id + '-model'
    const best = champion(trials)
    const compact = (t: Trial) => ({
      rule: t.rule,
      net: t.net,
      double: t.double,
      extraDD: t.extraDD,
      fills: t.fills,
      score: t.score,
    })
    const input = json({
      instruction,
      drift30dBps: drift,
      units: '1e-8 USDT or ratio',
      best: best && compact(best),
      recent: trials.slice(-3).map(compact),
      available: available(s),
      runway: runway(s),
      budget,
    })
    check(Buffer.byteLength(input) < 2500, 'CONTEXT_LIMIT')
    reserve(b, call, 'review', s.version, id, budget)
    let answer
    try {
      answer = await planner(input)
      const usage = { input: answer.input, output: answer.output }
      const current = b.state()
      const valid = current.version === s.version + 1 && !current.terminal && !uncertain(current)
      settle(b, call, 'bill-' + call, price(usage), usage)
      if (!valid || !permitted(b, cost)) return 'STALE_STATE'
    } catch {
      if (!b.state().terminal && b.state().pending.some((p) => p.id === call)) timeout(b, call)
      return 'MODEL_UNRESOLVED'
    }
    try {
      const raw = JSON.parse(answer.text)
      if (raw?.action === 'WAIT' && Object.keys(raw).length === 1) {
        b.change('MODEL_WAIT', (v) => {
          v.waits++
          return { call }
        })
        return 'WAIT'
      }
      const parsed = parseProposal(raw)
      check(!trials.some((t) => sha(t.rule) === sha(parsed.rule)), 'DUPLICATE')
      action = { ...parsed, parent: best?.id ?? null }
    } catch {
      b.change('INVALID_PROPOSAL', () => ({ call, responseHash: sha(String(answer.text)) }))
      return 'INVALID_PROPOSAL'
    }
  } else action = propose(trials, s.cfg.seed, drift)
  const hash = sha([workerHash, action.rule])
  const version = planner ? s.version + 2 : s.version
  b.change('RESEARCH_PLAN', () => ({ id, action, hash, digest, cohort, cost }), version)
  reserve(b, id, 'research', version + 1, id, budget)
  let outcome
  try {
    outcome = evaluate(data, windows, action.rule, s.cfg.feeBps)
  } catch {
    outcome = null
  }
  const current = b.state()
  settle(b, id, 'bill-' + id, cost)
  if (current.terminal || current.version !== version + 2 || b.state().terminal)
    return 'STALE_STATE'
  const cutoff = data.at(-1)!.time + BAR
  const trial = {
    id,
    ...action,
    hash,
    ...(outcome
      ? stats(outcome.windows)
      : { score: -1e12, net: 0, double: 0, extraDD: 0, fills: 0, wins: 0 }),
  }
  const result = {
    status: outcome ? 'SEARCH_ONLY' : 'FAILED',
    trial,
    windows: outcome?.windows,
    ci: outcome ? interval(outcome.blocks, s.cfg.seed, trialNo) : null,
  }
  b.change(
    'EVOLUTION',
    () => {
      b.db
        .prepare('INSERT INTO experiments VALUES(?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          trialNo,
          action.hypothesis,
          hash,
          digest,
          cutoff,
          s.cfg.seed,
          fmt(cost),
          json(result),
        )
      b.db
        .prepare('INSERT INTO memory VALUES(?,?,?,?,?,?,?)')
        .run(id, 'experiment', json(trial), json([id]), 'BTC/USDT', deadline(s), s.time)
      return { trial, digest, cohort, cutoff: utc(cutoff), status: result.status }
    },
    version + 3,
  )
  return result.status
}
export function confirmWinner(b: Book, bars: Bar[]) {
  const s = b.state()
  const trials = history(b),
    best = champion(trials)
  if (
    !best ||
    !permitted(b, quote('research')) ||
    b.one("SELECT seq FROM events WHERE type='CONFIRMATION'")
  )
    return null
  const split = partition(bars.filter((v) => v.time <= s.time))
  check(split, 'INSUFFICIENT_DATA')
  const { confirmation, lo, hi } = split
  const first = b.one("SELECT payload FROM events WHERE type='EVOLUTION' ORDER BY seq LIMIT 1")
  check(
    JSON.parse(first.payload).data.cohort === sha([evolutionHash, confirmation]),
    'DATA_CHANGED',
  )
  const id = 'confirm-' + best.id
  reserve(b, id, 'research', s.version)
  let outcome
  try {
    outcome = evaluate(confirmation, [[lo, hi]], best.rule, s.cfg.feeBps)
  } catch {
    outcome = null
  } finally {
    settle(b, id, 'bill-' + id, quote('research'))
  }
  if (b.state().terminal) return null
  if (!outcome)
    return b.change(
      'CONFIRMATION',
      () => ({ status: 'FAILED', best, failed: ['worker'] }),
      s.version + 2,
    )
  const result = stats(outcome.windows)
  const ci = interval(outcome.blocks, s.cfg.seed, trials.length)
  const checks = {
    positiveWindows: best.wins >= 3,
    searchDrawdown: best.extraDD === 0,
    searchDouble: best.double > 0,
    positive: result.net > 0,
    double: result.double > 0,
    drawdown: result.extraDD === 0,
    fills: result.fills >= 2,
    interval: !!ci && ci[0] > 0,
  }
  const failed = Object.keys(checks).filter((k) => !checks[k as keyof typeof checks])
  const passed = !failed.length
  const status = passed ? 'SHADOW_ONLY' : 'REJECTED'
  return b.change(
    'CONFIRMATION',
    () => {
      if (passed)
        b.db
          .prepare("INSERT INTO strategies VALUES(?,?,'SHADOW_ONLY',NULL,?)")
          .run(best.hash, json([best.id, id]), deadline(s))
      return {
        status,
        failed,
        best,
        result,
        ci,
        from: utc(confirmation[lo].time),
        to: utc(confirmation[hi - 1].time),
        dataHash: sha(confirmation),
      }
    },
    s.version + 2,
  )
}
