import { getSettings, render, retryDelay } from './settings.js';
import { openIssue } from './issues.js';
import { formatLocal, nextAllowed, MINUTE } from './time.js';
import { STAGE_LABELS, humanDuration } from './labels.js';

const LEASE = MINUTE;           // longer than SEND_TIMEOUT, so a live send never loses its lease
const SEND_TIMEOUT = 20_000;
const CHANNEL_NAMES = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email' };

export const loadStudent = (db, id) => db.get('SELECT * FROM pipeline WHERE id = ?', id);

export function logEvent({ db, clock }, studentId, type, detail = '') {
  db.run('INSERT INTO events (student_id, type, detail, at) VALUES (?,?,?,?)', studentId, type, detail, clock.now());
}

function contact({ db }, student, role, settings) {
  if (role === 'parent') return { phone: student.parent_phone, email: student.parent_email };
  if (role === 'student') return { phone: student.phone };
  if (role === 'cro') return db.get('SELECT phone, email FROM cros WHERE id = ?', student.cro_id);
  return settings.lead;
}

function baseVars({ db, clock }, student, settings) {
  return {
    student_name: student.name, parent_name: student.parent_name || 'there', parent_phone: student.parent_phone || 'no phone on file',
    plan: student.plan, cro_name: db.get('SELECT name FROM cros WHERE id = ?', student.cro_id).name,
    stage: STAGE_LABELS[student.stage], stuck_for: humanDuration(clock.now() - student.stage_since), max: settings.followup.maxReminders,
  };
}

/**
 * Queue one logical notification to one person. Call it inside the transaction that caused it.
 * `group` names the notification; (group, role, channel) is unique, so queueing it twice is a no-op.
 * `step` ties it to a pipeline stage: if the student has moved on by send time it is cancelled.
 */
export function notify(app, { student, role, template, group, step = null, manual = false, expiresAt = null, vars = {} }) {
  const { db, clock } = app;
  const settings = getSettings(db);
  const who = contact(app, student, role, settings);
  const tpl = db.get('SELECT * FROM templates WHERE key = ?', template);
  const allVars = { ...baseVars(app, student, settings), ...vars };
  const message = {
    group: `${group}:${role}`, studentId: student.id, role, step, template, manual, expiresAt,
    subject: render(tpl.subject, allVars), body: render(tpl.body, allVars),
  };

  let queued = 0;
  for (const chain of settings.routes[role]) {
    const usable = chain
      .map((channel) => ({ channel, address: channel === 'email' ? who.email : who.phone }))
      .filter((t) => t.address && !db.get('SELECT 1 FROM bad_addresses WHERE channel = ? AND address = ?', t.channel, t.address));
    if (usable.length) queued += enqueue(app, message, usable, settings);
  }
  const exists = db.get('SELECT 1 FROM messages WHERE group_key = ?', message.group);
  if (!queued && !exists) {
    openIssue(app, {
      key: `unreachable:${student.id}:${role}`, studentId: student.id, severity: 'critical', kind: 'unreachable',
      title: `No working contact for the ${role}`, detail: `"${message.subject}" could not be sent. Fix the contact details, then resend the step.`,
    });
  }
  return queued;
}

