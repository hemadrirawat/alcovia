import { HttpError } from './errors.js';
import { getSettings } from './settings.js';
import { openIssue, resolveIssues } from './issues.js';
import { loadStudent, logEvent, notify, when } from './messages.js';
import { HOUR, DAY, MINUTE, atLocalTime, dayKey, nextAllowed, nextLocalTime } from './time.js';

/** Stage 6. The first nudge can come the day after onboarding, not a few hours into day one. */
export function startMonitoring({ db, clock }, student) {
  const { monitoring, timezone } = getSettings(db);
  addTimer(db, student.id, 'log_student', '', atLocalTime(clock.now(), monitoring.studentNudgeAt, timezone, 1));
  addTimer(db, student.id, 'log_parent', '', atLocalTime(clock.now(), monitoring.parentNudgeAt, timezone, 1));
}

const addTimer = (db, studentId, kind, ref, at) =>
  db.run('INSERT INTO timers (student_id, kind, ref, next_at, anchor_at) VALUES (?,?,?,?,?) ON CONFLICT(student_id, kind, ref) DO NOTHING', studentId, kind, ref, at, at);

/** Student first; the parent only if the log is still missing later that evening. */
export function fireLogNudge(app, timer, student) {
  const { db, clock } = app;
  const { monitoring, timezone } = getSettings(db);
  const now = clock.now();
  const role = timer.kind === 'log_student' ? 'student' : 'parent';
  const nudgeAt = role === 'student' ? monitoring.studentNudgeAt : monitoring.parentNudgeAt;
  db.run('UPDATE timers SET next_at = ? WHERE id = ?', nextLocalTime(now, nudgeAt, timezone), timer.id);

  if (now < atLocalTime(now, nudgeAt, timezone)) return; // overdue from an earlier day (downtime or pause): skip it
  const today = dayKey(now, timezone);
  if (today === dayKey(student.onboarded_at, timezone)) return;
  if (db.get('SELECT 1 FROM study_logs WHERE student_id = ? AND day = ?', student.id, today)) return;

  const idleDays = Math.floor((now - student.last_activity_at) / DAY);
  if (idleDays >= monitoring.inactivityDays) return escalateInactivity(app, student, idleDays);
  if (role === 'student' && !student.phone) return;
  notify(app, {
    student, role, template: timer.kind, group: `s${student.id}:${timer.kind}:${today}`,
    expiresAt: atLocalTime(now, '00:00', timezone, 1), vars: { link: `${app.baseUrl}/app` },
  });
}

/** Once per inactive spell. Daily nudges stop too: a fourth identical one will not do what three could not. */
function escalateInactivity(app, student, days) {
  const { db } = app;
  const count = (sql) => db.get(sql, student.id).n;
  const goal = db.get("SELECT value FROM answers WHERE student_id = ? AND question_id = 'goal'", student.id);
  const queued = notify(app, {
    student, role: 'cro', template: 'inactive_cro', group: `s${student.id}:inactive:${student.last_activity_at}`,
    vars: {
      days, last_activity: when(db, student.last_activity_at), goal: goal ? JSON.parse(goal.value) : 'not given',
      logs: count('SELECT COUNT(*) n FROM study_logs WHERE student_id = ?'),
      missed: count("SELECT COUNT(*) n FROM sessions WHERE student_id = ? AND status = 'missed'"),
    },
  });
  if (!queued) return;
  openIssue(app, { key: `inactive:${student.id}`, studentId: student.id, severity: 'critical', kind: 'inactive',
    title: `Inactive for ${days} days`, detail: `Last activity ${when(db, student.last_activity_at)}. The CRO has been asked to step in.` });
  logEvent(app, student.id, 'Inactivity escalated to the CRO', `${days} days`);
}

export function submitStudyLog(app, studentId, note) {
  const { db, clock } = app;
  const text = String(note ?? '').trim().slice(0, 1000);
  if (!text) throw new HttpError(400, 'Write a line about what you did today');
  db.tx(() => {
    db.run('INSERT INTO study_logs VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET note = excluded.note', studentId, dayKey(clock.now(), getSettings(db).timezone), text, clock.now());
    recordActivity(app, studentId);
    logEvent(app, studentId, 'Study log submitted');
  });
}

export function recordActivity(app, studentId) {
  app.db.run('UPDATE students SET last_activity_at = ? WHERE id = ?', app.clock.now(), studentId);
  resolveIssues(app, studentId, ['inactive'], 'Student is active again');
}

// ---------- Classes and mentor sessions ----------

export function scheduleSession(app, studentId, { title, startsAt } = {}) {
  const { db, clock } = app;
  const name = String(title ?? '').trim().slice(0, 120);
  if (!name) throw new HttpError(400, 'Session title is required');
  if (!Number.isFinite(startsAt) || startsAt <= clock.now()) throw new HttpError(400, 'The session must start in the future');
  return db.tx(() => {
    const student = loadStudent(db, studentId);
    if (student?.stage !== 'active') throw new HttpError(400, 'Sessions can be booked once onboarding is complete');
    const settings = getSettings(db);
    const id = db.insert('INSERT INTO sessions (student_id, title, starts_at) VALUES (?,?,?)', studentId, name, startsAt);
    let remindAt = startsAt - settings.monitoring.sessionReminderHours * HOUR;
    if (nextAllowed(remindAt, settings) >= startsAt) { // an 8 AM class: holding until 8 AM is useless, so remind the evening before
      const open = atLocalTime(remindAt, settings.sendWindow.start, settings.timezone);
      remindAt = atLocalTime(remindAt, settings.sendWindow.end, settings.timezone, remindAt < open ? -1 : 0) - HOUR;
    }
    addTimer(db, studentId, 'session_pending', String(id), Math.max(remindAt, clock.now()));
    addTimer(db, studentId, 'session_missed', String(id), startsAt + settings.monitoring.sessionGraceMinutes * MINUTE);
    logEvent(app, studentId, 'Session booked', `${name}, ${when(db, startsAt)}`);
    return id;
  });
}

export function attendSession(app, studentId, sessionId) {
  const { db } = app;
  db.tx(() => {
    const changed = db.run("UPDATE sessions SET status = 'attended' WHERE id = ? AND student_id = ? AND status = 'scheduled'", Number(sessionId), studentId);
    if (!changed) throw new HttpError(409, 'This session is already closed');
    recordActivity(app, studentId);
    logEvent(app, studentId, 'Session attended');
  });
}

export function fireSessionTimer(app, timer, student) {
  const { db, clock } = app;
  db.run('UPDATE timers SET active = 0 WHERE id = ?', timer.id);
  const session = db.get("SELECT * FROM sessions WHERE id = ? AND status = 'scheduled'", Number(timer.ref));
  if (!session) return;
  const missed = timer.kind === 'session_missed';
  if (missed) {
    db.run("UPDATE sessions SET status = 'missed' WHERE id = ?", session.id);
    logEvent(app, student.id, 'Session missed', session.title);
  } else if (clock.now() >= session.starts_at) return;
  for (const role of ['student', 'parent', 'cro']) {
    if (role === 'student' && (!student.phone || student.phone === student.parent_phone)) continue;
    notify(app, {
      student, role, template: timer.kind, group: `s${student.id}:${timer.kind}:${session.id}`,
      expiresAt: missed ? null : session.starts_at, vars: { session: session.title, when: when(db, session.starts_at) },
    });
  }
}
