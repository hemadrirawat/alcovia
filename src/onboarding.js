import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';
import { checkAnswer, eligibility, nextQuestion, prune, validateTree, visibleCards } from './decision.js';
import { loadStudent, logEvent } from './messages.js';
import { reachMilestone } from './pipeline.js';
import { recordActivity } from './monitoring.js';
import { dayKey, HOUR } from './time.js';
import { getSettings } from './settings.js';

const is = (q, value) => ({ q, op: 'is', value });

export const DEFAULT_TREE = {
  questions: [
    { id: 'goal', text: 'What do you want most from Alcovia?', type: 'single', options: ['Better marks', 'Start a business', 'Healthier habits', 'Not sure yet'], priority: 100 },
    { id: 'exam', text: 'Are you preparing for a competitive exam?', type: 'single', options: ['Yes', 'No'], priority: 80, boosts: [{ if: [is('goal', 'Better marks')], add: 15 }] },
    { id: 'exam_which', text: 'Which exam?', type: 'single', options: ['JEE', 'NEET', 'CUET', 'Olympiads', 'Other'], topic: 'exam_prep', showIf: [is('exam', 'Yes')], priority: 98 },
    { id: 'exam_coaching', text: 'Do you go to coaching classes for it?', type: 'single', options: ['Yes', 'No'], topic: 'exam_prep', showIf: [is('exam', 'Yes')], priority: 97 },
    { id: 'subjects', text: 'Which subjects need the most work?', type: 'multi', options: ['Maths', 'Science', 'English', 'Social studies', 'None really'], priority: 70, boosts: [{ if: [is('goal', 'Better marks')], add: 15 }] },
    { id: 'business_interest', text: 'Would you like to launch a small business this year?', type: 'single', options: ['Yes', 'Not now'], priority: 60, boosts: [{ if: [is('goal', 'Start a business')], add: 35 }] },
    { id: 'business_idea', text: 'Tell us your idea in a line, even a rough one.', type: 'text', options: [], topic: 'business', showIf: [is('business_interest', 'Yes')], priority: 94 },
    { id: 'sport', text: 'Do you play a sport or exercise?', type: 'single', options: ['Yes, regularly', 'Sometimes', 'I can\'t for health reasons'], priority: 50, boosts: [{ if: [is('goal', 'Healthier habits')], add: 45 }] },
    { id: 'sport_days', text: 'How many days a week would you like to be active?', type: 'single', options: ['2', '3', '4', '5 or more'], topic: 'fitness', priority: 49, boosts: [{ if: [is('goal', 'Healthier habits')], add: 45 }] },
    { id: 'log_time', text: 'When do you usually finish studying?', type: 'single', options: ['Before 6 PM', '6 to 8 PM', 'After 8 PM'], priority: 40 },
  ],
  blocks: [
    { if: [is('exam', 'No')], topics: ['exam_prep'] },
    { if: [is('business_interest', 'Not now')], topics: ['business'] },
    { if: [is('sport', 'I can\'t for health reasons')], topics: ['fitness'] },
  ],
  cards: [
    { title: 'Log today\'s study', body: 'Two lines a day is enough. It is how your mentor knows where to help.' },
    { title: 'Your exam plan', body: 'Book a mentor session to turn your exam date into a weekly plan.', topic: 'exam_prep' },
    { title: 'Business launchpad', body: 'Your first task: ask five people whether they would pay for your idea.', topic: 'business' },
    { title: 'Move more', body: 'Pick your active days for this week.', topic: 'fitness' },
  ],
};

export function seedTree(db, clock) {
  if (!db.get('SELECT 1 FROM trees')) db.run('INSERT INTO trees VALUES (1, ?, ?)', JSON.stringify(DEFAULT_TREE), clock.now());
}

export function latestTree(db) {
  const row = db.get('SELECT * FROM trees ORDER BY version DESC LIMIT 1');
  return { version: row.version, publishedAt: row.published_at, tree: JSON.parse(row.json) };
}

/** Publishing adds a version. Students already answering stay on the version they started with. */
export function publishTree({ db, clock }, tree) {
  const check = validateTree(tree);
  if (check.errors.length) throw new HttpError(400, check.errors.join('\n'));
  const version = latestTree(db).version + 1;
  db.run('INSERT INTO trees VALUES (?,?,?)', version, JSON.stringify({ questions: tree.questions, blocks: tree.blocks, cards: tree.cards }), clock.now());
  return { version, ...check };
}

