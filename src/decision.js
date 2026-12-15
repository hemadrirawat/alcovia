/**
 * The question decision model. Pure functions, no database and no LLM.
 *
 * Two layers:
 *   1. Hard rules decide what MAY be shown. Deny wins, and "we don't know yet" counts as no.
 *   2. Soft scores decide which allowed question comes NEXT (priority + boosts).
 * A bad score can only give an odd order; it can never give a contradiction.
 *
 * Condition: { q, op: 'is' | 'is_not' | 'includes', value }. Lists of conditions are ANDed.
 */

/** true, false, or null when the question it depends on has not been answered. */
function test(condition, answers) {
  const answer = answers[condition.q];
  if (answer === undefined) return null;
  if (condition.op === 'includes') return Array.isArray(answer) && answer.includes(condition.value);
  return condition.op === 'is' ? answer === condition.value : answer !== condition.value;
}

function testAll(conditions, answers) {
  const results = conditions.map((c) => test(c, answers));
  if (results.includes(false)) return false;
  return results.includes(null) ? null : true;
}

/** Questions and content cards go through the same gate, so neither can contradict an answer. */
export function eligibility(tree, item, answers) {
  for (const block of tree.blocks) {
    if (!block.topics.includes(item.topic)) continue;
    const blocked = testAll(block.if, answers);
    if (blocked === true) return { ok: false, why: `topic "${item.topic}" is ruled out by the answer to "${block.if[0].q}"` };
    if (blocked === null) return { ok: false, why: `topic "${item.topic}" waits for "${block.if[0].q}"` };
  }
  const shown = testAll(item.showIf ?? [], answers);
  if (shown === false) return { ok: false, why: 'its "show only if" rule is not met' };
  if (shown === null) return { ok: false, why: 'its "show only if" rule waits for an earlier answer' };
  return { ok: true, why: 'allowed' };
}

const score = (question, answers) =>
  question.priority + (question.boosts ?? []).reduce((sum, b) => sum + (testAll(b.if, answers) === true ? b.add : 0), 0);

export function nextQuestion(tree, answers) {
  return tree.questions
    .filter((q) => answers[q.id] === undefined && eligibility(tree, q, answers).ok)
    .sort((a, b) => score(b, answers) - score(a, answers))[0] ?? null; // sort is stable: ties keep list order
}

/** After an earlier answer changes, drop answers to questions that should no longer have been asked. */
export function prune(tree, answers) {
  let kept = { ...answers };
  for (;;) {
    const invalid = Object.keys(kept).filter((id) => {
      const question = tree.questions.find((q) => q.id === id);
      return !question || !eligibility(tree, question, kept).ok;
    });
    if (!invalid.length) return kept;
    kept = Object.fromEntries(Object.entries(kept).filter(([id]) => !invalid.includes(id)));
  }
}

export const visibleCards = (tree, answers) => tree.cards.filter((c) => eligibility(tree, c, answers).ok);

/** For the admin preview: why each question is or is not next. */
export const explain = (tree, answers) => tree.questions.map((q) => {
  const answered = answers[q.id] !== undefined;
  const { ok, why } = eligibility(tree, q, answers);
  return { id: q.id, answered, eligible: ok, why, score: score(q, answers) };
});

/** Returns the cleaned answer, or throws with a message for the student. */
export function checkAnswer(question, value) {
  const known = (v) => question.options.some((o) => o === v);
  if (question.type === 'single' && known(value)) return value;
  if (question.type === 'multi' && Array.isArray(value) && value.length && value.every(known)) return [...new Set(value)];
  if (question.type === 'text' && typeof value === 'string' && value.trim()) return value.trim().slice(0, 500);
  throw new Error(question.type === 'text' ? 'Please write a short answer' : 'Please choose from the options');
}

/**
 * Everything that must hold before a tree can go live. Errors block publishing.
 * It also walks the possible paths, to find questions no student could ever reach.
 */
