import { HttpError } from './errors.js';
import { MINUTE, HOUR, nextAllowed, nextLocalTime } from './time.js';

export const DEFAULT_SETTINGS = {
  timezone: 'Asia/Kolkata',
  sendWindow: { start: '08:00', end: '20:00' },
  followup: {
    intervalHours: 4,
    maxReminders: 6,          // two full days inside an 8-8 window, then a human takes over
    leadEscalationHours: 24,  // CRO has not unblocked it either: tell the ops lead
  },
  linkExpiryDays: 7,
  retry: { maxAttempts: 3, backoffMinutes: 2, receiptTimeoutMinutes: 30 },
  // Per person: a list of chains. Chains go out in parallel; inside a chain the next
  // channel is used only if the previous one fails.
  routes: {
    parent: [['whatsapp', 'sms'], ['email']],
    student: [['whatsapp', 'sms']],
    cro: [['whatsapp', 'email']],
    lead: [['email', 'whatsapp']],
  },
  monitoring: {
    studentNudgeAt: '18:00', parentNudgeAt: '19:30', inactivityDays: 3,
    sessionReminderHours: 2, sessionGraceMinutes: 15,
  },
  apkUrl: 'https://downloads.example.com/alcovia-latest.apk',
  lead: { name: 'Ops Lead', phone: '+919800000009', email: 'ops-lead@alcovia.example' },
};

export const DEFAULT_TEMPLATES = {
  form_link: ['Set up {{student_name}} on Alcovia', 'Hi {{parent_name}}, welcome to Alcovia! Please complete {{student_name}}\'s 2-minute onboarding form: {{link}} (valid until {{expires}})'],
  form_reminder: ['Reminder: {{student_name}}\'s onboarding form', 'Hi {{parent_name}}, {{student_name}} can\'t start until the onboarding form is done. It takes 2 minutes: {{link}}'],
  cro_new: ['New student: {{student_name}}', '{{student_name}} ({{plan}}) has entered onboarding and is assigned to you. Parent: {{parent_name}}, {{parent_phone}}.'],
  cro_reminder: ['Waiting: {{student_name}}', '{{student_name}} is still at "{{stage}}" after {{stuck_for}}. Reminder {{n}} of {{max}} has gone to the family.'],
  app_link: ['Install the Alcovia app', 'Form received, thank you! Install the Alcovia app for {{student_name}}: {{link}} Login code: {{code}}'],
  app_reminder: ['{{student_name}} hasn\'t logged in yet', '{{student_name}} hasn\'t logged in to Alcovia yet. Install: {{link}} Login code: {{code}}'],
  questions_reminder: ['Finish setting up Alcovia', 'Hi {{student_name}}, you\'re a few questions away from your personal plan. Open the app to finish: {{link}}'],
  escalate_cro: ['ACTION: call {{parent_name}} about {{student_name}}', '{{student_name}} is stuck at "{{stage}}" for {{stuck_for}} after {{max}} reminders. Automatic reminders have stopped. Please call {{parent_name}} on {{parent_phone}}.'],
  escalate_lead: ['{{student_name}} still stuck', '{{student_name}} is still at "{{stage}}" after {{stuck_for}}. {{cro_name}} was asked to call and it has not moved.'],
  unreachable_cro: ['ACTION: cannot reach {{student_name}}\'s {{who}}', 'Every channel to the {{who}} of {{student_name}} failed ({{reason}}). Please get a working contact and update it in the admin panel.'],
  log_student: ['Today\'s study log', 'Hi {{student_name}}, you haven\'t logged today\'s work yet. It takes a minute: {{link}}'],
  log_parent: ['{{student_name}} hasn\'t logged today', 'Hi {{parent_name}}, {{student_name}} hasn\'t submitted today\'s study log. A quick word from you helps.'],
  session_pending: ['Upcoming: {{session}}', '{{student_name}} has "{{session}}" on {{when}}.'],
  session_missed: ['Missed: {{session}}', '{{student_name}} missed "{{session}}" ({{when}}). The CRO will help to rebook.'],
  inactive_cro: ['Inactive: {{student_name}}', '{{student_name}} has been inactive for {{days}} days. Last activity: {{last_activity}}. Study logs in total: {{logs}}. Missed sessions: {{missed}}. Goal: {{goal}}. Daily nudges are paused until they return. Parent: {{parent_name}}, {{parent_phone}}.'],
};

const VARIABLES = new Set(['student_name', 'parent_name', 'parent_phone', 'cro_name', 'plan', 'stage', 'stuck_for',
  'link', 'expires', 'code', 'n', 'max', 'who', 'reason', 'session', 'when', 'days', 'last_activity', 'logs', 'missed', 'goal']);
const VARIABLE_PATTERN = /\{\{\s*(\w+)\s*\}\}/g;

export function seedConfig(db) {
  if (!db.getKv('settings')) db.setKv('settings', DEFAULT_SETTINGS);
  for (const [key, [subject, body]] of Object.entries(DEFAULT_TEMPLATES)) {
    db.run('INSERT OR IGNORE INTO templates VALUES (?, ?, ?)', key, subject, body);
  }
}

export const getSettings = (db) => db.getKv('settings');

