import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/engine.js';
import { MockProvider } from '../src/mockProvider.js';
import { openFormLink, requestNewLink, resendStep, setPaused, startOnboarding, submitForm } from '../src/pipeline.js';
import { answerQuestion, appState, DEFAULT_TREE, login, publishTree } from '../src/onboarding.js';
import { nextQuestion, validateTree } from '../src/decision.js';
import { handleRazorpay, signWebhook } from '../src/payments.js';
import { scheduleSession, submitStudyLog } from '../src/monitoring.js';
import { getSettings, saveSettings } from '../src/settings.js';
import { loadStudent } from '../src/messages.js';
import { formatLocal, nextAllowed, DAY, HOUR } from '../src/time.js';

const ist = (text) => Date.parse(`${text}:00+05:30`);
const CHILD = { name: 'Aarav Sharma', parentName: 'Neha Sharma', parentPhone: '98765 43210', parentEmail: 'neha@example.com', plan: 'paid', source: 'test' };

function make(at = '2026-01-05T10:00', opts = {}) {
  const app = createApp({ dbPath: ':memory:', baseUrl: 'http://x', realNow: () => 0, ...opts });
  if (at) app.clock.set(ist(at));
  app.webhookSecret = 's';
  return app;
}
const phone = (app, where = '1=1') => app.db.all(`SELECT * FROM mock_phone WHERE ${where} ORDER BY accepted_at`);
const at = (ts) => formatLocal(ts, 'Asia/Kolkata');
const linkOf = (app, id) => app.db.get('SELECT id FROM form_links WHERE student_id = ? ORDER BY created_at DESC', id).id;
const issues = (app) => app.db.all('SELECT * FROM issues WHERE resolved_at IS NULL').map((i) => i.kind);

async function onboard(app, { studentPhone = '9123456789', answers = {} } = {}) {
  const { student } = startOnboarding(app, CHILD);
  submitForm(app, linkOf(app, student.id), { parentName: 'Neha', grade: '10', studentPhone, consent: true });
  login(app, loadStudent(app.db, student.id).login_code);
  const asked = [];
  for (let state; (state = appState(app, loadStudent(app.db, student.id))).stage === 'questions';) {
    const q = state.question;
    asked.push(q.id);
    answerQuestion(app, student.id, { questionId: q.id, value: answers[q.id] ?? (q.type === 'multi' ? [q.options[0]] : q.options[0] ?? 'tiffin service') });
  }
  await app.engine.tick();
  return { id: student.id, asked };
}

test('quiet hours: 8 AM is open, 8 PM is closed, whatever the server timezone', () => {
  const s = { timezone: 'Asia/Kolkata', sendWindow: { start: '08:00', end: '20:00' } };
  for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
    process.env.TZ = tz;
    assert.equal(nextAllowed(ist('2026-01-05T08:00'), s), ist('2026-01-05T08:00'));
    assert.equal(nextAllowed(ist('2026-01-05T19:59'), s), ist('2026-01-05T19:59'));
    assert.equal(nextAllowed(ist('2026-01-05T20:00'), s), ist('2026-01-06T08:00'));
    assert.equal(nextAllowed(ist('2026-01-31T22:00'), s), ist('2026-02-01T08:00'));
    assert.equal(nextAllowed(ist('2026-01-05T02:00'), s), ist('2026-01-05T08:00'));
  }
  delete process.env.TZ;
});

test('duplicate webhooks, a second event type and a repeated trial start onboarding once', async () => {
  const app = make();
  const raw = (event, id = 'pay_1') => JSON.stringify({ event, payload: { payment: { entity: { id, contact: '+919876543210', email: 'neha@example.com', notes: { student_name: 'Aarav Sharma' } } } } });
  const post = (body) => handleRazorpay(app, body, signWebhook(body, 's')).outcome;
  assert.equal(post(raw('payment.captured')), 'started');
  assert.equal(post(raw('payment.captured')), 'duplicate');
  assert.equal(post(raw('order.paid')), 'duplicate');
  assert.equal(startOnboarding(app, { ...CHILD, name: ' aarav  SHARMA ', plan: 'trial' }).created, false);
  assert.equal(post(raw('payment.captured', 'pay_2')), 'already_onboarding');
  assert.throws(() => handleRazorpay(app, raw('order.paid', 'x'), 'bad'), /signature/);
  await app.engine.tick();
  assert.equal(phone(app).length, 3); // parent WhatsApp, parent email, CRO
});

