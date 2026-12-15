import { getSettings } from './settings.js';
import { STAGE_LABELS, humanDuration } from './labels.js';
import { formatLocal, nextAllowed } from './time.js';
import { loadAnswers } from './onboarding.js';
import { requireStudent } from './pipeline.js';

/** Read-only queries behind the admin panel. */

function describeNext({ db, clock }, student, settings) {
  if (student.paused_at) return 'Paused';
  const at = (ts) => formatLocal(ts, settings.timezone);
  const held = db.get("SELECT send_at, subject FROM messages WHERE student_id = ? AND status = 'queued' AND send_at > ? ORDER BY send_at LIMIT 1", student.id, clock.now());
  if (held) return `"${held.subject}" goes out ${at(held.send_at)}`;
  const t = db.get('SELECT * FROM timers WHERE student_id = ? AND active = 1 ORDER BY next_at LIMIT 1', student.id);
  if (!t) return student.stage === 'active' ? 'Nothing scheduled' : 'Waiting for a person';
  if (t.kind === 'followup') {
    if (t.phase === 'escalated') return `CRO to call; ops lead told ${at(t.next_at)}`;
    if (t.count >= settings.followup.maxReminders) return `Escalates to the CRO ${at(t.next_at)}`;
    const goes = nextAllowed(t.next_at, settings);
    return `Reminder ${t.count + 1} of ${settings.followup.maxReminders}: ${at(t.next_at)}${goes > t.next_at ? `, held until ${at(goes)}` : ''}`;
  }
  const label = { log_student: 'Study log check', log_parent: 'Study log check (parent)', session_pending: 'Session reminder', session_missed: 'Session attendance check' }[t.kind];
  return `${label} ${at(t.next_at)}`;
}

export function overview(app) {
  const { db, clock } = app;
  const settings = getSettings(db);
  const students = db.all(`SELECT p.*, c.name AS cro_name,
      (SELECT COUNT(*) FROM issues i WHERE i.student_id = p.id AND i.resolved_at IS NULL) AS open_issues
    FROM pipeline p JOIN cros c ON c.id = p.cro_id ORDER BY p.stage_since`)
    .map((s) => ({
      id: s.id, name: s.name, parent: s.parent_name, plan: s.plan, cro: s.cro_name, stage: s.stage, paused: Boolean(s.paused_at),
      since: s.stage_since, stuckFor: humanDuration(clock.now() - s.stage_since), issues: s.open_issues, next: describeNext(app, s, settings),
    }));
  return {
    now: clock.now(), timezone: settings.timezone, demo: app.demo, stages: STAGE_LABELS,
    quiet: nextAllowed(clock.now(), settings) > clock.now(), sendWindow: settings.sendWindow,
    issueCount: db.get('SELECT COUNT(*) n FROM issues WHERE resolved_at IS NULL').n,
    outages: app.demo ? db.getKv('mock_outages') ?? [] : [], students,
  };
}

export function studentDetail(app, id) {
  const { db } = app;
  const s = requireStudent(db, id);
  return {
    student: { ...s, stage_label: STAGE_LABELS[s.stage], cro_name: db.get('SELECT name FROM cros WHERE id = ?', s.cro_id).name },
    next: describeNext(app, s, getSettings(db)),
    events: db.all('SELECT type, detail, at FROM events WHERE student_id = ? ORDER BY id DESC', s.id),
    messages: outbox(app, { studentId: s.id }),
    issues: db.all('SELECT * FROM issues WHERE student_id = ? AND resolved_at IS NULL', s.id),
    sessions: db.all('SELECT * FROM sessions WHERE student_id = ? ORDER BY starts_at DESC', s.id),
    answers: loadAnswers(db, s.id),
  };
}

export function outbox({ db }, { studentId = null, status = null } = {}) {
  const messages = db.all(`SELECT m.*, s.name AS student FROM messages m LEFT JOIN students s ON s.id = m.student_id
    WHERE (? IS NULL OR m.student_id = ?) AND (? IS NULL OR m.status = ?) ORDER BY COALESCE(m.sent_at, m.send_at) DESC, m.id DESC LIMIT 300`,
  studentId, studentId, status, status);
  return messages.map(({ fallback, dedupe_key, group_key, lease_until, ...m }) => ({
    ...m, history: db.all('SELECT at, outcome, detail FROM attempts WHERE message_id = ? ORDER BY id', m.id),
  }));
}

export const openIssues = ({ db }) => db.all(`SELECT i.*, s.name AS student FROM issues i LEFT JOIN students s ON s.id = i.student_id
  WHERE i.resolved_at IS NULL ORDER BY i.severity = 'critical' DESC, i.created_at DESC`);