export function saveSettings({ db, clock }, input) {
  const s = validateSettings(input);
  db.tx(() => {
    db.setKv('settings', s);
    // New rules apply to work already in flight, not only to future students.
    for (const t of db.all("SELECT * FROM timers WHERE kind = 'followup' AND active = 1 AND phase = 'reminding'")) {
      db.run('UPDATE timers SET next_at = ? WHERE id = ?', t.anchor_at + s.followup.intervalHours * HOUR, t.id);
    }
    for (const [kind, at] of [['log_student', s.monitoring.studentNudgeAt], ['log_parent', s.monitoring.parentNudgeAt]]) {
      db.run('UPDATE timers SET next_at = ? WHERE kind = ? AND active = 1', nextLocalTime(clock.now(), at, s.timezone), kind);
    }
    for (const m of db.all("SELECT id, due_at FROM messages WHERE status = 'queued' AND attempts = 0")) {
      db.run('UPDATE messages SET send_at = ? WHERE id = ?', nextAllowed(Math.max(m.due_at, clock.now()), s), m.id);
    }
  });
  return s;
}

function validateSettings(s) {
  const bad = (msg) => { throw new HttpError(400, msg); };
  const num = (v, name, min, max, integer = false) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
      bad(`${name} must be a ${integer ? 'whole ' : ''}number between ${min} and ${max}`);
    }
    return v;
  };
  const time = (v, name) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : bad(`${name} must be a time like 08:00`));
  const text = (v, name) => (typeof v === 'string' && v.trim() ? v.trim() : bad(`${name} is required`));
  if (!s?.sendWindow || !s.followup || !s.retry || !s.routes || !s.monitoring || !s.lead) bad('Settings are incomplete');

  const start = time(s.sendWindow.start, 'Sending starts');
  const end = time(s.sendWindow.end, 'Sending stops');
  if (start >= end) bad('Sending must start before it stops on the same day');
  const inWindow = (v, name) => (time(v, name) >= start && v < end ? v : bad(`${name} must fall inside the sending window`));

  const routes = {};
  for (const role of Object.keys(DEFAULT_SETTINGS.routes)) {
    const chains = s.routes[role];
    if (!Array.isArray(chains) || !chains.length || !chains.every((c) => Array.isArray(c) && c.length
      && new Set(c).size === c.length && c.every((ch) => ['whatsapp', 'sms', 'email'].includes(ch)))) {
      bad(`Channels for ${role} must look like "whatsapp > sms, email"`);
    }
    routes[role] = chains;
  }
  if (!/^https?:\/\//.test(s.apkUrl ?? '')) bad('APK link must start with http:// or https://');
  return {
    timezone: DEFAULT_SETTINGS.timezone,
    sendWindow: { start, end },
    followup: {
      intervalHours: num(s.followup.intervalHours, 'Reminder interval', 0.25, 72),
      maxReminders: num(s.followup.maxReminders, 'Maximum reminders', 0, 50, true),
      leadEscalationHours: num(s.followup.leadEscalationHours, 'Ops lead escalation', 1, 240),
    },
    linkExpiryDays: num(s.linkExpiryDays, 'Link expiry', 1, 60),
    retry: {
      maxAttempts: num(s.retry.maxAttempts, 'Attempts per channel', 1, 10, true),
      backoffMinutes: num(s.retry.backoffMinutes, 'Retry delay', 0.5, 240),
      receiptTimeoutMinutes: num(s.retry.receiptTimeoutMinutes, 'Delivery receipt timeout', 1, 1440),
    },
    routes,
    monitoring: {
      studentNudgeAt: inWindow(s.monitoring.studentNudgeAt, 'Student nudge time'),
      parentNudgeAt: inWindow(s.monitoring.parentNudgeAt, 'Parent nudge time'),
      inactivityDays: num(s.monitoring.inactivityDays, 'Inactivity days', 1, 60, true),
      sessionReminderHours: num(s.monitoring.sessionReminderHours, 'Session reminder', 0.25, 72),
      sessionGraceMinutes: num(s.monitoring.sessionGraceMinutes, 'Session grace period', 0, 240),
    },
    apkUrl: s.apkUrl,
    lead: { name: text(s.lead.name, 'Ops lead name'), phone: text(s.lead.phone, 'Ops lead phone'), email: text(s.lead.email, 'Ops lead email') },
  };
}

/** Exponential: 2, 4, 8... minutes with the default delay. */
export const retryDelay = (settings, attempts) => settings.retry.backoffMinutes * MINUTE * 2 ** (attempts - 1);

export function saveTemplate(db, key, { subject, body } = {}) {
  if (!DEFAULT_TEMPLATES[key]) throw new HttpError(404, 'No such template');
  if (typeof subject !== 'string' || typeof body !== 'string' || !subject.trim() || !body.trim()) {
    throw new HttpError(400, 'Subject and message are both required');
  }
  const unknown = [...`${subject} ${body}`.matchAll(VARIABLE_PATTERN)].map((m) => m[1]).filter((v) => !VARIABLES.has(v));
  if (unknown.length) throw new HttpError(400, `Unknown placeholder: ${unknown.join(', ')}`);
  for (const needed of ['link', 'code']) {
    if (DEFAULT_TEMPLATES[key][1].includes(`{{${needed}}}`) && !new RegExp(`\\{\\{\\s*${needed}\\s*\\}\\}`).test(body)) {
      throw new HttpError(400, `This message must keep {{${needed}}}`);
    }
  }
  db.run('UPDATE templates SET subject = ?, body = ? WHERE key = ?', subject, body, key);
}

export const render = (text, vars) => text.replace(VARIABLE_PATTERN, (_, name) => String(vars[name] ?? '-'));
