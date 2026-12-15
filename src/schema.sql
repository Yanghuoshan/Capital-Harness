CREATE TABLE instances (
 id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL,
 policy_hash TEXT NOT NULL, terminal_at INTEGER, owner TEXT, lease_until INTEGER
);
CREATE TRIGGER terminal_lock BEFORE UPDATE ON instances WHEN OLD.terminal_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'TERMINAL'); END;
CREATE TABLE events(seq INTEGER PRIMARY KEY, type TEXT, utc TEXT, payload TEXT, prev_hash TEXT, hash TEXT UNIQUE);
CREATE TABLE snapshots(seq INTEGER PRIMARY KEY REFERENCES events, state TEXT);
CREATE TABLE journal(txn_id INTEGER REFERENCES events, account TEXT, amount TEXT, PRIMARY KEY(txn_id,account));
CREATE TABLE tasks(id TEXT PRIMARY KEY, maximum TEXT, spent TEXT, steps INTEGER, expires INTEGER);
CREATE TABLE reservations(call_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks, max_cost TEXT, actual_cost TEXT, status TEXT, provider_event_id TEXT UNIQUE);
CREATE TABLE bills(id TEXT PRIMARY KEY, call_id TEXT REFERENCES reservations, amount TEXT, kind TEXT);
CREATE TABLE orders(id TEXT PRIMARY KEY, side TEXT, qty TEXT, status TEXT, remaining TEXT, held TEXT);
CREATE TABLE order_events(seq INTEGER PRIMARY KEY, id TEXT REFERENCES orders, status TEXT, utc TEXT);
CREATE TABLE fills(trade_id TEXT, order_id TEXT REFERENCES orders, qty TEXT, price TEXT, fee TEXT, PRIMARY KEY(order_id,trade_id));
CREATE TABLE requests(id TEXT PRIMARY KEY, digest TEXT, response TEXT);
CREATE TABLE experiments(id TEXT PRIMARY KEY, trial_no INTEGER UNIQUE, hypothesis TEXT, code_hash TEXT, data_hash TEXT, cutoff INTEGER, seed INTEGER, cost TEXT, result TEXT);
CREATE TABLE strategies(hash TEXT PRIMARY KEY, evidence TEXT, status TEXT, approver TEXT, expires_at INTEGER);
CREATE TABLE memory(id TEXT PRIMARY KEY, category TEXT, claim TEXT, evidence TEXT, market TEXT, expiry INTEGER, verified INTEGER);
CREATE TABLE guard.registry(id TEXT PRIMARY KEY, terminal TEXT, final_state TEXT, last_hash TEXT, report TEXT, report_hash TEXT);
CREATE TRIGGER guard.permanent BEFORE UPDATE ON registry WHEN OLD.terminal IS NOT NULL
BEGIN SELECT RAISE(ABORT,'TERMINAL'); END;
CREATE TABLE guard.adjustments(id TEXT PRIMARY KEY, call_id TEXT UNIQUE, kind TEXT, amount TEXT, offset_amount TEXT, prev_hash TEXT, hash TEXT UNIQUE);
CREATE TABLE guard.resolution(singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT, hash TEXT);
