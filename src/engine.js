import { randomBytes } from 'node:crypto';
import { Db } from './db.js';
import { Clock, MINUTE } from './time.js';
import { seedConfig } from './settings.js';
import { seedTree } from './onboarding.js';
import { MockProvider } from './mockProvider.js';
import { openIssue } from './issues.js';
import { dispatchDue, flagUnconfirmed, handleReceipt, loadStudent, nextMessageAt } from './messages.js';
import { fireFollowup } from './pipeline.js';
import { fireLogNudge, fireSessionTimer } from './monitoring.js';

const TIMER_HANDLERS = {
  followup: fireFollowup,
  log_student: fireLogNudge,
  log_parent: fireLogNudge,
  session_pending: fireSessionTimer,
  session_missed: fireSessionTimer,
};

export function createApp({ dbPath, baseUrl, secret, realNow, provider, demo = false }) {
  const db = new Db(dbPath);
  const clock = new Clock(db, realNow);
  if (!db.getKv('secret')) db.setKv('secret', randomBytes(32).toString('hex'));
  const app = { db, clock, baseUrl, demo, secret: secret ?? db.getKv('secret') };
  app.provider = provider ?? new MockProvider(db, clock);
  app.engine = new Engine(app);
  seed(app);
  return app;
}

export function seed({ db, clock }) {
  db.tx(() => {
    seedConfig(db);
    seedTree(db, clock);
    db.run("INSERT OR IGNORE INTO cros VALUES (1, 'Riya Kapoor', '+919800000001', 'riya@alcovia.example'), (2, 'Dev Mehta', '+919800000002', 'dev@alcovia.example')");
  });
}

/**
 * All pending work lives in the database; the engine just asks "what is due?".
 * Killing the process at any point loses nothing: the next tick picks up the same rows.
 */
class Engine {
  #queue = Promise.resolve();

  constructor(app) { this.app = app; }

  /** One pass at a time in this process. */
  #exclusive(fn) {
    const run = this.#queue.then(fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  tick() { return this.#exclusive(() => this.#drain()); }

  /** Fire and forget, for request handlers that should not wait for a provider. */
  kick() { this.tick().catch((err) => console.error('Engine tick failed; the next tick retries', err)); }

  async #drain() {
    for (let pass = 0; pass < 1000; pass++) {
      const work = this.#fireTimers() + await dispatchDue(this.app) + this.#collectReceipts() + flagUnconfirmed(this.app);
      if (!work) return;
    }
    throw new Error('Engine did not settle');
  }

  #fireTimers() {
    const { db, clock } = this.app;
    const due = db.all(`SELECT t.id FROM timers t JOIN students s ON s.id = t.student_id
      WHERE t.active = 1 AND t.next_at <= ? AND s.paused_at IS NULL ORDER BY t.next_at, t.id LIMIT 500`, clock.now());
    for (const { id } of due) {
      try {
        // Queueing messages and moving the timer on commit together, so a crash cannot split them.
        db.tx(() => {
          const timer = db.get('SELECT * FROM timers WHERE id = ?', id);
          TIMER_HANDLERS[timer.kind](this.app, timer, loadStudent(db, timer.student_id));
        });
      } catch (err) { // one bad student must not stop everyone else
        console.error(`Timer ${id} failed`, err);
        const { student_id: studentId, kind } = db.get('SELECT * FROM timers WHERE id = ?', id);
        db.run('UPDATE timers SET next_at = ? WHERE id = ?', clock.now() + 5 * MINUTE, id);
        openIssue(this.app, { key: `engine:${id}`, studentId, severity: 'critical', kind: 'engine_error', title: 'Automation error', detail: `${kind}: ${err.message}. Retrying every 5 minutes.` });
      }
    }
    return due.length;
  }

  /** Only the mock needs this: a real provider calls /webhooks/messaging instead. */
  #collectReceipts() {
    return this.app.provider.deliverReceipts?.((receipt) => handleReceipt(this.app, receipt)) ?? 0;
  }

  nextDueAt() {
    const timer = this.app.db.get(`SELECT MIN(t.next_at) t FROM timers t JOIN students s ON s.id = t.student_id
      WHERE t.active = 1 AND s.paused_at IS NULL`).t;
    const times = [timer, ...nextMessageAt(this.app)].filter((t) => t != null);
    return times.length ? Math.min(...times) : null;
  }

  /** Fast-forward by stopping at every moment something is due, exactly as if the time had passed. */
  advanceTo(target) {
    return this.#exclusive(async () => {
      const { clock } = this.app;
      await this.#drain();
      for (;;) {
        const next = this.nextDueAt();
        if (next === null || next > target) break;
        if (next > clock.now()) clock.set(next);
        await this.#drain();
      }
      if (target > clock.now()) clock.set(target);
      await this.#drain();
    });
  }
}
