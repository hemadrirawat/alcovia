import { randomBytes, randomInt } from 'node:crypto';
import { HttpError } from './errors.js';
import { getSettings } from './settings.js';
import { openIssue, resolveIssues } from './issues.js';
import { logEvent, loadStudent, notify, when } from './messages.js';
import { STAGE_LABELS } from './labels.js';
import { HOUR, DAY, MINUTE, nextAllowed } from './time.js';
import { startMonitoring } from './monitoring.js';

/** Who hears what at each stage. Adding a stage means adding a row here. */
const STEPS = {
  form: {
    first: [['parent', 'form_link']],
    reminder: [['parent', 'form_reminder'], ['cro', 'cro_reminder']],
  },
  app: {
    first: [['parent', 'app_link'], ['student', 'app_link']],
    reminder: [['parent', 'app_reminder'], ['student', 'app_reminder'], ['cro', 'cro_reminder']],
  },
  questions: { // the student is already in the app, so there is no first message
    first: [],
    reminder: [['student', 'questions_reminder'], ['cro', 'cro_reminder']],
  },
};

const STEP_ISSUES = ['stuck', 'unreachable', 'send_failed', 'unconfirmed'];

// ---------- Stage 1: entering the pipeline ----------

export function normalizePhone(input) {
  const digits = String(input ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 10) return `+91${digits}`;
  return digits.length >= 11 && digits.length <= 15 ? `+${digits}` : null;
}

const clean = (v, max = 120) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);

/**
 * The only way in, for payments and trials alike. Starting the same child twice is a no-op:
 * identity_key is UNIQUE, so the database decides, not application timing.
 */
export function startOnboarding(app, input) {
  const { db, clock } = app;
  const name = clean(input.name);
  const email = clean(input.parentEmail).toLowerCase() || null;
  const phone = normalizePhone(input.parentPhone);
  if (!name) throw new HttpError(400, 'Student name is required');
  if (!phone && !email) throw new HttpError(400, 'A valid parent phone or an email is required');
  const plan = input.plan === 'paid' ? 'paid' : 'trial';
  const identity = `${phone ?? email}|${name.toLowerCase()}`;

  return db.tx(() => {
    const existing = db.get('SELECT * FROM students WHERE identity_key = ?', identity);
    if (existing) {
      if (plan === 'paid' && existing.plan === 'trial') {
        db.run("UPDATE students SET plan = 'paid' WHERE id = ?", existing.id);
        logEvent(app, existing.id, 'Trial converted to paid', 'Onboarding carries on from where it was');
      } else {
        logEvent(app, existing.id, 'Duplicate start ignored', input.source);
      }
      return { student: loadStudent(db, existing.id), created: false };
    }

    const cro = db.get(`SELECT c.id FROM cros c LEFT JOIN students s ON s.cro_id = c.id AND s.onboarded_at IS NULL
      GROUP BY c.id ORDER BY COUNT(s.id), c.id LIMIT 1`);
    const sibling = phone && db.get('SELECT name FROM students WHERE parent_phone = ?', phone);
    const id = db.insert(`INSERT INTO students (identity_key, name, phone, parent_name, parent_phone, parent_email, plan, cro_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`,
    identity, name, normalizePhone(input.studentPhone), clean(input.parentName) || null, phone, email, plan, cro.id, clock.now());
    logEvent(app, id, 'Entered pipeline', input.source);
    if (sibling) {
      openIssue(app, { key: `sibling:${id}`, studentId: id, kind: 'possible_duplicate', title: 'Same parent phone as another student',
        detail: `${sibling.name} uses this number too. Fine for siblings; pause one if it is the same child.` });
    }
    const student = loadStudent(db, id);
    notify(app, { student, role: 'cro', template: 'cro_new', group: `s${id}:new` });
    enterStep(app, student);
    return { student, created: true };
  });
}

// ---------- Moving forward ----------

const MILESTONES = { // column -> the stage the student must be in for it to happen
  form_completed_at: ['form', 'Parent completed the form'],
  first_login_at: ['app', 'Student logged in for the first time'],
  onboarded_at: ['questions', 'Onboarding questions completed'],
};

/** Records a milestone once, then starts whatever comes next, all in one transaction. */
export function reachMilestone(app, studentId, column) {
  const { db, clock } = app;
  const [from, label] = MILESTONES[column];
  return db.tx(() => {
    if (loadStudent(db, studentId).stage !== from) return false;
    db.run(`UPDATE students SET ${column} = ?, last_activity_at = ? WHERE id = ?`, clock.now(), clock.now(), studentId);
    db.run("UPDATE timers SET active = 0 WHERE student_id = ? AND kind = 'followup'", studentId);
    logEvent(app, studentId, label);
    resolveIssues(app, studentId, STEP_ISSUES, label);
    const student = loadStudent(db, studentId);
    if (student.stage === 'active') startMonitoring(app, student);
    else enterStep(app, student);
    return true;
  });
}

