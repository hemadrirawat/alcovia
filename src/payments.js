import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';
import { openIssue } from './issues.js';
import { startOnboarding } from './pipeline.js';

const PAID_EVENTS = new Set(['payment.captured', 'order.paid']);

export const signWebhook = (rawBody, secret) => createHmac('sha256', secret).update(rawBody).digest('hex');

/**
 * Razorpay webhook. Duplicates are keyed on the payment ID rather than the event ID, because one
 * payment can arrive as both payment.captured and order.paid, each with retries of its own.
 */
export function handleRazorpay(app, rawBody, signature) {
  const { db, clock } = app;
  const expected = Buffer.from(signWebhook(rawBody, app.webhookSecret));
  const given = Buffer.from(String(signature ?? ''));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(401, 'Bad signature');

  let event;
  try { event = JSON.parse(rawBody); } catch { throw new HttpError(400, 'Invalid JSON'); }
  if (!PAID_EVENTS.has(event?.event)) return { outcome: 'ignored' };

  const payment = event.payload?.payment?.entity ?? {};
  const key = payment.id ?? createHash('sha256').update(rawBody).digest('hex');
  return db.tx(() => {
    const seen = db.get('SELECT student_id FROM inbound_events WHERE id = ?', key);
    if (seen) return { outcome: 'duplicate', studentId: seen.student_id };

    const notes = payment.notes ?? {};
    let outcome;
    let studentId = null;
    try {
      const { student, created } = startOnboarding(app, {
        name: notes.student_name, studentPhone: notes.student_phone, parentName: notes.parent_name,
        parentPhone: payment.contact, parentEmail: payment.email, plan: 'paid', source: `Payment ${key}`,
      });
      studentId = student.id;
      outcome = created ? 'started' : 'already_onboarding';
    } catch (err) {
      if (!(err instanceof HttpError)) throw err; // a real fault: roll back, answer 500, let Razorpay retry
      // Someone paid but we cannot tell for whom. Keep it and shout; never drop it.
      outcome = 'needs_review';
      openIssue(app, { key: `payment:${key}`, severity: 'critical', kind: 'payment_unmatched', title: 'Paid, but not enough details to start',
        detail: `Payment ${key} (${payment.contact ?? 'no phone'}, ${payment.email ?? 'no email'}): ${err.message}. Add the student by hand.` });
    }
    db.run('INSERT INTO inbound_events VALUES (?,?,?,?,?,?)', key, event.event, rawBody, outcome, studentId, clock.now());
    return { outcome, studentId };
  });
}