const treeFor = (db, student) => JSON.parse(db.get('SELECT json FROM trees WHERE version = ?', student.tree_version).json);

export const loadAnswers = (db, studentId) =>
  Object.fromEntries(db.all('SELECT * FROM answers WHERE student_id = ? ORDER BY at', studentId).map((a) => [a.question_id, JSON.parse(a.value)]));

// ---------- Login: this is how we know the app is installed ----------

const sign = (app, id) => createHmac('sha256', app.secret).update(`app-session:${id}`).digest('base64url');

/**
 * An APK from a link reports nothing to us, so "installed" is not observable on its own.
 * The first successful login is a fact on our own server, and it implies the install.
 */
export function login(app, code) {
  const { db } = app;
  return db.tx(() => {
    const student = db.get('SELECT * FROM pipeline WHERE login_code = ?', String(code ?? '').trim().toUpperCase());
    if (!student) throw new HttpError(401, 'That code did not work. Check the message we sent you.');
    if (student.stage === 'app') {
      db.run('UPDATE students SET tree_version = ? WHERE id = ?', latestTree(db).version, student.id);
      reachMilestone(app, student.id, 'first_login_at');
    }
    return { token: `${student.id}.${sign(app, student.id)}` };
  });
}

export function authenticate(app, token) {
  const [id, signature = ''] = String(token ?? '').split('.');
  const expected = Buffer.from(sign(app, id));
  const given = Buffer.from(signature);
  const student = given.length === expected.length && timingSafeEqual(given, expected) && loadStudent(app.db, Number(id));
  if (!student) throw new HttpError(401, 'Please log in');
  return student;
}

// ---------- Stage 5 ----------

const forStudent = ({ id, text, type, options }) => ({ id, text, type, options }); // never leak rules or scores

export function appState(app, student) {
  const { db, clock } = app;
  const tree = treeFor(db, student);
  const answers = loadAnswers(db, student.id);
  if (student.stage === 'questions') {
    const answered = Object.entries(answers).map(([id, value]) => ({ question: forStudent(tree.questions.find((q) => q.id === id)), value }));
    return { name: student.name, stage: 'questions', question: forStudent(nextQuestion(tree, answers)), answered };
  }
  if (clock.now() - student.last_activity_at > HOUR) recordActivity(app, student.id); // opening the app counts as activity
  return {
    name: student.name, stage: 'active',
    cards: visibleCards(tree, answers).map(({ title, body }) => ({ title, body })),
    loggedToday: Boolean(db.get('SELECT 1 FROM study_logs WHERE student_id = ? AND day = ?', student.id, dayKey(clock.now(), getSettings(db).timezone))),
    sessions: db.all("SELECT id, title, starts_at FROM sessions WHERE student_id = ? AND status = 'scheduled' ORDER BY starts_at", student.id),
  };
}

export function answerQuestion(app, studentId, { questionId, value } = {}) {
  const { db, clock } = app;
  return db.tx(() => {
    const student = loadStudent(db, studentId);
    if (student.stage !== 'questions') return; // a late double tap after the last question
    const tree = treeFor(db, student);
    const answers = loadAnswers(db, studentId);
    const question = tree.questions.find((q) => q.id === questionId);
    // The server decides again: a stale or tampered client cannot answer a question it should not see.
    if (!question || !eligibility(tree, question, answers).ok) throw new HttpError(409, 'That question does not apply any more');
    let clean;
    try { clean = checkAnswer(question, value); } catch (err) { throw new HttpError(400, err.message); }

    const kept = prune(tree, { ...answers, [questionId]: clean });
    db.run('INSERT INTO answers VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET value = excluded.value', studentId, questionId, JSON.stringify(clean), clock.now());
    for (const id of Object.keys(answers)) {
      if (!(id in kept)) db.run('DELETE FROM answers WHERE student_id = ? AND question_id = ?', studentId, id);
    }
    logEvent(app, studentId, 'Answered a question', questionId);
    if (!nextQuestion(tree, kept)) reachMilestone(app, studentId, 'onboarded_at');
  });
}
