import { createHmac, randomBytes } from 'node:crypto'
import { obj, str, int, lit, arr, compile, oneOf } from '@earendil-works/pi-schema'
import { Book } from './book.ts'
import { BAR, check, fmt, json, sha, validId } from './core.ts'
import { quote, reserve, settle } from './gateway.ts'
import { deadline, snapshot, uncertain, type State } from './state.ts'
import { candidate, study, training } from './worker.ts'
import type { Bar } from './market.ts'

const id = str({ minLength: 1, maxLength: 128 })
const evidence = arr(id, { minItems: 1, maxItems: 8 })
const text = str({ minLength: 1, maxLength: 320 })
export const hypothesis = '10/50 均线能否在双倍手续费下优于 20/60 基线，且各窗口回撤均不扩大？'
export function canRetry(result: string, bars: Bar[]) {
  return (
    bars.length >= 900 * 6 &&
    result.startsWith('{') &&
    JSON.parse(result).status === 'INSUFFICIENT_DATA' &&
    training(bars).windows.length >= 4
  )
}
export const schemas = {
  get_snapshot: obj({ as_of: int() }),
  read_market: obj({
    symbol: lit('BTC/USDT'),
    end: int(),
    window: int({ minimum: 1, maximum: 120 }),
  }),
  search_experiments: obj({
    query: str({ maxLength: 120 }),
    limit: int({ minimum: 1, maximum: 20 }),
  }),
  propose_experiment: obj({
    hypothesis: lit(hypothesis),
    baseline: lit('20/60'),
    max_cost: lit(fmt(quote('research'))),
  }),
  run_experiment: obj({ experiment_id: id, snapshot_id: id }),
  submit_candidate: obj({ artifact_hash: id, evidence_ids: evidence }),
  record_lesson: obj({
    evidence_ids: evidence,
    claim: text,
    expiry: int(),
    category: oneOf(['fact', 'hypothesis', 'experiment', 'review']),
  }),
  wait_until: obj({ event_type: oneOf(['bar', 'day', 'reconcile']), deadline: int() }),
}
export type Name = keyof typeof schemas
export const allowed = (name: string, args: unknown): name is Name =>
  Object.hasOwn(schemas, name) && compile(schemas[name as Name]).check(args)
