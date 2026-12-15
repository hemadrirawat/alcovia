import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS cros (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT
);

-- There is deliberately NO stage column. A student's stage is derived from the
-- milestone timestamps (see the pipeline view), so it cannot drift from reality.
CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  identity_key TEXT NOT NULL UNIQUE,      -- parent contact + student name: one onboarding per child
  name TEXT NOT NULL, phone TEXT,
  parent_name TEXT, parent_phone TEXT, parent_email TEXT,
  grade TEXT, consent_at INTEGER,
  plan TEXT NOT NULL CHECK (plan IN ('paid','trial')),
  cro_id INTEGER NOT NULL REFERENCES cros(id),
  login_code TEXT UNIQUE,
  tree_version INTEGER,
  paused_at INTEGER,
  created_at INTEGER NOT NULL,
  form_completed_at INTEGER,
  first_login_at INTEGER,
  onboarded_at INTEGER,
  last_activity_at INTEGER
);

CREATE VIEW IF NOT EXISTS pipeline AS
SELECT s.*,
  CASE WHEN onboarded_at IS NOT NULL THEN 'active'
       WHEN first_login_at IS NOT NULL THEN 'questions'
       WHEN form_completed_at IS NOT NULL THEN 'app'
       ELSE 'form' END AS stage,
  COALESCE(onboarded_at, first_login_at, form_completed_at, created_at) AS stage_since
FROM students s;

-- Every webhook we ever accepted. The primary key is what makes retries harmless.
CREATE TABLE IF NOT EXISTS inbound_events (
  id TEXT PRIMARY KEY, type TEXT, payload TEXT NOT NULL,
  outcome TEXT NOT NULL, student_id INTEGER, received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (        -- append-only audit trail per student
  id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, type TEXT NOT NULL,
  detail TEXT, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_student ON events(student_id, id);

CREATE TABLE IF NOT EXISTS form_links (
  id TEXT PRIMARY KEY, student_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);

-- Transactional outbox: rows are written in the same transaction as the state change
-- that caused them; the dispatcher sends them afterwards.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  group_key TEXT NOT NULL,                 -- one logical notification to one person
  student_id INTEGER, role TEXT NOT NULL, step TEXT,
  template TEXT NOT NULL, channel TEXT NOT NULL, address TEXT NOT NULL,
  fallback TEXT NOT NULL DEFAULT '[]',     -- [{channel,address}] still to try
  subject TEXT, body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','sending','sent','delivered','failed','cancelled')),
  manual INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,                 -- when the rules wanted it to go
  send_at INTEGER NOT NULL,                -- when it may go (quiet hours, retry backoff)
  expires_at INTEGER, lease_until INTEGER,
  provider_id TEXT UNIQUE, error TEXT, unconfirmed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, sent_at INTEGER, delivered_at INTEGER
);
CREATE INDEX IF NOT EXISTS messages_due ON messages(status, send_at);
CREATE INDEX IF NOT EXISTS messages_student ON messages(student_id, id);
CREATE INDEX IF NOT EXISTS messages_group ON messages(group_key);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL, at INTEGER NOT NULL,
  outcome TEXT NOT NULL, detail TEXT
);
CREATE INDEX IF NOT EXISTS attempts_message ON attempts(message_id);

CREATE TABLE IF NOT EXISTS bad_addresses (
  channel TEXT, address TEXT, reason TEXT, at INTEGER, PRIMARY KEY (channel, address)
);

-- Durable timers. Anything that must happen later is a row here, never a setTimeout.
CREATE TABLE IF NOT EXISTS timers (
  id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, kind TEXT NOT NULL,
  ref TEXT NOT NULL DEFAULT '', next_at INTEGER NOT NULL, anchor_at INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0, round INTEGER NOT NULL DEFAULT 1,
  phase TEXT NOT NULL DEFAULT 'reminding', active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (student_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS timers_due ON timers(active, next_at);

CREATE TABLE IF NOT EXISTS issues (        -- the "needs attention" list
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, student_id INTEGER,
  severity TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT,
  created_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT
);

CREATE TABLE IF NOT EXISTS templates (key TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trees (version INTEGER PRIMARY KEY, json TEXT NOT NULL, published_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS answers (
  student_id INTEGER, question_id TEXT, value TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (student_id, question_id)
);

CREATE TABLE IF NOT EXISTS study_logs (
  student_id INTEGER, day TEXT, note TEXT, at INTEGER NOT NULL, PRIMARY KEY (student_id, day)
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, title TEXT NOT NULL,
  starts_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled'
);

-- Stand-in for the outside world (Twilio / Gupshup / SES). Not part of the engine.
CREATE TABLE IF NOT EXISTS mock_phone (
  provider_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
  channel TEXT, address TEXT, body TEXT, accepted_at INTEGER,
  receipt TEXT, receipt_at INTEGER, receipt_done INTEGER NOT NULL DEFAULT 0
);
`;

/** Thin wrapper over SQLite: prepared-statement helpers plus re-entrant transactions. */
export class Db {
  #cache = new Map();
  #depth = 0;

  constructor(path) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    this.raw.exec(SCHEMA);
  }
  #stmt(sql) {
    if (!this.#cache.has(sql)) this.#cache.set(sql, this.raw.prepare(sql));
    return this.#cache.get(sql);
  }
  get(sql, ...args) { return this.#stmt(sql).get(...args); }
  all(sql, ...args) { return this.#stmt(sql).all(...args); }
  /** Returns the number of rows changed. */
  run(sql, ...args) { return Number(this.#stmt(sql).run(...args).changes); }
  insert(sql, ...args) { return Number(this.#stmt(sql).run(...args).lastInsertRowid); }

  /** `fn` must be synchronous, so nothing can interleave. Nested calls join the outer transaction. */
  tx(fn) {
    if (this.#depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.#depth++;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    } finally {
      this.#depth--;
    }
  }

  getKv(key) {
    const row = this.get('SELECT value FROM kv WHERE key = ?', key);
    return row ? JSON.parse(row.value) : undefined;
  }
  setKv(key, value) {
    this.run('INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }
}