function enqueue({ db, clock }, m, [first, ...rest], settings) {
  const now = clock.now();
  return db.run(`INSERT INTO messages
      (dedupe_key, group_key, student_id, role, step, template, channel, address, fallback, subject, body, manual, due_at, send_at, expires_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
  `${m.group}:${first.channel}`, m.group, m.studentId, m.role, m.step, m.template, first.channel, first.address, JSON.stringify(rest),
  m.subject, m.body, m.manual ? 1 : 0, now, nextAllowed(now, settings), m.expiresAt, now);
}

/** Sends everything that is due. Returns how many messages it handled. */
export async function dispatchDue(app, { concurrency = 10 } = {}) {
  const { db, clock } = app;
  // A row still 'sending' after its lease belongs to a process that died. Retry it with the same idempotency key.
  let handled = db.run("UPDATE messages SET status = 'queued', send_at = ? WHERE status = 'sending' AND lease_until <= ?", clock.now(), clock.now());
  const due = db.all(`SELECT m.id FROM messages m LEFT JOIN students s ON s.id = m.student_id
    WHERE m.status = 'queued' AND m.send_at <= ? AND (m.manual = 1 OR s.paused_at IS NULL) ORDER BY m.send_at, m.id LIMIT 200`, clock.now());
  for (let i = 0; i < due.length; i += concurrency) {
    await Promise.all(due.slice(i, i + concurrency).map((m) => sendOne(app, m.id)));
  }
  return handled + due.length;
}

async function sendOne(app, id) {
  const m = claim(app, id);
  if (!m) return;
  let result;
  try {
    result = await withTimeout(app.provider.send({
      channel: m.channel, address: m.address, subject: m.subject, body: m.body, idempotencyKey: m.dedupe_key,
    }));
  } catch (err) {
    recordFailure(app, m, err.message, err.kind === 'permanent');
    return;
  }
  const now = app.clock.now();
  app.db.tx(() => {
    // "attempts" is a fencing token: if our lease expired and someone else took over, we change nothing.
    const mine = app.db.run("UPDATE messages SET status = 'sent', provider_id = ?, sent_at = ?, error = NULL WHERE id = ? AND status = 'sending' AND attempts = ?",
      result.providerId, now, id, m.attempts);
    if (mine) logAttempt(app, id, 'accepted');
  });
}

/** Last checks, made in the same transaction that marks the row as ours. */
function claim(app, id) {
  const { db, clock } = app;
  return db.tx(() => {
    const m = db.get("SELECT * FROM messages WHERE id = ? AND status = 'queued'", id);
    if (!m) return null;
    const now = clock.now();
    const cancel = (reason) => { db.run("UPDATE messages SET status = 'cancelled', error = ? WHERE id = ?", reason, id); return null; };
    if (m.step && loadStudent(db, m.student_id).stage !== m.step) return cancel('Not needed any more: the student moved on first');
    if (m.expires_at && now >= m.expires_at) return cancel('Out of date before it could be sent');
    // Quiet hours are enforced here, at the only door out, so no caller can bypass them.
    const allowed = nextAllowed(now, getSettings(db));
    if (allowed > now) { db.run('UPDATE messages SET send_at = ? WHERE id = ?', allowed, id); return null; }
    db.run("UPDATE messages SET status = 'sending', attempts = attempts + 1, lease_until = ? WHERE id = ?", now + LEASE, id);
    return { ...m, attempts: m.attempts + 1 };
  });
}

function recordFailure(app, m, reason, permanent) {
  const { db, clock } = app;
  db.tx(() => {
    const current = db.get('SELECT status, attempts FROM messages WHERE id = ?', m.id);
    if (current.attempts !== m.attempts || !['sending', 'sent'].includes(current.status)) return;
    const settings = getSettings(db);
    logAttempt(app, m.id, permanent ? 'rejected' : 'error', reason);

    if (!permanent && m.attempts < settings.retry.maxAttempts) {
      db.run("UPDATE messages SET status = 'queued', error = ?, send_at = ? WHERE id = ?",
        reason, nextAllowed(clock.now() + retryDelay(settings, m.attempts), settings), m.id);
      return;
    }
    db.run("UPDATE messages SET status = 'failed', error = ? WHERE id = ?", reason, m.id);
    if (permanent) db.run('INSERT OR REPLACE INTO bad_addresses VALUES (?,?,?,?)', m.channel, m.address, reason, clock.now());
    fallBack(app, m, reason, permanent, settings);
  });
}

function fallBack(app, m, reason, permanent, settings) {
  const { db } = app;
  const student = loadStudent(db, m.student_id);
  const remaining = JSON.parse(m.fallback);
  if (remaining.length) {
    enqueue(app, { group: m.group_key, studentId: m.student_id, role: m.role, step: m.step, template: m.template,
      manual: m.manual, expiresAt: m.expires_at, subject: m.subject, body: m.body }, remaining, settings);
  }
  const alive = db.get("SELECT COUNT(*) n FROM messages WHERE group_key = ? AND status IN ('queued','sending','sent','delivered')", m.group_key).n;
  const name = CHANNEL_NAMES[m.channel];
  if (alive) {
    openIssue(app, {
      key: permanent ? `contact:${m.student_id}:${m.channel}:${m.address}` : `send:${m.student_id}:${m.channel}`,
      studentId: m.student_id, kind: permanent ? 'bad_contact' : 'send_failed',
      title: `${name} to the ${m.role} failed`, detail: `${m.address}: ${reason}. Moved on to the next channel.`,
    });
    return;
  }
  openIssue(app, {
    key: `unreachable:${m.student_id}:${m.role}`, studentId: m.student_id, severity: 'critical', kind: 'unreachable',
    title: `Cannot reach the ${m.role}`, detail: `Every channel failed for "${m.subject}". Last error: ${reason}.`,
  });
  if (m.role === 'parent' || m.role === 'student') {
    notify(app, { student, role: 'cro', template: 'unreachable_cro', group: `s${student.id}:unreachable:${m.role}:${m.address}`, vars: { who: m.role, reason } });
  }
}

/** Called by the provider's status webhook. Safe to call twice or out of order. */
export function handleReceipt(app, { providerId, status, error }) {
  const { db, clock } = app;
  const m = db.get('SELECT * FROM messages WHERE provider_id = ?', providerId);
  if (!m) return false; // the caller answers 404, so the provider retries
  if (m.status !== 'sent') return true;
  if (status === 'delivered') {
    db.tx(() => {
      db.run("UPDATE messages SET status = 'delivered', delivered_at = ? WHERE id = ?", clock.now(), m.id);
      db.run("UPDATE issues SET resolved_at = ?, resolution = 'Receipt arrived late' WHERE key = ? AND resolved_at IS NULL", clock.now(), `unconfirmed:${m.id}`);
      logAttempt(app, m.id, 'delivered');
    });
  } else if (status === 'failed' || status === 'bounced') {
    recordFailure(app, m, error || `Provider reported ${status}`, true);
  }
  return true;
}

/** "Accepted" is not "delivered": surface anything that never got a receipt. */
export function flagUnconfirmed(app) {
  const { db, clock } = app;
  const timeout = getSettings(db).retry.receiptTimeoutMinutes * MINUTE;
  const late = db.all("SELECT * FROM messages WHERE status = 'sent' AND unconfirmed = 0 AND sent_at <= ?", clock.now() - timeout);
  for (const m of late) {
    db.tx(() => {
      db.run('UPDATE messages SET unconfirmed = 1 WHERE id = ?', m.id);
      openIssue(app, {
        key: `unconfirmed:${m.id}`, studentId: m.student_id, kind: 'unconfirmed',
        title: `No delivery receipt: ${CHANNEL_NAMES[m.channel]} to the ${m.role}`,
        detail: `${m.address} accepted "${m.subject}" but never confirmed it. Not resent automatically, because it may have arrived.`,
      });
    });
  }
  return late.length;
}

/** Virtual time at which messaging next has something to do (used by fast-forward). */
export function nextMessageAt({ db, provider }) {
  const queued = db.get(`SELECT MIN(m.send_at) t FROM messages m LEFT JOIN students s ON s.id = m.student_id
    WHERE m.status = 'queued' AND (m.manual = 1 OR s.paused_at IS NULL)`).t;
  const lease = db.get("SELECT MIN(lease_until) t FROM messages WHERE status = 'sending'").t;
  const sent = db.get("SELECT MIN(sent_at) t FROM messages WHERE status = 'sent' AND unconfirmed = 0").t;
  return [queued, lease, sent && sent + getSettings(db).retry.receiptTimeoutMinutes * MINUTE, provider.nextReceiptAt?.()];
}

const logAttempt = ({ db, clock }, id, outcome, detail = null) =>
  db.run('INSERT INTO attempts (message_id, at, outcome, detail) VALUES (?,?,?,?)', id, clock.now(), outcome, detail);

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Provider did not answer in time')), SEND_TIMEOUT);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export const when = (db, ts) => formatLocal(ts, getSettings(db).timezone);
