import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createApp, seed } from './engine.js';
import { HttpError } from './errors.js';
import { DEFAULT_SETTINGS, getSettings, saveSettings, saveTemplate } from './settings.js';
import { handleReceipt, logEvent } from './messages.js';
import { handleRazorpay, signWebhook } from './payments.js';
import { openFormLink, requestNewLink, requireStudent, resendStep, setPaused, startOnboarding, submitForm, updateContacts } from './pipeline.js';
import { answerQuestion, appState, authenticate, latestTree, login, publishTree } from './onboarding.js';
import { explain, nextQuestion, prune, validateTree, visibleCards } from './decision.js';
import { attendSession, scheduleSession, submitStudyLog } from './monitoring.js';
import { openIssues, outbox, overview, studentDetail } from './adminViews.js';
import { atLocalTime, nextLocalTime, HOUR } from './time.js';

const env = process.env;
const PORT = Number(env.PORT ?? 3000);
const DEMO = env.DEMO_MODE !== 'false';
const fromEnv = (name, demoValue) => {
  if (env[name]) return env[name];
  if (DEMO) return demoValue;
  throw new Error(`${name} must be set when DEMO_MODE=false`);
};
const ADMIN_PASSWORD = fromEnv('ADMIN_PASSWORD', 'alcovia');
const PROVIDER_TOKEN = fromEnv('PROVIDER_WEBHOOK_TOKEN', 'demo-provider-token');

const app = createApp({
  dbPath: env.DB_PATH ?? 'alcovia.db',
  baseUrl: (env.PUBLIC_URL ?? env.RENDER_EXTERNAL_URL ?? `http://localhost:${PORT}`).replace(/\/$/, ''),
  secret: env.APP_SECRET, demo: DEMO,
});
app.webhookSecret = fromEnv('RAZORPAY_WEBHOOK_SECRET', 'demo-webhook-secret');
const { db, clock, engine } = app;

const http = express();
http.disable('x-powered-by');
http.use((req, res, next) => {
  res.set({
    'Referrer-Policy': 'no-referrer', // form links are secrets; do not leak them to other sites
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
  });
  if (!req.path.startsWith('/assets/')) res.set('Cache-Control', 'no-store');
  next();
});

const sameSecret = (a, b) => {
  const hash = (v) => createHash('sha256').update(String(v ?? '')).digest();
  return timingSafeEqual(hash(a), hash(b));
};
const page = (name) => (req, res) => res.sendFile(fileURLToPath(new URL(`../public/${name}`, import.meta.url)));

// ---------- Webhooks ----------

// The signature covers the exact bytes, so this route reads the raw body.
http.post('/webhooks/razorpay', express.raw({ type: '*/*' }), (req, res) => {
  const result = handleRazorpay(app, Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '', req.get('x-razorpay-signature'));
  res.json(result); // everything is committed by now; sending happens afterwards
  engine.kick();
});

http.use(express.json());

http.post('/webhooks/messaging', (req, res) => {
  if (!sameSecret(req.get('x-provider-token'), PROVIDER_TOKEN)) throw new HttpError(401, 'Bad token');
  if (!handleReceipt(app, { providerId: String(req.body?.providerId), status: req.body?.status, error: req.body?.error })) throw new HttpError(404, 'Unknown message');
  res.json({ ok: true });
  engine.kick();
});

// ---------- Parent form ----------

http.get('/f/:token', page('form.html'));
http.get('/api/form/:token', (req, res) => {
  const { student, expired } = openFormLink(app, req.params.token);
  if (student.stage !== 'form') return res.json({ state: 'done' });
  if (expired) return res.json({ state: 'expired' });
  res.json({ state: 'open', studentName: student.name, parentName: student.parent_name }); // only what the form needs
});
http.post('/api/form/:token', (req, res) => {
  const firstTime = openFormLink(app, req.params.token).student.stage === 'form';
  const student = submitForm(app, req.params.token, req.body);
  // The parent is here now, so show the link at once even if quiet hours hold the message.
  res.json({ ok: true, download: firstTime ? `/d/${student.login_code}` : null });
  engine.kick();
});
http.post('/api/form/:token/new-link', (req, res) => {
  requestNewLink(app, req.params.token);
  res.json({ ok: true });
  engine.kick();
});