test('a payment we cannot match is kept and flagged, not dropped', () => {
  const app = make();
  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_9' } } } });
  assert.equal(handleRazorpay(app, raw, signWebhook(raw, 's')).outcome, 'needs_review');
  assert.deepEqual(issues(app), ['payment_unmatched']);
});

test('a reminder due at 10 PM goes out once, at 8 AM', async () => {
  const app = make('2026-01-05T18:00');
  startOnboarding(app, CHILD);
  await app.engine.advanceTo(ist('2026-01-06T07:59'));
  assert.equal(phone(app).length, 3);
  await app.engine.advanceTo(ist('2026-01-06T12:00'));
  const times = phone(app, "address = '+919876543210'").map((m) => at(m.accepted_at));
  assert.deepEqual(times, ['2026-01-05T18:00', '2026-01-06T08:00', '2026-01-06T12:00'].map((t) => at(ist(t))));
  const held = app.db.get("SELECT * FROM messages WHERE template = 'form_reminder' ORDER BY id LIMIT 1");
  assert.equal(held.due_at, ist('2026-01-05T22:00'));
});

test('a held reminder is cancelled if the parent finishes first', async () => {
  const app = make('2026-01-05T18:00');
  const { student } = startOnboarding(app, CHILD);
  await app.engine.advanceTo(ist('2026-01-06T07:30'));
  submitForm(app, linkOf(app, student.id), { parentName: 'Neha', grade: '10', consent: true });
  await app.engine.advanceTo(ist('2026-01-06T09:00'));
  assert.equal(phone(app, "body LIKE '%can''t start until%'").length, 0);
  assert.equal(app.db.get("SELECT COUNT(*) n FROM messages WHERE template='form_reminder' AND status='cancelled'").n, 2);
});

test('six reminders, then the CRO, then the ops lead, then silence', async () => {
  const app = make('2026-01-05T08:00');
  startOnboarding(app, CHILD);
  await app.engine.advanceTo(ist('2026-01-15T12:00'));
  const count = (t) => app.db.get("SELECT COUNT(*) n FROM messages WHERE template = ? AND channel = 'whatsapp' AND role = 'parent'", t).n;
  assert.equal(count('form_reminder'), 6);
  assert.equal(phone(app, "body LIKE '%Automatic reminders have stopped%'").length, 1);
  assert.equal(phone(app, "address = 'ops-lead@alcovia.example'").length, 1);
  assert.ok(issues(app).includes('stuck'));
  assert.equal(app.engine.nextDueAt(), null);
});

test('crash after the provider accepted but before we recorded it: no loss, no duplicate', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'alcovia-')), 'a.db');
  class Crashing extends MockProvider {
    async send(m) { await super.send(m); return new Promise(() => {}); } // accepted, then the process "dies"
  }
  const before = make('2026-01-05T10:00', { dbPath });
  before.provider = new Crashing(before.db, before.clock);
  startOnboarding(before, CHILD);
  before.engine.tick();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(before.db.get("SELECT COUNT(*) n FROM messages WHERE status = 'sending'").n, 3);

  const after = make(null, { dbPath });
  await after.engine.advanceTo(ist('2026-01-05T10:05'));
  assert.equal(phone(after).length, 3);
  assert.equal(after.db.get("SELECT COUNT(*) n FROM messages WHERE status = 'delivered'").n, 3);
});

test('after 24 hours of downtime one reminder goes out, not a burst', async () => {
  const app = make('2026-01-05T10:00');
  startOnboarding(app, CHILD);
  await app.engine.tick();
  app.clock.set(ist('2026-01-06T10:00'));
  await app.engine.tick();
  assert.equal(phone(app, "address = '+919876543210'").length, 2);
});

test('transient errors retry on the same channel; permanent ones fall back', async () => {
  const flaky = make();
  startOnboarding(flaky, { ...CHILD, parentPhone: '9876542222' });
  await flaky.engine.advanceTo(ist('2026-01-05T10:30'));
  const wa = flaky.db.get("SELECT * FROM messages WHERE role='parent' AND channel='whatsapp'");
  assert.deepEqual([wa.status, wa.attempts], ['delivered', 3]);

  const noWhatsapp = make();
  startOnboarding(noWhatsapp, { ...CHILD, parentPhone: '9876541111' });
  await noWhatsapp.engine.advanceTo(ist('2026-01-05T10:30'));
  assert.equal(phone(noWhatsapp, "channel='sms'").length, 1);
  assert.ok(issues(noWhatsapp).includes('bad_contact'));
});