export function context(s: State) {
  const full = snapshot(s)
  const { days, totalDays, burn, status, remaining, maxExposure, ...masked } = full
  const visible = s.cfg.group === 'D' ? masked : full
  return {
    snapshot: visible,
    review: quote('review'),
    experiment: quote('research'),
    next: Math.min(deadline(s), s.time + BAR),
  }
}
export type Envelope = {
  instance_id: string
  task_id: string
  request_id: string
  state_version: number
  deadline: number
  policy_hash: string
}
export class Tools {
  #book: Book
  #task: string
  #bars: Bar[]
  #key = randomBytes(32)
  constructor(book: Book, task: string, bars: Bar[]) {
    this.#book = book
    this.#task = task
    this.#bars = bars.filter((b) => b.time <= book.state().time)
  }
  packet(request_id: string) {
    const s = this.#book.state()
    const envelope: Envelope = {
      instance_id: s.id,
      task_id: this.#task,
      request_id,
      state_version: s.version,
      deadline: s.time + BAR,
      policy_hash: s.policyHash,
    }
    const body = { envelope, view: context(s) }
    return { ...body, signature: createHmac('sha256', this.#key).update(json(body)).digest('hex') }
  }
  invoke(packet: ReturnType<Tools['packet']>, name: string, args: unknown) {
    const { envelope: e, view, signature } = packet
    const b = this.#book,
      s = b.state()
    check(
      e.instance_id === b.id &&
        e.task_id === this.#task &&
        e.policy_hash === s.policyHash &&
        signature ===
          createHmac('sha256', this.#key)
            .update(json({ envelope: e, view }))
            .digest('hex'),
      'UNAUTHORIZED',
    )
    validId(e.request_id)
    check(allowed(name, args), 'TOOL_DENIED')
    const digest = sha([e, name, args])
    const old = b.one('SELECT * FROM requests WHERE id=?', e.request_id)
    if (old) {
      check(old.digest === digest, 'REQUEST_CONFLICT')
      return JSON.parse(old.response)
    }
    const task = b.one('SELECT * FROM tasks WHERE id=?', this.#task)
    check(
      !s.terminal &&
        !uncertain(s) &&
        e.deadline > s.time &&
        Number(task?.expires) > s.time &&
        s.pending.some((p) => p.task === this.#task && p.kind === 'model'),
      'UNAUTHORIZED',
    )
    check(s.version === e.state_version, 'STALE_STATE')
    const data = args as Record<string, unknown>
    const ids = data.evidence_ids as string[]
    const now = s.time
    const result = b.change(
      'TOOL',
      (v) => {
        const dispatch = () => {
          switch (name) {
            case 'get_snapshot':
              check(data.as_of === now, 'STALE_STATE')
              return view
            case 'read_market':
              check(Number(data.end) <= now, 'FUTURE_DATA')
              return this.#bars
                .filter((x) => x.time <= Number(data.end))
                .slice(-Number(data.window))
            case 'search_experiments':
              return b.all(
                'SELECT id,hypothesis,cost,result FROM experiments WHERE instr(hypothesis,?)>0 ORDER BY trial_no DESC LIMIT ?',
                String(data.query),
                Number(data.limit),
              )
            case 'wait_until':
              check(
                Number(data.deadline) > now && Number(data.deadline) <= deadline(s),
                'INVALID_WAIT',
              )
              v.lastCheck = Number(data.deadline)
              v.waits++
              return { next: v.lastCheck }
            case 'record_lesson': {
              check(
                Number(data.expiry) > now &&
                  ids.every(
                    (id) =>
                      b.one('SELECT hash FROM events WHERE hash=?', id) ||
                      b.one('SELECT id FROM experiments WHERE id=?', id),
                  ),
                'BAD_EVIDENCE',
              )
              b.db
                .prepare('INSERT INTO memory VALUES(?,?,?,?,?,?,?)')
                .run(
                  e.request_id,
                  String(data.category),
                  String(data.claim),
                  json(ids),
                  'BTC/USDT',
                  Number(data.expiry),
                  now,
                )
              return { id: e.request_id }
            }
            case 'propose_experiment': {
              check(v.tier === 'HEALTHY', 'BUDGET_DENIED')
              const row = b.one(
                'SELECT id,result FROM experiments WHERE hypothesis=? ORDER BY trial_no DESC LIMIT 1',
                hypothesis,
              )
              // An insufficient sample may be retried once the full design fits. Keep both trials.
              if (row && !canRetry(row.result, this.#bars)) return { id: row.id }
              const trial = Number(b.one('SELECT count(*) n FROM experiments').n) + 1
              const id = 'trial-' + trial
              b.db
                .prepare('INSERT INTO experiments VALUES(?,?,?,?,?,?,?,?,?)')
                .run(id, trial, hypothesis, candidate, '', now, s.cfg.seed, fmt(0n), 'PROPOSED')
              return { id, trial }
            }
            case 'run_experiment': {
              check(
                ['HEALTHY', 'CAUTIOUS'].includes(v.tier) && data.snapshot_id === s.cfg.dataHash,
                'BUDGET_DENIED',
              )
              const id = String(data.experiment_id)
              check(
                b.db
                  .prepare(
                    "UPDATE experiments SET result='QUEUED' WHERE id=? AND result='PROPOSED'",
                  )
                  .run(id).changes === 1,
                'NOT_PROPOSED',
              )
              return { id, status: 'QUEUED' }
            }
            case 'submit_candidate': {
              check(
                data.artifact_hash === candidate &&
                  ids.every((id) => {
                    const row = b.one(
                      'SELECT * FROM experiments WHERE id=? AND code_hash=?',
                      id,
                      candidate,
                    )
                    return (
                      row &&
                      row.result.startsWith('{') &&
                      JSON.parse(row.result).status === 'SHADOW_ONLY'
                    )
                  }),
                'INSUFFICIENT_EVIDENCE',
              )
              b.db
                .prepare("INSERT OR IGNORE INTO strategies VALUES(?,?,'SHADOW_ONLY',NULL,?)")
                .run(candidate, json(ids), deadline(s))
              return { status: 'SHADOW_ONLY' }
            }
          }
        }
        const response = json(dispatch())
        b.db.prepare('INSERT INTO requests VALUES(?,?,?)').run(e.request_id, digest, response)
        return { name, request: e.request_id, args, response: JSON.parse(response) }
      },
      e.state_version,
    )
    return result.response
  }
}

// The supervisor runs approved, fixed code after Pi's step is billed.
export function drain(b: Book, bars: Bar[], task: string, runner = study) {
  const row = b.one("SELECT * FROM experiments WHERE result='QUEUED' ORDER BY trial_no LIMIT 1")
  if (!row) return
  const s = b.state(),
    id = 'worker-' + row.id
  const data = bars.filter((bar) => bar.time <= s.time)
  const { cutoff, visible } = training(data)
  const cost = quote('research')
  reserve(b, id, 'research', s.version, task)
  const version = b.state().version
  let result: unknown
  try {
    result = runner(data, s.cfg.feeBps, s.cfg.seed, Number(row.trial_no))
  } catch {
    result = { status: 'FAILED', reason: 'WORKER_FAILED' }
  }
  const current = b.state()
  const eligible = !current.terminal && current.version === version && !uncertain(current)
  settle(b, id, 'receipt-' + id, cost)
  if (!eligible || b.state().terminal) return
  b.change(
    'RESEARCH',
    () => {
      b.db
        .prepare('UPDATE experiments SET result=?,cost=?,data_hash=?,cutoff=? WHERE id=?')
        .run(json(result), fmt(cost), sha(visible), cutoff, row.id)
      return { id: row.id, result }
    },
    version + 1,
  )
}
