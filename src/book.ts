import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import {
  check,
  decode,
  encode,
  fmt,
  json,
  q,
  sha,
  utc,
  validId,
  mul,
  bp,
  max,
  DAY,
} from './core.ts'
import {
  balances,
  closeDay,
  defaults,
  equity,
  exposure,
  evaluate,
  finish,
  initial,
  snapshot,
  spend,
  status,
  minimum,
  rules,
  type Config,
  type Fault,
  type State,
} from './state.ts'

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
const leaseMs = 30000
type Row = Record<string, string>
type OpenOptions = {
  config?: Partial<Config>
  capital?: { cash: bigint; c: bigint; r: bigint }
}
const postings = (s: State, prior?: State) => {
  const before = prior ? balances(prior) : null
  const after = balances(s)
  const lines = (Object.keys(after) as (keyof typeof after)[])
    .map((k) => [k, after[k] - (before?.[k] ?? 0n)] as const)
    .filter(([, n]) => n)
  check(!lines.reduce((sum, [, n]) => sum + n, 0n), 'UNBALANCED')
  return lines.map(([k, n]) => [k, fmt(n)])
}
function report(s: State, lastHash: string) {
  const net = s.realized - s.fees
  return {
    ...snapshot(s),
    started: utc(s.cfg.start),
    strategy: s.cfg.strategyHash,
    modelHash: s.cfg.modelHash,
    lastHash,
    pending: s.pending,
    order: s.order,
    remainingBTC: s.qty,
    operatingCost: spend(s),
    netTrading: net,
    profitableTradingButNetLoss: net + exposure(s) - s.cost > 0n && equity(s) < s.startW,
    cheapest: s.lastAlternative,
    minimum,
    settlement:
      s.pending.length || s.order
        ? 'pending'
        : s.faults.length || exposure(s)
          ? 'manual_review'
          : 'reconciled',
  }
}