export function validateTree(tree) {
  const errors = [];
  const warnings = [];
  if (!tree || !['questions', 'blocks', 'cards'].every((k) => Array.isArray(tree[k]))) return { errors: ['The question set is malformed'], warnings, paths: 0 };
  if (!tree.questions.length) errors.push('Add at least one question');

  const byId = new Map();
  for (const q of tree.questions) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(q.id ?? '')) errors.push(`"${q.id}" is not a valid ID (use small letters, digits and _)`);
    if (byId.has(q.id)) errors.push(`Two questions share the ID "${q.id}"`);
    byId.set(q.id, q);
    if (typeof q.text !== 'string' || !q.text.trim()) errors.push(`${q.id}: the question text is empty`);
    if (!Number.isFinite(q.priority)) errors.push(`${q.id}: priority must be a number`);
    if (!['single', 'multi', 'text'].includes(q.type)) errors.push(`${q.id}: unknown answer type`);
    else if (q.type !== 'text' && (!Array.isArray(q.options) || q.options.length < 2 || new Set(q.options).size !== q.options.length || !q.options.every((o) => typeof o === 'string' && o.trim()))) {
      errors.push(`${q.id}: needs at least two different options`);
    }
  }
  const checkConditions = (conditions, where) => {
    if (!Array.isArray(conditions)) { errors.push(`${where}: conditions are malformed`); return; }
    for (const c of conditions) {
      const q = byId.get(c?.q);
      if (!q) errors.push(`${where}: refers to "${c?.q}", which does not exist`);
      else if (!['is', 'is_not', 'includes'].includes(c.op)) errors.push(`${where}: unknown comparison`);
      else if (q.type === 'text') errors.push(`${where}: cannot branch on the free-text question "${c.q}"`);
      else if ((q.type === 'multi') !== (c.op === 'includes')) errors.push(`${where}: "${c.q}" is ${q.type === 'multi' ? 'multiple choice, so use "includes"' : 'single choice, so use "is" or "is not"'}`);
      else if (!q.options?.includes(c.value)) errors.push(`${where}: "${c.value}" is not an option of "${c.q}"`);
    }
  };
  for (const q of tree.questions) {
    checkConditions(q.showIf ?? [], q.id);
    for (const b of q.boosts ?? []) {
      checkConditions(b?.if, `${q.id} boost`);
      if (!Number.isFinite(b?.add)) errors.push(`${q.id} boost: points must be a number`);
    }
  }
  tree.blocks.forEach((b, i) => {
    checkConditions(b?.if, `Contradiction rule ${i + 1}`);
    if (!b?.if?.length) errors.push(`Contradiction rule ${i + 1}: needs a condition`);
    if (!Array.isArray(b?.topics) || !b.topics.length) errors.push(`Contradiction rule ${i + 1}: needs a topic`);
  });
  for (const c of tree.cards) {
    if (typeof c.title !== 'string' || !c.title.trim() || typeof c.body !== 'string') errors.push('Every content card needs a title and text');
    checkConditions(c.showIf ?? [], `Card "${c.title}"`);
  }
  if (errors.length) return { errors, warnings, paths: 0 };

  const { reached, paths, complete } = explore(tree);
  for (const q of tree.questions) {
    if (reached.has(q.id)) continue;
    (complete ? errors : warnings).push(`${q.id}: no combination of answers ${complete ? 'reaches' : 'tried so far reached'} this question`);
  }
  return { errors, warnings, paths, complete };
}

const LIMIT = 20_000;
function explore(tree) {
  // Only answers that some rule looks at can change the path; one sample is enough for the rest.
  const conditions = [...tree.blocks.flatMap((b) => b.if), ...tree.questions.flatMap((q) => [...(q.showIf ?? []), ...(q.boosts ?? []).flatMap((b) => b.if)])];
  const used = new Set(conditions.map((c) => c.q));
  const samples = (q) => {
    if (q.type === 'text') return ['sample'];
    if (!used.has(q.id)) return [q.type === 'multi' ? [q.options[0]] : q.options[0]];
    return q.type === 'multi' ? [...q.options.map((o) => [o]), q.options] : q.options;
  };
  const reached = new Set();
  const stack = [{}];
  let paths = 0;
  let steps = 0;
  while (stack.length && steps++ < LIMIT) {
    const answers = stack.pop();
    const q = nextQuestion(tree, answers);
    if (!q) { paths++; continue; }
    reached.add(q.id);
    for (const value of samples(q)) stack.push({ ...answers, [q.id]: value });
  }
  // Multiple choice is sampled (each option alone, then all), so "unreachable" is certain only without it.
  const sampled = tree.questions.some((q) => q.type === 'multi' && used.has(q.id));
  return { reached, paths, complete: !stack.length && !sampled };
}