// ---------- App download and student app ----------

http.get('/d/:code', (req, res, next) => {
  const student = db.get('SELECT id FROM students WHERE login_code = ?', req.params.code);
  if (student) logEvent(app, student.id, 'Download page opened'); // a hint for the CRO, never proof of an install
  next();
}, page('download.html'));
http.get('/api/download', (req, res) => res.json({ apkUrl: getSettings(db).apkUrl, demo: DEMO }));
http.get('/app', page('app.html'));

const failures = new Map(); // ip -> { count, until }
http.post('/api/app/login', (req, res) => {
  const entry = failures.get(req.ip);
  if (entry && entry.until > Date.now() && entry.count >= 10) throw new HttpError(429, 'Too many tries. Please wait 10 minutes.');
  try {
    res.json(login(app, req.body?.code));
  } catch (err) {
    if (failures.size > 10_000) failures.clear();
    const live = entry && entry.until > Date.now();
    failures.set(req.ip, { count: live ? entry.count + 1 : 1, until: live ? entry.until : Date.now() + 600_000 });
    throw err;
  }
  engine.kick();
});

const student = (req) => authenticate(app, req.get('authorization')?.replace('Bearer ', ''));
http.get('/api/app/state', (req, res) => res.json(appState(app, student(req))));
http.post('/api/app/answer', (req, res) => {
  const { id } = student(req);
  answerQuestion(app, id, req.body);
  res.json(appState(app, student(req)));
});
const requireActive = (s) => { if (s.stage !== 'active') throw new HttpError(409, 'Finish onboarding first'); return s; };
http.post('/api/app/log', (req, res) => {
  submitStudyLog(app, requireActive(student(req)).id, req.body?.note);
  res.json(appState(app, student(req)));
});
http.post('/api/app/sessions/:id/attend', (req, res) => {
  attendSession(app, requireActive(student(req)).id, req.params.id);
  res.json(appState(app, student(req)));
});

// ---------- Admin ----------