function enterStep(app, student) {
  if (student.stage === 'app') {
    app.db.run('UPDATE students SET login_code = ? WHERE id = ?', newLoginCode(), student.id);
    student = loadStudent(app.db, student.id);
  }
  sendStep(app, student, 'first', 'first');
  startFollowup(app, student);
}

function sendStep(app, student, which, groupSuffix, { manual = false, vars = {} } = {}) {
  const step = student.stage;
  const audience = STEPS[step][which];
  const hasParent = audience.some(([role]) => role === 'parent');
  for (const [listed, template] of audience) {
    let role = listed;
    // No number of their own, or the parent's number: send one copy to the parent, not two to one phone.
    if (role === 'student' && (!student.phone || student.phone === student.parent_phone)) {
      if (hasParent) continue;
      role = 'parent';
    }
    notify(app, { student, role, template, step, manual, group: `s${student.id}:${step}:${groupSuffix}`, vars: { ...stepLinks(app, student), ...vars } });
  }
}

function stepLinks(app, student) {
  if (student.stage === 'form') {
    const link = currentFormLink(app, student.id);
    return { link: `${app.baseUrl}/f/${link.id}`, expires: when(app.db, link.expires_at) };
  }
  if (student.stage === 'app') return { link: `${app.baseUrl}/d/${student.login_code}`, code: student.login_code };
  return { link: `${app.baseUrl}/app` };
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // nothing that reads alike
const newLoginCode = () => Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

// ---------- Form links ----------

function newFormLink({ db, clock }, studentId) {
  const id = randomBytes(32).toString('base64url');
  db.run('INSERT INTO form_links VALUES (?,?,?,?)', id, studentId, clock.now() + getSettings(db).linkExpiryDays * DAY, clock.now());
  return db.get('SELECT * FROM form_links WHERE id = ?', id);
}

/** Reuse the live link, but never send one that is about to die. */
function currentFormLink(app, studentId) {
  const settings = getSettings(app.db);
  const margin = Math.min(DAY, (settings.linkExpiryDays * DAY) / 2);
  return app.db.get('SELECT * FROM form_links WHERE student_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
    studentId, nextAllowed(app.clock.now(), settings) + margin) ?? newFormLink(app, studentId);
}

export function openFormLink({ db, clock }, token) {
  const link = db.get('SELECT * FROM form_links WHERE id = ?', token);
  if (!link) throw new HttpError(404, 'This link is not valid. Please use the newest link we sent you.');
  return { student: loadStudent(db, link.student_id), expired: link.expires_at <= clock.now() };
}

// ---------- Stage 2: the parent's form ----------

export function submitForm(app, token, input = {}) {
  const { db, clock } = app;
  return db.tx(() => {
    const { student, expired } = openFormLink(app, token);
    if (student.stage !== 'form') return loadStudent(db, student.id); // double submit: same happy answer
    if (expired) throw new HttpError(410, 'This link has expired. Please request a new one.');
    const parentName = clean(input.parentName);
    const grade = String(input.grade ?? '');
    if (!parentName) throw new HttpError(400, 'Please enter your name');
    if (!['8', '9', '10', '11', '12'].includes(grade)) throw new HttpError(400, 'Please choose a grade');
    if (input.consent !== true) throw new HttpError(400, 'We need your consent to create the account');
    const given = clean(input.studentPhone);
    const phone = given ? normalizePhone(given) : null;
    if (given && !phone) throw new HttpError(400, 'That student mobile number does not look right');
    db.run('UPDATE students SET parent_name = ?, phone = ?, grade = ?, consent_at = ? WHERE id = ?', parentName, phone, grade, clock.now(), student.id);
    reachMilestone(app, student.id, 'form_completed_at');
    return loadStudent(db, student.id);
  });
}

/** From the "link expired" page. Goes only to the contacts on file and is never shown on screen. */
export function requestNewLink(app, token) {
  return app.db.tx(() => {
    const { student, expired } = openFormLink(app, token);
    if (student.stage !== 'form' || !expired) return;
    logEvent(app, student.id, 'Parent asked for a new link');
    sendStep(app, student, 'first', `relink:${token.slice(0, 12)}`); // one new link per expired link
  });
}

// ---------- Stages 3 and 4: follow-ups ----------

function startFollowup({ db, clock }, student) {
  const settings = getSettings(db);
  const anchor = nextAllowed(clock.now(), settings); // count from when the message can really go out
  db.run(`INSERT INTO timers (student_id, kind, ref, next_at, anchor_at) VALUES (?, 'followup', ?, ?, ?)
    ON CONFLICT(student_id, kind, ref) DO UPDATE SET
      next_at = excluded.next_at, anchor_at = excluded.anchor_at, count = 0, round = round + 1, phase = 'reminding', active = 1`,
  student.id, student.stage, anchor + settings.followup.intervalHours * HOUR, anchor);
}

/** One timer per student and stage: remind, remind, ..., hand to the CRO, then tell the ops lead. */
export function fireFollowup(app, timer, student) {
  const { db, clock } = app;
  const { followup, ...settings } = getSettings(db);
  const stop = () => db.run('UPDATE timers SET active = 0 WHERE id = ?', timer.id);
  if (student.stage !== timer.ref) return stop();
  const key = `${timer.ref}:r${timer.round}`;
  const goesAt = nextAllowed(clock.now(), settings);

  if (timer.phase === 'escalated') {
    notify(app, { student, role: 'lead', template: 'escalate_lead', step: timer.ref, group: `s${student.id}:${key}:lead` });
    logEvent(app, student.id, 'Escalated to the ops lead');
    return stop();
  }
  if (timer.count >= followup.maxReminders) {
    notify(app, { student, role: 'cro', template: 'escalate_cro', step: timer.ref, group: `s${student.id}:${key}:escalate` });
    openIssue(app, { key: `stuck:${student.id}:${timer.ref}`, studentId: student.id, severity: 'critical', kind: 'stuck',
      title: `Stuck: ${STAGE_LABELS[timer.ref].toLowerCase()}`, detail: `No response after ${timer.count} reminders. Automatic reminders have stopped; the CRO should call.` });
    logEvent(app, student.id, 'Escalated to the CRO', `${timer.count} reminders without a response`);
    return db.run("UPDATE timers SET phase = 'escalated', next_at = ? WHERE id = ?", goesAt + followup.leadEscalationHours * HOUR, timer.id);
  }
  const n = timer.count + 1;
  sendStep(app, student, 'reminder', `r${timer.round}:${n}`, { vars: { n } });
  return db.run('UPDATE timers SET count = ?, anchor_at = ?, next_at = ? WHERE id = ?', n, goesAt, goesAt + followup.intervalHours * HOUR, timer.id);
}

// ---------- Admin overrides ----------

export function requireStudent(db, id) {
  const student = loadStudent(db, Number(id));
  if (!student) throw new HttpError(404, 'No such student');
  return student;
}

export function setPaused(app, id, paused) {
  const { db, clock } = app;
  return db.tx(() => {
    const student = requireStudent(db, id);
    if (Boolean(student.paused_at) === paused) return;
    db.run('UPDATE students SET paused_at = ? WHERE id = ?', paused ? clock.now() : null, student.id);
    logEvent(app, student.id, paused ? 'Automation paused' : 'Automation resumed');
  });
}

export function resendStep(app, id) {
  const { db, clock } = app;
  return db.tx(() => {
    const student = requireStudent(db, id);
    if (student.stage === 'active') throw new HttpError(400, 'This student has finished onboarding, so there is nothing to resend');
    const recent = db.get(`SELECT 1 FROM messages WHERE student_id = ? AND manual = 1 AND step = ?
      AND (status IN ('queued','sending') OR created_at > ?)`, student.id, student.stage, clock.now() - 2 * MINUTE);
    if (recent) throw new HttpError(409, 'A resend is already on its way for this step');
    for (const address of [student.phone, student.parent_phone, student.parent_email]) {
      if (address) db.run('DELETE FROM bad_addresses WHERE address = ?', address); // a person asked, so try again
    }
    if (student.stage === 'form') { // an override replaces the link, in case the old one went astray
      db.run('UPDATE form_links SET expires_at = ? WHERE student_id = ? AND expires_at > ?', clock.now(), student.id, clock.now());
    }
    resolveIssues(app, student.id, STEP_ISSUES, 'Step resent by an admin');
    // Reminders already waiting (say, for 8 AM) would carry the old link and double up with this one.
    db.run("UPDATE messages SET status = 'cancelled', error = 'Replaced by a manual resend' WHERE student_id = ? AND step = ? AND status = 'queued'", student.id, student.stage);
    sendStep(app, student, STEPS[student.stage].first.length ? 'first' : 'reminder', `manual:${clock.now()}`, { manual: true, vars: { n: 'manual' } });
    startFollowup(app, student);
    logEvent(app, student.id, 'Step resent by an admin', STAGE_LABELS[student.stage]);
  });
}

export function updateContacts(app, id, input = {}) {
  const { db } = app;
  return db.tx(() => {
    const student = requireStudent(db, id);
    const parentPhone = input.parentPhone ? normalizePhone(input.parentPhone) : null;
    const phone = input.phone ? normalizePhone(input.phone) : null;
    const email = clean(input.parentEmail).toLowerCase() || null;
    if ((input.parentPhone && !parentPhone) || (input.phone && !phone)) throw new HttpError(400, 'That phone number does not look right');
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'That email does not look right');
    if (!parentPhone && !email) throw new HttpError(400, 'Keep at least one way to reach the parent');
    const identity = `${parentPhone ?? email}|${student.name.toLowerCase()}`;
    if (db.get('SELECT 1 FROM students WHERE identity_key = ? AND id <> ?', identity, student.id)) throw new HttpError(409, 'Another student already has this name and parent contact');
    db.run('UPDATE students SET parent_phone = ?, parent_email = ?, phone = ?, identity_key = ? WHERE id = ?', parentPhone, email, phone, identity, student.id);
    resolveIssues(app, student.id, ['bad_contact'], 'Contact details updated');
    logEvent(app, student.id, 'Contact details updated');
  });
}