test('when every channel fails, the admin list and the CRO both hear about it', async () => {
  const app = make();
  startOnboarding(app, { ...CHILD, parentPhone: '9876540000', parentEmail: 'bounce@example.com' });
  await app.engine.advanceTo(ist('2026-01-05T15:00'));
  assert.ok(issues(app).includes('unreachable'));
  assert.equal(phone(app, "body LIKE 'Every channel to the parent%'").length, 1);
});

test('a missing receipt is surfaced but not resent', async () => {
  const app = make();
  startOnboarding(app, { ...CHILD, parentPhone: '9876543333' });
  await app.engine.advanceTo(ist('2026-01-05T11:00'));
  assert.ok(issues(app).includes('unconfirmed'));
  assert.equal(phone(app, "address='+919876543333'").length, 1);
});

test('links: expired ones are refused and replaced once; a double submit is harmless', async () => {
  const app = make();
  const { student } = startOnboarding(app, CHILD);
  const old = linkOf(app, student.id);
  app.clock.set(app.clock.now() + 8 * DAY);
  assert.equal(openFormLink(app, old).expired, true);
  const form = { parentName: 'Neha', grade: '10', studentPhone: '9123456789', consent: true };
  assert.throws(() => submitForm(app, old, form), /expired/);
  requestNewLink(app, old); requestNewLink(app, old);
  assert.equal(app.db.get("SELECT COUNT(*) n FROM messages WHERE template='form_link' AND channel='email'").n, 2);
  submitForm(app, linkOf(app, student.id), form);
  submitForm(app, linkOf(app, student.id), form);
  assert.equal(app.db.get("SELECT COUNT(*) n FROM messages WHERE template='app_link' AND channel='whatsapp'").n, 2);
  assert.throws(() => openFormLink(app, 'guess'), /not valid/);
});

test('pause stops everything, resume picks up, a double-clicked resend sends once', async () => {
  const app = make('2026-01-05T08:00');
  const { student } = startOnboarding(app, CHILD);
  await app.engine.tick();
  setPaused(app, student.id, true);
  await app.engine.advanceTo(ist('2026-01-06T09:00'));
  assert.equal(phone(app).length, 3);
  resendStep(app, student.id);
  assert.throws(() => resendStep(app, student.id), /already on its way/);
  await app.engine.tick();
  assert.equal(phone(app).length, 5);
  setPaused(app, student.id, false);
  await app.engine.advanceTo(ist('2026-01-06T13:00'));
  assert.equal(phone(app, "body LIKE '%can''t start until%' AND channel='whatsapp'").length, 1);
});

test('changing the interval applies to students already waiting', async () => {
  const app = make('2026-01-05T10:00');
  startOnboarding(app, CHILD);
  const s = getSettings(app.db);
  saveSettings(app, { ...s, followup: { ...s.followup, intervalHours: 1 } });
  await app.engine.advanceTo(ist('2026-01-05T11:00'));
  assert.equal(phone(app, "address = '+919876543210'").length, 2);
});

test('no path through the questions ever shows something that contradicts an answer', () => {
  assert.deepEqual(validateTree(DEFAULT_TREE).errors, []);
  const topicOf = Object.fromEntries(DEFAULT_TREE.questions.map((q) => [q.id, q.topic]));
  let paths = 0;
  const walk = (answers) => {
    const q = nextQuestion(DEFAULT_TREE, answers);
    if (answers.exam === 'No') assert.ok(!Object.keys(answers).some((id) => topicOf[id] === 'exam_prep') && q?.topic !== 'exam_prep');
    if (answers.sport?.startsWith('I can')) assert.notEqual(q?.topic, 'fitness');
    if (!q) { paths++; return; }
    for (const v of q.type === 'text' ? ['x'] : q.type === 'multi' ? [[q.options[0]]] : q.options) walk({ ...answers, [q.id]: v });
  };
  walk({});
  assert.ok(paths > 500);
});