export class Book {
  db: DatabaseSync
  owner = randomUUID()
  id: string
  constructor(path: string, options?: OpenOptions) {
    const memory = path === ':memory:'
    const guard = memory ? path : path + '.registry.sqlite'
    const create = options !== undefined || memory
    if (!memory)
      check(
        create ? !existsSync(path) && !existsSync(guard) : existsSync(path) && existsSync(guard),
        create ? 'INSTANCE_EXISTS' : 'MISSING_LEDGER_OR_REGISTRY',
      )
    this.db = new DatabaseSync(path)
    this.db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON',
    )
    this.db.prepare('ATTACH DATABASE ? AS guard').run(guard)
    this.db.exec('PRAGMA guard.synchronous=FULL')
    try {
      if (create) {
        this.id = randomUUID()
        validId(this.id)
        this.transaction(() => {
          this.db.exec(schema)
          for (const table of [
            'events',
            'snapshots',
            'journal',
            'fills',
            'bills',
            'order_events',
            'guard.adjustments',
            'guard.resolution',
            'guard.registry',
          ]) {
            for (const op of ['DELETE', 'UPDATE']) {
              if (table === 'guard.registry' && op === 'UPDATE') continue
              this.db.exec(
                `CREATE TRIGGER ${table}_no_${op} BEFORE ${op} ON ${table.split('.').at(-1)} BEGIN SELECT RAISE(ABORT,'APPEND_ONLY'); END`,
              )
            }
          }
          const s = initial(this.id, { ...defaults, ...options?.config }, options?.capital)
          this.db
            .prepare('INSERT INTO instances VALUES(?,0,?,?,NULL,?,?)')
            .run(this.id, s.tier, s.policyHash, this.owner, Date.now() + leaseMs)
          this.db.prepare('INSERT INTO guard.registry(id) VALUES(?)').run(this.id)
          this.db
            .prepare('INSERT INTO strategies VALUES(?,?,?,?,?)')
            .run(s.cfg.strategyHash, '[]', 'BASELINE', 'simulation', s.cfg.start + s.cfg.days * DAY)
          this.commit(s, 'GENESIS', { cfg: s.cfg, capital: [s.cash, s.c, s.r] })
        })
      } else {
        this.id = this.one('SELECT id FROM instances').id
        check(this.guard()?.id === this.id, 'REGISTRY_MISMATCH')
        this.verify()
        const s = this.state()
        if (
          !s.terminal &&
          s.pending.some((p) => !p.timeout) &&
          Number(this.one('SELECT lease_until FROM instances').lease_until) <= Date.now()
        ) {
          this.change(
            'RECOVER_PENDING',
            (v) => {
              for (const p of v.pending) p.timeout = true
              this.db.exec("UPDATE reservations SET status='TIMEOUT' WHERE status='RESERVED'")
              return { pending: v.pending }
            },
            s.version,
          )
        }
      }
    } catch (e) {
      this.db.close()
      throw e
    }
  }
  one(sql: string, ...args: (string | number)[]) {
    return this.db.prepare(sql).get(...args) as Row
  }
  all(sql: string, ...args: (string | number)[]) {
    return this.db.prepare(sql).all(...args) as Row[]
  }
  guard() {
    return this.one('SELECT * FROM guard.registry WHERE id=?', this.id)
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  close() {
    this.db
      .prepare(
        'UPDATE instances SET owner=NULL,lease_until=0 WHERE owner=? AND terminal_at IS NULL',
      )
      .run(this.owner)
    this.db.close()
  }
  state() {
    const g = this.guard()
    check(g, 'REGISTRY_MISSING')
    const s = decode<State>(
      g.final_state ?? this.one('SELECT state FROM snapshots ORDER BY seq DESC LIMIT 1').state,
    )
    check(s.id === this.id && s.terminal === (g.terminal ?? null), 'TERMINAL_MISMATCH')
    return s
  }
  private commit(s: State, type: string, data: unknown, prior?: State) {
    evaluate(s, type === 'DAY_CLOSE' || (type === 'FRAME' && prior?.day !== s.day))
    check(
      s.cash >= 0n && s.r >= 0n && s.cost >= 0n && s.qty >= 0n && (s.order?.held ?? 0n) <= s.cash,
      'NEGATIVE_ASSET',
    )
    const lines = postings(s, prior)
    const prev = this.one('SELECT hash FROM events ORDER BY seq DESC LIMIT 1')?.hash ?? 'GENESIS'
    const payload = encode({
      data,
      alerts: s.alerts,
      principal: s.principal - (prior?.principal ?? 0n),
      shared: s.shared - (prior?.shared ?? 0n),
    })
    const seq = ++s.version
    const state = encode(s)
    const time = utc(s.time)
    const hash = sha([prev, seq, type, time, payload, state, lines])
    this.db
      .prepare('INSERT INTO events VALUES(?,?,?,?,?,?)')
      .run(seq, type, time, payload, prev, hash)
    this.db.prepare('INSERT INTO snapshots VALUES(?,?)').run(seq, state)
    const insert = this.db.prepare('INSERT INTO journal VALUES(?,?,?)')
    for (const [k, n] of lines) insert.run(seq, k, n)
    const r = this.db
      .prepare(
        'UPDATE instances SET version=?,status=?,terminal_at=?,owner=?,lease_until=? WHERE id=? AND version=?',
      )
      .run(
        seq,
        status(s),
        s.terminal ? s.time : null,
        s.terminal ? null : this.owner,
        s.terminal ? 0 : Date.now() + leaseMs,
        s.id,
        seq - 1,
      )
    check(r.changes === 1, 'STALE_STATE')
    if (s.terminal) {
      if (prior?.order && !s.order && type !== 'MATCH') {
        this.db
          .prepare("UPDATE orders SET status='CANCELED',held='0.00000000' WHERE id=?")
          .run(prior.order.id)
        this.db
          .prepare("INSERT INTO order_events(id,status,utc) VALUES(?,'CANCELED',?)")
          .run(prior.order.id, time)
      }
      const final = json(report(s, hash))
      this.db
        .prepare(
          'UPDATE guard.registry SET terminal=?,final_state=?,last_hash=?,report=?,report_hash=? WHERE id=?',
        )
        .run(s.terminal, state, hash, final, sha(final), s.id)
    }
  }
  // Only trusted supervisor commands enter this transaction. Never expose it as a Pi tool.
  change<T>(type: string, fn: (s: State) => T, expected?: number): T {
    return this.transaction(() => {
      const prior = this.state()
      check(!prior.terminal, 'TERMINAL')
      const row = this.one('SELECT * FROM instances')
      check(
        !row.terminal_at &&
          row.policy_hash === prior.policyHash &&
          Number(row.version) === prior.version,
        'LEDGER_MISMATCH',
      )
      check(expected === undefined || prior.version === expected, 'STALE_STATE')
      if (type !== 'STOP')
        check(
          !row.owner || row.owner === this.owner || Number(row.lease_until) <= Date.now(),
          'LEASE_BUSY',
        )
      const s = structuredClone(prior)
      s.alerts = []
      const result = fn(s)
      check(s.time >= prior.time && s.time <= s.cfg.start + s.cfg.days * DAY, 'INVALID_CLOCK')
      this.commit(s, type, result, prior)
      return result
    })
  }
  tick(to: number) {
    const s = this.state()
    check(
      !s.terminal &&
        Number.isSafeInteger(to) &&
        to >= s.time &&
        to <= s.cfg.start + s.cfg.days * DAY,
      'INVALID_CLOCK',
    )
    for (let t = s.cfg.start + (s.day + 1) * DAY; t <= to; t += DAY) {
      this.change('DAY_CLOSE', (v) => {
        v.time = t
        closeDay(v)
        return { day: v.day }
      })
      if (this.state().terminal) return
    }
    if (this.state().time < to)
      this.change('CLOCK', (v) => {
        v.time = to
        return { to }
      })
  }
  stop(reason = 'OPERATOR') {
    this.change('STOP', (s) => {
      s.manual++
      finish(s, 'STOPPED', reason)
      return { reason }
    })
  }
  fault(f: Fault, on = true) {
    this.change('CONTROL', (s) => {
      s.faults = s.faults.filter((x) => x !== f)
      if (on) {
        s.faults.push(f)
        s.alerts.push(f)
      } else s.manual++
      return { f, on }
    })
  }
  review() {
    this.change('HUMAN_REVIEW', (s) => {
      check(!s.faults.length && !s.stale, 'UNRESOLVED')
      s.drawdownHalt = false
      s.reviewPeak = equity(s)
      s.manual++
      return { approved: true }
    })
  }
  // Deterministic P&L fixture only, never an agent capability.
  fixturePnl(delta: bigint) {
    this.change('FIXTURE_PNL', (s) => {
      check(s.cfg.dataHash === 'fixture' && !s.order && !s.qty, 'FIXTURE_ONLY')
      s.cash += delta
      s.realized += delta
      return { delta }
    })
  }
  // A custodian can confirm the final IOC outcome, never submit a new order.
  resolveOrder(orderId: string, qty: bigint, price: bigint) {
    return this.transaction(() => {
      const s = this.state(),
        o = s.order
      check(s.terminal && o && o.id === orderId && o.status === 'UNKNOWN', 'NO_UNKNOWN_ORDER')
      check(
        qty >= 0n &&
          qty <= o.remaining &&
          qty % rules.step === 0n &&
          price >= 0n &&
          price % rules.tick === 0n,
        'INVALID_FILL',
      )
      const value = mul(qty, price),
        fee = bp(value, s.cfg.feeBps)
      check(
        (qty === 0n && price === 0n) ||
          (price > 0n && (o.side === 'BUY' ? value + fee <= o.held : qty <= s.qty)),
        'INVALID_FILL',
      )
      const data = encode({ orderId, qty, price, fee })
      const old = this.one('SELECT * FROM guard.resolution')
      if (old) {
        check(old.data === data, 'CONFLICT')
        return false
      }
      this.db
        .prepare('INSERT INTO guard.resolution VALUES(1,?,?)')
        .run(data, sha([this.guard().report_hash, data]))
      return true
    })
  }
  settlement() {
    const g = this.guard()
    check(g.terminal && sha(g.report) === g.report_hash, 'NO_VERIFIED_SETTLEMENT')
    const base = JSON.parse(g.report)
    let w = q(base.W),
      c = q(base.C),
      prev = g.report_hash
    const adjustments = this.all('SELECT * FROM guard.adjustments ORDER BY rowid')
    for (const a of adjustments) {
      check(
        prev === a.prev_hash &&
          q(a.amount) + q(a.offset_amount) === 0n &&
          sha([prev, a.id, a.call_id, a.kind, a.amount]) === a.hash,
        'INVALID_SETTLEMENT_CHAIN',
      )
      w += q(a.amount)
      c += q(a.amount)
      prev = a.hash
      base.pending = base.pending.filter((p: { id: string }) => p.id !== a.call_id)
    }
    const state = this.state()
    let cash = state.cash,
      qty = state.qty,
      fee = 0n
    const resolution = this.one('SELECT * FROM guard.resolution')
    if (resolution) {
      check(
        state.order && resolution.hash === sha([g.report_hash, resolution.data]),
        'INVALID_CUSTODY_FILL',
      )
      const fill = decode<{ qty: bigint; price: bigint; fee: bigint }>(resolution.data)
      const signedQty = state.order.side === 'BUY' ? fill.qty : -fill.qty
      fee = fill.fee
      cash -= mul(signedQty, fill.price) + fee
      qty += signedQty
      w += cash - state.cash + mul(qty, state.mark) - mul(state.qty, state.mark)
      base.order = null
      base.frozen = fmt(0n)
      base.resolution = JSON.parse(json(fill))
      prev = sha([prev, resolution.hash])
    }
    const outstanding = state.pending.filter((p) => !adjustments.some((a) => a.call_id === p.id))
    const holds = outstanding.reduce((v, p) => v + p.max, 0n)
    const marked = state.positions ? exposure(state) : mul(qty, state.mark)
    return {
      ...base,
      W: fmt(w),
      T: fmt(cash + marked),
      cash: fmt(cash),
      btc: fmt(qty),
      exposure: fmt(marked),
      remainingBTC: fmt(qty),
      fees: fmt(state.fees + fee),
      withdrawable: fmt(cash - q(base.frozen) + max(0n, c - holds) + state.r),
      C: fmt(c),
      A: fmt(c - holds),
      held: fmt(holds),
      adjustments,
      reportHash: prev,
      settlement:
        outstanding.length || base.order
          ? 'pending'
          : marked || state.faults.length || c < 0n
            ? 'manual_review'
            : 'reconciled',
    }
  }
  // Independent custody ledger survives a rollback of the simulation database.
  adjust(id: string, amount: bigint, callId: string | null = null) {
    validId(id)
    return this.transaction(() => {
      const report = this.settlement()
      const old = this.one('SELECT * FROM guard.adjustments WHERE id=?', id)
      if (old) {
        check(old.amount === fmt(amount) && old.call_id === callId, 'CONFLICT')
        return false
      }
      check(!this.one('SELECT id FROM bills WHERE id=?', id), 'DUPLICATE_BILL')
      if (callId)
        check(
          amount <= 0n && report.pending.some((p: PendingRef) => p.id === callId),
          'NOT_PENDING',
        )
      const kind = callId ? 'LATE_BILL' : amount >= 0n ? 'REFUND' : 'CORRECTION'
      const hash = sha([report.reportHash, id, callId, kind, fmt(amount)])
      this.db
        .prepare('INSERT INTO guard.adjustments VALUES(?,?,?,?,?,?,?)')
        .run(id, callId, kind, fmt(amount), fmt(-amount), report.reportHash, hash)
      return true
    })
  }
  verify() {
    let prev = 'GENESIS',
      prior: State | undefined,
      seq = 0
    const lines = this.db.prepare(
      'SELECT account,amount FROM journal WHERE txn_id=? ORDER BY rowid',
    )
    for (const row of this.db
      .prepare('SELECT * FROM events JOIN snapshots USING(seq) ORDER BY seq')
      .iterate() as Iterable<Row>) {
      const s = decode<State>(row.state)
      const actual = lines.all(++seq).map((r) => [r.account, r.amount])
      check(
        row.prev_hash === prev &&
          Number(row.seq) === seq &&
          s.version === seq &&
          s.id === this.id &&
          !prior?.terminal &&
          json(postings(s, prior)) === json(actual) &&
          sha([prev, seq, row.type, row.utc, row.payload, row.state, actual]) === row.hash,
        'INVALID_EVENT_CHAIN',
      )
      prev = row.hash
      prior = s
    }
    const head = this.one('SELECT * FROM instances')
    check(
      prior &&
        prior.version === Number(head.version) &&
        head.status === status(prior) &&
        prior.policyHash === head.policy_hash,
      'INVALID_HEAD',
    )
    let qty = 0n,
      fees = 0n,
      cost = 0n,
      realized = 0n
    const assets = new Map<string, { qty: bigint; cost: bigint }>()
    for (const f of this.all(
      'SELECT fills.*,orders.side FROM fills JOIN orders ON order_id=orders.id ORDER BY fills.rowid',
    )) {
      const asset = prior.positions ? f.order_id.split(':')[0] : 'BTC'
      if (prior.positions) check(Object.hasOwn(prior.positions, asset), 'ASSET_MISMATCH')
      const holding = assets.get(asset) ?? { qty: 0n, cost: 0n }
      qty = holding.qty
      cost = holding.cost
      const value = mul(q(f.qty), q(f.price))
      check(bp(value, prior.cfg.feeBps) === q(f.fee), 'FEE_MISMATCH')
      if (f.side === 'BUY') cost += value
      else {
        check(qty >= q(f.qty), 'INVALID_SALE')
        const basis = (cost * q(f.qty)) / qty
        cost -= basis
        realized += value - basis
      }
      qty += q(f.qty) * (f.side === 'BUY' ? 1n : -1n)
      fees += q(f.fee)
      assets.set(asset, { qty, cost })
    }
    if (prior.positions) {
      for (const [symbol, p] of Object.entries(prior.positions)) {
        const actual = assets.get(symbol) ?? { qty: 0n, cost: 0n }
        check(actual.qty === p.qty && actual.cost === p.cost, 'POSITION_MISMATCH')
      }
      qty = assets.get('BTC')?.qty ?? 0n
      cost = Array.from(assets.values()).reduce((v, p) => v + p.cost, 0n)
    }
    check(
      qty === prior.qty &&
        fees === prior.fees &&
        cost === prior.cost &&
        (prior.cfg.dataHash === 'fixture' || realized === prior.realized),
      'FILL_MISMATCH',
    )
    const orders = this.all(
      "SELECT * FROM orders WHERE status IN ('UNKNOWN','SUBMITTED','PARTIAL')",
    )
    check(
      orders.length === (prior.order ? 1 : 0) &&
        (!prior.order ||
          (orders[0].id === prior.order.id &&
            orders[0].status === prior.order.status &&
            q(orders[0].held) === prior.order.held &&
            q(orders[0].remaining) === prior.order.remaining)),
      'ORDER_MISMATCH',
    )
    const reserved = this.all("SELECT * FROM reservations WHERE status IN ('RESERVED','TIMEOUT')")
    check(
      reserved.length === prior.pending.length &&
        prior.pending.every((p) =>
          reserved.some(
            (r) =>
              r.call_id === p.id &&
              q(r.max_cost) === p.max &&
              (r.status === 'TIMEOUT') === p.timeout,
          ),
        ),
      'RESERVATION_MISMATCH',
    )
    const bills = this.all('SELECT amount FROM bills').reduce((v, r) => v + q(r.amount), 0n)
    check(bills === prior.model + prior.research, 'BILL_MISMATCH')
    const g = this.guard()
    check(
      !prior.terminal || (g.last_hash === prev && encode(prior) === g.final_state),
      'REGISTRY_MISMATCH',
    )
    if (g.terminal) this.settlement()
    return { seq, hash: prev, quarantined: !!g.terminal && !prior.terminal }
  }
}
type PendingRef = { id: string }