http.use(['/admin', '/api/admin'], (req, res, next) => {
  const [, password] = Buffer.from((req.get('authorization') ?? '').replace('Basic ', ''), 'base64').toString().split(/:(.*)/s);
  if (password !== undefined && sameSecret(password, ADMIN_PASSWORD)) {
    // The browser attaches Basic auth by itself, so insist on JSON: other sites cannot send that without CORS.
    if (req.method !== 'GET' && !req.is('application/json')) throw new HttpError(415, 'Send JSON');
    return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Alcovia admin", charset="UTF-8"').status(401).send('Login required');
});
http.get('/', (req, res) => res.redirect('/admin'));
http.get('/admin', page('admin.html'));

const admin = express.Router();
http.use('/api/admin', admin);
/** Admin writes wait for the engine, so the panel shows the result straight away. */
const act = (fn) => async (req, res) => {
  const result = await fn(req);
  await engine.tick();
  res.json(result ?? { ok: true });
};

admin.get('/overview', (req, res) => res.json(overview(app)));
admin.get('/students/:id', (req, res) => res.json(studentDetail(app, req.params.id)));
admin.get('/outbox', (req, res) => res.json(outbox(app, { status: req.query.status || null })));
admin.get('/issues', (req, res) => res.json(openIssues(app)));
admin.get('/config', (req, res) => res.json({
  settings: getSettings(db), defaults: DEFAULT_SETTINGS, templates: db.all('SELECT * FROM templates ORDER BY rowid'), ...latestTree(db),
}));

admin.post('/students', act((req) => {
  const { student: s, created } = startOnboarding(app, { ...req.body, source: req.body?.plan === 'paid' ? 'Added by an admin as paid' : 'Trial granted by an admin' });
  return { id: s.id, created };
}));
admin.post('/students/:id/pause', act((req) => setPaused(app, req.params.id, true)));
admin.post('/students/:id/resume', act((req) => setPaused(app, req.params.id, false)));
admin.post('/students/:id/resend', act((req) => resendStep(app, req.params.id)));
admin.post('/students/:id/contacts', act((req) => updateContacts(app, req.params.id, req.body)));
admin.post('/students/:id/sessions', act((req) => {
  // Date and time arrive as IST wall-clock values, whatever timezone the admin's laptop is in.
  const { title, date, time } = req.body ?? {};
  if (!/^\d{4}-\d\d-\d\d$/.test(date ?? '') || !/^\d\d:\d\d$/.test(time ?? '')) throw new HttpError(400, 'Pick a date and a time');
  return { id: scheduleSession(app, requireStudent(db, req.params.id).id, { title, startsAt: atLocalTime(Date.parse(`${date}T12:00:00Z`), time, getSettings(db).timezone) }) };
}));
admin.post('/students/:id/sessions/:sid/attend', act((req) => attendSession(app, requireStudent(db, req.params.id).id, req.params.sid)));
admin.post('/issues/:id/resolve', act((req) => {
  db.run("UPDATE issues SET resolved_at = ?, resolution = 'Closed by an admin' WHERE id = ? AND resolved_at IS NULL", clock.now(), Number(req.params.id));
}));
admin.put('/settings', act((req) => saveSettings(app, req.body)));
admin.put('/templates/:key', act((req) => saveTemplate(db, req.params.key, req.body)));
admin.post('/tree/preview', (req, res) => {
  const { tree, answers = {} } = req.body ?? {};
  const check = validateTree(tree);
  if (check.errors.length) return res.json(check);
  const kept = prune(tree, answers);
  res.json({ ...check, answers: kept, question: nextQuestion(tree, kept), trace: explain(tree, kept), cards: visibleCards(tree, kept) });
});
admin.put('/tree', act((req) => publishTree(app, req.body)));

// ---------- Demo controls: simulated payments, time travel, outages ----------

const demo = express.Router();
if (DEMO) admin.use('/demo', demo);

demo.post('/payment', act((req) => {
  const b = req.body ?? {};
  const id = `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
  const send = (event) => {
    const raw = JSON.stringify({ event, payload: { payment: { entity: {
      id, contact: b.parentPhone, email: b.parentEmail, notes: { student_name: b.name, parent_name: b.parentName, student_phone: b.studentPhone },
    } } } });
    return handleRazorpay(app, raw, signWebhook(raw, app.webhookSecret)).outcome; // same code path as the real webhook
  };
  return { paymentId: id, outcomes: ['payment.captured', 'payment.captured', 'order.paid'].map(send) };
}));
demo.post('/advance', async (req, res) => {
  const { hours, to } = req.body ?? {};
  const now = clock.now();
  let target;
  if (to === 'next') target = engine.nextDueAt() ?? now;
  else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(to ?? '')) target = nextLocalTime(now, to, getSettings(db).timezone);
  else if (hours > 0 && hours <= 24 * 14) target = now + hours * HOUR;
  else throw new HttpError(400, 'Fast-forward by up to 14 days');
  await engine.advanceTo(target);
  res.json({ now: clock.now() });
});
demo.post('/outage', act((req) => db.setKv('mock_outages', (req.body?.channels ?? []).filter((c) => ['whatsapp', 'sms', 'email'].includes(c)))));
demo.post('/reset', act(() => {
  db.tx(() => {
    for (const t of ['students', 'inbound_events', 'events', 'form_links', 'messages', 'attempts', 'bad_addresses', 'timers', 'issues',
      'templates', 'trees', 'answers', 'study_logs', 'sessions', 'mock_phone']) db.run(`DELETE FROM ${t}`);
    db.run("DELETE FROM kv WHERE key <> 'secret'");
  });
  clock.set(Date.now());
  seed(app);
}));

http.use('/assets', express.static(fileURLToPath(new URL('../public/assets', import.meta.url))));
http.use((req, res) => res.status(404).json({ error: 'Not found' }));
http.use((err, req, res, next) => {
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  if (res.headersSent) return next(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on our side' : err.message });
});

http.listen(PORT, () => console.log(`Alcovia engine on ${app.baseUrl} (admin: /admin${DEMO ? ', password "alcovia"' : ''})`));
// Only a heartbeat. What is due, and when, lives in the database.
setInterval(() => engine.kick(), 1000);