test('a new exam question with no rule of its own is still blocked by its topic', () => {
  const tree = structuredClone(DEFAULT_TREE);
  tree.questions.push({ id: 'mock_tests', text: 'How many mock tests?', type: 'single', options: ['1', '2'], topic: 'exam_prep', priority: 999 });
  assert.equal(nextQuestion(tree, {}).id, 'goal'); // even top priority waits until we know
  assert.notEqual(nextQuestion(tree, { goal: 'Better marks', exam: 'No' }).id, 'mock_tests');
  assert.equal(nextQuestion(tree, { goal: 'Better marks', exam: 'Yes' }).id, 'mock_tests');
});

test('changing an earlier answer drops the ones that no longer apply; forged answers are refused', () => {
  const app = make();
  const { student } = startOnboarding(app, CHILD);
  submitForm(app, linkOf(app, student.id), { parentName: 'N', grade: '10', consent: true });
  login(app, loadStudent(app.db, student.id).login_code);
  const say = (questionId, value) => answerQuestion(app, student.id, { questionId, value });
  assert.throws(() => say('exam_which', 'JEE'), /does not apply/);
  say('goal', 'Better marks'); say('exam', 'Yes'); say('exam_which', 'JEE');
  say('exam', 'No');
  assert.equal(app.db.get("SELECT COUNT(*) n FROM answers WHERE question_id='exam_which'").n, 0);
});

test('a published change does not disturb a student who is half way', () => {
  const app = make();
  const { student } = startOnboarding(app, CHILD);
  submitForm(app, linkOf(app, student.id), { parentName: 'N', grade: '10', consent: true });
  login(app, loadStudent(app.db, student.id).login_code);
  const only = { questions: [{ id: 'new_one', text: 'Hi?', type: 'single', options: ['a', 'b'], priority: 1 }], blocks: [], cards: [] };
  publishTree(app, only);
  assert.equal(appState(app, loadStudent(app.db, student.id)).question.id, 'goal');
  assert.throws(() => publishTree(app, { ...only, questions: [{ ...only.questions[0], showIf: [{ q: 'gone', op: 'is', value: 'a' }] }] }), /does not exist/);
});

test('monitoring: student, then parent, then one escalation with nudges paused', async () => {
  const app = make('2026-01-05T10:00');
  const { id } = await onboard(app, { answers: { exam: 'No' } });
  assert.equal(loadStudent(app.db, id).stage, 'active');
  await app.engine.advanceTo(ist('2026-01-06T23:00'));
  const nudges = (t) => app.db.all('SELECT sent_at FROM messages WHERE template = ? ORDER BY id', t).map((m) => at(m.sent_at));
  assert.deepEqual(nudges('log_student'), [at(ist('2026-01-06T18:00'))]);
  assert.equal(new Set(nudges('log_parent')).size, 1);
  submitStudyLog(app, id, 'Did algebra');
  await app.engine.advanceTo(ist('2026-01-12T23:00'));
  assert.equal(phone(app, "body LIKE '%has been inactive for%'").length, 1);
  assert.equal(nudges('log_student').length, 4); // 6th, 7th, 8th, 9th; escalated on the 10th
  assert.ok(issues(app).includes('inactive'));
});

test('a missed session tells student, parent and CRO; an 8 AM class is announced the evening before', async () => {
  const app = make('2026-01-05T10:00');
  const { id } = await onboard(app);
  scheduleSession(app, id, { title: 'Mentor 1:1', startsAt: ist('2026-01-06T08:00') });
  await app.engine.advanceTo(ist('2026-01-06T09:00'));
  const sent = (t) => app.db.all("SELECT role, sent_at FROM messages WHERE template = ? AND channel = 'whatsapp' AND status = 'delivered' ORDER BY role", t);
  assert.deepEqual(sent('session_missed').map((m) => m.role), ['cro', 'parent', 'student']);
  assert.equal(sent('session_pending')[0].sent_at, ist('2026-01-05T19:00'));
});

test('no message of any kind leaves outside the window in two simulated weeks', async () => {
  const app = make('2026-01-05T21:30');
  startOnboarding(app, { ...CHILD, parentPhone: '9876542222' });
  startOnboarding(app, { ...CHILD, name: 'B', parentPhone: '9876541111' });
  await onboard(app);
  await app.engine.advanceTo(app.clock.now() + 14 * DAY);
  const hours = phone(app).map((m) => new Date(m.accepted_at + 5.5 * HOUR).getUTCHours());
  assert.ok(hours.length > 20 && hours.every((h) => h >= 8 && h < 20));
});
