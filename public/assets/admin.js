import { $, api, esc } from './common.js';

const call = (path, body, method = body === undefined ? 'GET' : 'POST') => api(`/api/admin/${path}`, { method, body });
const TABS = { pipeline: 'Pipeline', issues: 'Needs attention', outbox: 'Outbox', questions: 'Questions', messages: 'Message templates', settings: 'Settings' };
const CHANNEL = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email' };
const ui = { tab: 'pipeline', stage: null, status: '', studentId: null, overview: null, config: null, tree: null, answers: {}, preview: null, dirty: false, drawerDirty: false };

const time = (ts, opts = { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) =>
  (ts ? new Intl.DateTimeFormat('en-IN', { timeZone: ui.overview.timezone, ...opts }).format(ts) : '');
const toast = (text, bad = false) => {
  const el = $('#toast');
  el.textContent = text; el.className = bad ? 'show bad' : 'show';
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { el.className = ''; }, bad ? 6000 : 3000);
};
/** Redraw only on change, so open sections and focus survive the background refresh. */
const paint = (el, html) => { if (el.lastHtml !== html) { el.lastHtml = html; el.innerHTML = html; } };
const linkify = (text) => esc(text).replace(/https?:\/\/\S+/g, (u) => `<a href="${u}" target="_blank" rel="noreferrer">${u}</a>`);
const options = (list, selected) => list.map(([v, l]) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(l)}</option>`).join('');

// ---------- Header ----------

function drawHeader() {
  const o = ui.overview;
  paint($('#top'), `<div class="bar"><strong class="brand">Alcovia</strong>
    <span class="clock">${esc(time(o.now))} IST <span class="pill ${o.quiet ? 'held' : 'ok'}">${o.quiet ? `Quiet hours, sending from ${esc(o.sendWindow.start)}` : 'Sending'}</span></span></div>
    ${o.demo ? `<div class="bar demo"><span>Demo controls</span>
      <button data-act="advance" data-hours="1">+1 hour</button><button data-act="advance" data-hours="4">+4 hours</button>
      <button data-act="advance" data-to="next">To next event</button><button data-act="advance" data-to="08:00">To 8 AM</button><button data-act="advance" data-to="18:00">To 6 PM</button>
      <span class="gap"></span>${Object.entries(CHANNEL).map(([c, l]) => `<label><input type="checkbox" data-outage="${c}" ${o.outages.includes(c) ? 'checked' : ''}> ${l} down</label>`).join('')}
      <button data-act="reset" class="danger">Reset demo</button></div>` : ''}`);
  paint($('#tabs'), Object.entries(TABS).map(([k, l]) => `<button data-tab="${k}" ${k === ui.tab ? 'aria-current="page"' : ''}>${l}${k === 'issues' && o.issueCount ? ` <span class="count">${o.issueCount}</span>` : ''}</button>`).join(''));
}

// ---------- Pipeline ----------

function drawPipeline() {
  const { students, stages, demo } = ui.overview;
  const shown = students.filter((s) => !ui.stage || s.stage === ui.stage);
  paint($('#view'), `<div class="stages">${Object.entries(stages).map(([k, l]) => `<button data-stage="${k}" aria-pressed="${ui.stage === k}"><b>${students.filter((s) => s.stage === k).length}</b>${esc(l)}</button>`).join('')}</div>
    <div class="row"><h1>${ui.stage ? esc(stages[ui.stage]) : 'All students'}</h1><span class="gap"></span>${demo ? '<button data-act="add" data-mode="payment">Simulate a payment</button>' : ''}<button class="primary" data-act="add" data-mode="trial">Grant a trial</button></div>
    ${shown.length ? `<div class="scroll"><table><thead><tr><th>Student</th><th>Stage</th><th>Here for</th><th>What happens next</th><th>CRO</th></tr></thead><tbody>
      ${shown.map((s) => `<tr><td><button class="link" data-student="${s.id}">${esc(s.name)}</button> <small>${esc(s.plan)}</small>${s.issues ? ` <span class="pill bad">${s.issues} open</span>` : ''}</td>
        <td>${esc(stages[s.stage])}</td><td>${esc(s.stuckFor)}</td><td>${s.paused ? '<span class="pill held">Paused</span>' : esc(s.next)}</td><td>${esc(s.cro)}</td></tr>`).join('')}</tbody></table></div>`
    : `<p class="empty">No students here yet. ${demo ? 'Simulate a payment or grant a trial to start one.' : 'They appear as soon as a payment succeeds or you grant a trial.'}</p>`}`);
}

function openAddForm(mode) {
  const pay = mode === 'payment';
  ui.studentId = null;
  $('#drawer').hidden = false;
  paint($('#drawer'), `<div class="row"><h1>${pay ? 'Simulate a payment' : 'Grant a trial'}</h1><span class="gap"></span><button data-act="close">Close</button></div>
    <p class="muted">${pay ? 'Sends three signed Razorpay webhooks for one payment (a retry and a second event type), so you can see that onboarding starts once.' : 'Starts the same onboarding as a payment.'}</p>
    <form data-form="add" data-mode="${mode}">
      <label>Student name<input name="name" required value="${ui.overview.demo ? 'Aarav Sharma' : ''}"></label>
      <label>Parent name<input name="parentName" value="${ui.overview.demo ? 'Neha Sharma' : ''}"></label>
      <label>Parent mobile<input name="parentPhone" type="tel" value="${ui.overview.demo ? '9876543210' : ''}"></label>
      <label>Parent email<input name="parentEmail" type="email" value="${ui.overview.demo ? 'neha@example.com' : ''}"></label>
      ${pay ? '' : `<label>Plan<select name="plan">${options([['trial', 'Trial'], ['paid', 'Paid (payment taken elsewhere)']], 'trial')}</select></label>`}
      <p class="error" role="alert"></p><button class="primary">${pay ? 'Send payment webhooks' : 'Start onboarding'}</button></form>
    ${ui.overview.demo ? `<h2>Numbers that fail on purpose</h2><ul class="plain"><li><code>...0000</code> is an invalid number</li><li><code>...1111</code> is not on WhatsApp, so SMS takes over</li><li><code>...2222</code> times out twice, then works</li><li><code>...3333</code> never returns a receipt</li><li>An email containing <code>bounce</code> bounces</li></ul>` : ''}`);
}

// ---------- Student drawer ----------

function messageRow(m, showStudent) {
  const held = m.status === 'queued' && m.send_at > m.due_at && !m.attempts;
  const pushed = m.sent_at && !m.history.some((h) => h.outcome === 'error') && m.sent_at - m.due_at > 60000;
  const label = held ? 'held' : m.status;
  const cls = { delivered: 'ok', sent: 'ok', failed: 'bad', cancelled: 'muted' }[m.status] ?? 'held';
  return `<details class="msg"><summary><span class="pill ${cls}">${esc(label)}</span>
      <span class="what">${showStudent ? `${esc(m.student)}: ` : ''}${esc(m.subject)}</span>
      <span class="muted">${CHANNEL[m.channel]} to ${esc(m.role === 'cro' ? 'CRO' : m.role)}</span>
      <span class="muted when">${m.sent_at ? esc(time(m.sent_at)) : m.status === 'queued' ? `goes ${esc(time(m.send_at))}` : esc(time(m.due_at))}</span></summary>
    <p>${linkify(m.body)}</p><p class="muted">To ${esc(m.address)}${m.manual ? ', resent by an admin' : ''}</p>
    ${held || pushed ? `<p class="muted">Due ${esc(time(m.due_at))}, moved to ${esc(time(m.sent_at ?? m.send_at))} by quiet hours.</p>` : ''}
    ${m.error ? `<p class="error">${esc(m.error)}</p>` : ''}
    ${m.history.length ? `<ul class="plain">${m.history.map((h) => `<li>${esc(time(h.at))}: ${esc(h.outcome)}${h.detail ? `, ${esc(h.detail)}` : ''}</li>`).join('')}</ul>` : ''}</details>`;
}

async function drawStudent() {
  const id = ui.studentId;
  const d = await call(`students/${id}`);
  if (ui.studentId !== id) return;
  const s = d.student;
  $('#drawer').hidden = false;
  paint($('#drawer'), `<div class="row"><h1>${esc(s.name)}</h1><span class="gap"></span><button data-act="close">Close</button></div>
    <p><b>${esc(s.stage_label)}</b> since ${esc(time(s.stage_since))}. CRO: ${esc(s.cro_name)}.<br><span class="muted">Next: ${esc(d.next)}</span></p>
    <div class="row">${s.paused_at ? '<button data-act="resume" class="primary">Resume automation</button>' : '<button data-act="pause">Pause automation</button>'}
      ${s.stage === 'active' ? '' : '<button data-act="resend">Resend this step</button>'}</div>
    ${d.issues.map((i) => `<div class="issue ${i.severity}"><b>${esc(i.title)}</b><p>${esc(i.detail)}</p></div>`).join('')}
    <h2>Messages</h2>${d.messages.map((m) => messageRow(m)).join('') || '<p class="empty">Nothing sent yet.</p>'}
    ${s.stage === 'active' ? `<h2>Sessions</h2>${d.sessions.map((x) => `<div class="row"><span>${esc(x.title)}, ${esc(time(x.starts_at))}</span><span class="pill ${x.status === 'missed' ? 'bad' : x.status === 'attended' ? 'ok' : 'held'}">${esc(x.status)}</span>${x.status === 'scheduled' ? `<button data-act="attend" data-id="${x.id}">Mark attended</button>` : ''}</div>`).join('')}
      <form data-form="session" class="inline"><label>Title<input name="title" required value="Mentor 1:1"></label><label>Date<input name="date" type="date" required></label><label>Time (IST)<input name="time" type="time" required></label><button>Book session</button><p class="error" role="alert"></p></form>` : ''}
    <h2>Contact details</h2><form data-form="contacts" class="inline"><label>Parent mobile<input name="parentPhone" type="tel" value="${esc(s.parent_phone)}"></label><label>Parent email<input name="parentEmail" value="${esc(s.parent_email)}"></label><label>Student mobile<input name="phone" type="tel" value="${esc(s.phone)}"></label><button>Save contacts</button><p class="error" role="alert"></p></form>
    ${Object.keys(d.answers).length ? `<h2>Answers</h2><ul class="plain">${Object.entries(d.answers).map(([k, v]) => `<li><code>${esc(k)}</code> ${esc([v].flat().join(', '))}</li>`).join('')}</ul>` : ''}
    <h2>Timeline</h2><ul class="plain">${d.events.map((e) => `<li><span class="muted">${esc(time(e.at))}</span> ${esc(e.type)}${e.detail ? ` <span class="muted">(${esc(e.detail)})</span>` : ''}</li>`).join('')}</ul>`);
}

// ---------- Needs attention and outbox ----------

async function drawIssues() {
  const issues = await call('issues');
  if (ui.tab !== 'issues') return;
  paint($('#view'), `<h1>Needs attention</h1><p class="muted">Most of these close by themselves once the problem is gone.</p>${issues.map((i) => `<div class="issue ${i.severity}"><div class="row"><b>${esc(i.title)}</b><span class="gap"></span><span class="muted">${esc(time(i.created_at))}</span></div>
    <p>${esc(i.detail)}</p><div class="row">${i.student_id ? `<button data-student="${i.student_id}">Open ${esc(i.student)}</button>` : ''}<button data-act="resolve" data-id="${i.id}">Mark as handled</button></div></div>`).join('') || '<p class="empty">All clear. Failed sends, stuck students and bad contacts will show up here.</p>'}`);
}

async function drawOutbox() {
  const messages = await call(`outbox?status=${ui.status}`);
  if (ui.tab !== 'outbox') return;
  paint($('#view'), `<div class="row"><h1>Outbox</h1><span class="gap"></span><label>Status <select data-filter="status">${options([['', 'All'], ...['queued', 'sent', 'delivered', 'failed', 'cancelled'].map((x) => [x, x])], ui.status)}</select></label></div>
    <p class="muted">Everything the engine has sent or is about to send, latest first. Open a row for the text and every delivery attempt.</p>
    ${messages.map((m) => messageRow(m, true)).join('') || '<p class="empty">No messages.</p>'}`);
}

// ---------- Question editor ----------

const OPS = [['is', 'is'], ['is_not', 'is not'], ['includes', 'includes']];
const conditionRow = (c, path) => {
  const q = ui.tree.questions.find((x) => x.id === c.q);
  return `<div class="cond"><select data-path="${path}.q" aria-label="Question">${options(ui.tree.questions.filter((x) => x.type !== 'text').map((x) => [x.id, x.id]), c.q)}</select>
    <select data-path="${path}.op" aria-label="Comparison">${options(q?.type === 'multi' ? [OPS[2]] : OPS.slice(0, 2), c.op)}</select>
    <select data-path="${path}.value" aria-label="Answer">${options((q?.options ?? []).map((o) => [o, o]), c.value)}</select><button data-remove="${path}" aria-label="Remove condition">Remove</button></div>`;
};
const conditions = (list, path, label) => `<div class="conds"><span class="muted">${label}</span>${(list ?? []).map((c, i) => conditionRow(c, `${path}.${i}`)).join('')}<button data-add="condition" data-to="${path}">Add condition</button></div>`;
const field = (label, path, value, attrs = '') => `<label>${label}<input data-path="${path}" value="${esc(value)}" ${attrs}></label>`;

function drawQuestions() {
  const t = ui.tree;
  paint($('#view'), `<div class="row"><h1>Onboarding questions</h1><span class="muted">Version ${ui.config.version} is live${ui.dirty ? '. You have unpublished changes' : ''}</span><span class="gap"></span>
      <button data-act="discard" ${ui.dirty ? '' : 'disabled'}>Discard changes</button><button class="primary" data-act="publish" ${ui.dirty ? '' : 'disabled'}>Publish</button></div>
    <p class="muted">Higher priority is asked first. Students who are part-way through stay on the version they started with.</p>
    <div class="split"><div>
      <h2>Contradiction rules</h2><p class="muted">These win over everything else. Any question or card with the topic is hidden until the condition is known to be false.</p>
      ${t.blocks.map((b, i) => `<div class="card">${conditions(b.if, `blocks.${i}.if`, 'When')}<div class="row">${field('never show topics', `blocks.${i}.topics`, b.topics.join(', '), 'data-kind="list" list="topics"')}<button data-remove="blocks.${i}">Delete rule</button></div></div>`).join('')}
      <button data-add="block">Add rule</button>
      <h2>Questions</h2>${t.questions.map((q, i) => `<details class="card" data-key="q${i}" ${ui.open?.has(`q${i}`) ? 'open' : ''}><summary><b>${esc(q.text) || 'New question'}</b> <span class="muted">${esc(q.id)}${q.topic ? `, topic ${esc(q.topic)}` : ''}, priority ${esc(q.priority)}</span></summary>
        ${field('Question', `questions.${i}.text`, q.text)}<div class="grid">${field('ID', `questions.${i}.id`, q.id)}
        <label>Answer type<select data-path="questions.${i}.type">${options([['single', 'Choose one'], ['multi', 'Choose several'], ['text', 'Free text']], q.type)}</select></label>
        ${field('Topic', `questions.${i}.topic`, q.topic, 'list="topics"')}${field('Priority', `questions.${i}.priority`, q.priority, 'type="number" data-kind="number"')}</div>
        ${q.type === 'text' ? '' : `<label>Options, one per line<textarea data-path="questions.${i}.options" data-kind="lines" rows="${Math.max(2, q.options.length)}">${esc(q.options.join('\n'))}</textarea></label>`}
        ${conditions(q.showIf, `questions.${i}.showIf`, 'Show only if')}
        ${(q.boosts ?? []).map((b, j) => `<div class="boost">${conditions(b.if, `questions.${i}.boosts.${j}.if`, 'Ask sooner when')}${field('Extra priority', `questions.${i}.boosts.${j}.add`, b.add, 'type="number" data-kind="number"')}<button data-remove="questions.${i}.boosts.${j}">Remove boost</button></div>`).join('')}
        <div class="row"><button data-add="boost" data-to="questions.${i}">Add boost</button><button class="danger" data-remove="questions.${i}">Delete question</button></div></details>`).join('')}
      <button data-add="question">Add question</button>
      <h2>Home screen cards</h2>${t.cards.map((c, i) => `<details class="card" data-key="c${i}" ${ui.open?.has(`c${i}`) ? 'open' : ''}><summary><b>${esc(c.title) || 'New card'}</b> <span class="muted">${c.topic ? `topic ${esc(c.topic)}` : 'shown to everyone'}</span></summary>
        ${field('Title', `cards.${i}.title`, c.title)}${field('Text', `cards.${i}.body`, c.body)}${field('Topic', `cards.${i}.topic`, c.topic, 'list="topics"')}${conditions(c.showIf, `cards.${i}.showIf`, 'Show only if')}<button class="danger" data-remove="cards.${i}">Delete card</button></details>`).join('')}
      <button data-add="card">Add card</button>
      <datalist id="topics">${[...new Set([...t.questions, ...t.cards].map((x) => x.topic).filter(Boolean))].map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
    </div><div id="preview" class="sticky"></div></div>`);
  drawPreview();
}

function drawPreview() {
  const p = ui.preview;
  const el = $('#preview');
  if (!p || !el) return;
  const done = Object.entries(p.answers ?? {});
  paint(el, `<div class="card"><div class="row"><h2>Try it</h2><span class="gap"></span><button data-act="restart">Start again</button></div>
    ${p.errors.length ? `<p class="error">Fix before publishing:</p><ul class="plain error">${p.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : `<p class="muted">${p.complete ? `Checked all ${p.paths.toLocaleString('en-IN')} paths through the branching answers.` : `Checked ${p.paths.toLocaleString('en-IN')} sample paths.`}</p>
    ${p.warnings.map((w) => `<p class="muted">${esc(w)}</p>`).join('')}
    ${done.length ? `<ul class="plain">${done.map(([k, v]) => `<li><code>${esc(k)}</code> ${esc([v].flat().join(', '))}</li>`).join('')}</ul>` : ''}
    ${p.question ? `<h3>${esc(p.question.text)}</h3><div class="row">${p.question.type === 'text' ? '<button data-try="sample answer">Answer with sample text</button>' : p.question.options.map((o) => `<button data-try="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : `<h3>Finished. Home screen shows:</h3><ul class="plain">${p.cards.map((c) => `<li>${esc(c.title)}</li>`).join('')}</ul>`}
    <details><summary>Why this question?</summary><ul class="plain">${p.trace.filter((x) => !x.answered).sort((a, b) => b.eligible - a.eligible || b.score - a.score).map((x) => `<li><span class="pill ${x.eligible ? 'ok' : 'muted'}">${x.eligible ? x.score : 'no'}</span> <code>${esc(x.id)}</code> <span class="muted">${esc(x.why)}</span></li>`).join('')}</ul></details>`}</div>`);
}

async function refreshPreview() {
  const run = refreshPreview.run = (refreshPreview.run ?? 0) + 1;
  const result = await call('tree/preview', { tree: ui.tree, answers: ui.answers });
  if (run !== refreshPreview.run) return;
  ui.preview = result;
  if (result.answers) ui.answers = result.answers;
  drawPreview();
}

const resolvePath = (path) => {
  const keys = path.split('.');
  const last = keys.pop();
  return [keys.reduce((o, k) => (o[k] ??= []), ui.tree), last];
};

function editTree(input) {
  const [target, key] = resolvePath(input.dataset.path);
  const kinds = {
    number: (v) => (v === '' ? NaN : Number(v)),
    list: (v) => v.split(',').map((x) => x.trim()).filter(Boolean),
    lines: (v) => v.split('\n').map((x) => x.trim()).filter(Boolean),
  };
  const old = target[key];
  target[key] = (kinds[input.dataset.kind] ?? String)(input.value);
  if (key === 'topic' && !target.topic) delete target.topic;
  if (key === 'q') Object.assign(target, newCondition(target.q));
  if (key === 'id') { // keep rules pointing at a renamed question
    const all = [...ui.tree.blocks, ...ui.tree.cards, ...ui.tree.questions, ...ui.tree.questions.flatMap((q) => q.boosts ?? [])];
    for (const c of all.flatMap((x) => [...(x.if ?? []), ...(x.showIf ?? [])])) if (c.q === old) c.q = target.id;
  }
  treeChanged();
}

const newCondition = (id) => {
  const q = ui.tree.questions.find((x) => x.id === id) ?? ui.tree.questions.find((x) => x.type !== 'text');
  return { q: q?.id, op: q?.type === 'multi' ? 'includes' : 'is', value: q?.options[0] };
};

function treeChanged() {
  ui.dirty = true;
  ui.open = new Set([...document.querySelectorAll('#view details[open][data-key]')].map((d) => d.dataset.key).concat([...(ui.justAdded ? [ui.justAdded] : [])]));
  ui.justAdded = null;
  drawQuestions();
  refreshPreview().catch((e) => toast(e.message, true));
}

function addToTree(kind, to) {
  const t = ui.tree;
  if (kind === 'question') {
    let n = t.questions.length + 1;
    while (t.questions.some((q) => q.id === `question_${n}`)) n++;
    t.questions.push({ id: `question_${n}`, text: 'New question', type: 'single', options: ['Yes', 'No'], priority: 30 });
    ui.justAdded = `q${t.questions.length - 1}`;
  }
  if (kind === 'block') t.blocks.push({ if: [newCondition()], topics: [] });
  if (kind === 'card') { t.cards.push({ title: 'New card', body: '' }); ui.justAdded = `c${t.cards.length - 1}`; }
  if (kind === 'condition') { const [o, k] = resolvePath(to); (o[k] ??= []).push(newCondition()); }
  if (kind === 'boost') { const [o, k] = resolvePath(to); (o[k].boosts ??= []).push({ if: [newCondition()], add: 10 }); }
  treeChanged();
}

// ---------- Templates and settings ----------

function drawTemplates() {
  paint($('#view'), `<h1>Message templates</h1><p class="muted">Words in {{double braces}} are filled in for each student. Changes apply to messages queued from now on.</p>
    ${ui.config.templates.map((t) => `<form class="card" data-form="template" data-key="${t.key}"><code>${t.key}</code><label>Subject<input name="subject" value="${esc(t.subject)}"></label><label>Message<textarea name="body" rows="3">${esc(t.body)}</textarea></label><p class="error" role="alert"></p><button>Save</button></form>`).join('')}`);
}

const routeText = (chains) => chains.map((c) => c.join(' > ')).join(', ');
function drawSettings() {
  const s = ui.config.settings;
  const n = (label, name, value, hint = '') => `<label>${label}${hint ? `<small>${hint}</small>` : ''}<input name="${name}" type="number" step="any" value="${value}" required></label>`;
  const t = (label, name, value) => `<label>${label}<input name="${name}" type="time" value="${value}" required></label>`;
  const x = (label, name, value) => `<label>${label}<input name="${name}" value="${esc(value)}" required></label>`;
  paint($('#view'), `<form data-form="settings" class="settings"><h1>Settings</h1><p class="muted">Changes apply at once, including to students already waiting. All times are IST.</p>
    <fieldset><legend>When messages may go out</legend><div class="grid">${t('Sending starts', 'sendWindow.start', s.sendWindow.start)}${t('Sending stops', 'sendWindow.end', s.sendWindow.end)}</div></fieldset>
    <fieldset><legend>Reminders and escalation</legend><div class="grid">${n('Hours between reminders', 'followup.intervalHours', s.followup.intervalHours)}${n('Reminders before the CRO takes over', 'followup.maxReminders', s.followup.maxReminders)}${n('Hours until the ops lead is told', 'followup.leadEscalationHours', s.followup.leadEscalationHours)}${n('Form link valid for (days)', 'linkExpiryDays', s.linkExpiryDays)}</div></fieldset>
    <fieldset><legend>Channels</legend><p class="muted">Use ">" for "if that fails, try" and a comma for "and also". Example: whatsapp > sms, email.</p><div class="grid">${Object.entries({ parent: 'Parent', student: 'Student', cro: 'CRO', lead: 'Ops lead' }).map(([k, l]) => x(l, `routes.${k}`, routeText(s.routes[k]))).join('')}</div></fieldset>
    <fieldset><legend>Failed sends</legend><div class="grid">${n('Attempts per channel', 'retry.maxAttempts', s.retry.maxAttempts)}${n('First retry after (minutes)', 'retry.backoffMinutes', s.retry.backoffMinutes, 'Doubles each time')}${n('Flag a missing receipt after (minutes)', 'retry.receiptTimeoutMinutes', s.retry.receiptTimeoutMinutes)}</div></fieldset>
    <fieldset><legend>After onboarding</legend><div class="grid">${t('Nudge student if no study log by', 'monitoring.studentNudgeAt', s.monitoring.studentNudgeAt)}${t('Nudge parent if still none by', 'monitoring.parentNudgeAt', s.monitoring.parentNudgeAt)}${n('Inactive days before the CRO steps in', 'monitoring.inactivityDays', s.monitoring.inactivityDays)}${n('Session reminder, hours before', 'monitoring.sessionReminderHours', s.monitoring.sessionReminderHours)}${n('Session counts as missed after (minutes)', 'monitoring.sessionGraceMinutes', s.monitoring.sessionGraceMinutes)}</div></fieldset>
    <fieldset><legend>Ops lead and app</legend><div class="grid">${x('Name', 'lead.name', s.lead.name)}${x('Mobile', 'lead.phone', s.lead.phone)}${x('Email', 'lead.email', s.lead.email)}${x('APK link', 'apkUrl', s.apkUrl)}</div></fieldset>
    <p class="error" role="alert"></p><button class="primary">Save settings</button></form>`);
}

function readSettings(form) {
  const s = structuredClone(ui.config.settings);
  for (const input of form.querySelectorAll('input')) {
    const [a, b] = input.name.split('.');
    let v = input.type === 'number' ? Number(input.value) : input.value.trim();
    if (a === 'routes') v = v.toLowerCase().split(',').map((c) => c.split('>').map((ch) => ch.trim()));
    if (b) s[a][b] = v; else s[a] = v;
  }
  return s;
}

// ---------- Wiring ----------

async function loadConfig() {
  ui.config = await call('config');
  if (!ui.dirty) { ui.tree = structuredClone(ui.config.tree); ui.answers = {}; }
}

const VIEWS = { pipeline: drawPipeline, issues: drawIssues, outbox: drawOutbox, questions: () => { drawQuestions(); return refreshPreview(); }, messages: drawTemplates, settings: drawSettings };

async function refresh() {
  ui.overview = await call('overview');
  drawHeader();
  if (['pipeline', 'issues', 'outbox'].includes(ui.tab)) await VIEWS[ui.tab]();
  if (ui.studentId && !ui.drawerDirty) await drawStudent();
}

const closeDrawer = () => { ui.studentId = null; ui.drawerDirty = false; $('#drawer').hidden = true; };

const ACTIONS = {
  advance: async ({ hours, to }) => { await call('demo/advance', { hours: hours && Number(hours), to }); },
  reset: async () => { await call('demo/reset', {}); ui.dirty = false; closeDrawer(); await loadConfig(); $('#view').lastHtml = null; await VIEWS[ui.tab](); toast('Demo reset to the present'); },
  add: async ({ mode }) => openAddForm(mode),
  close: async () => closeDrawer(),
  pause: async () => { await call(`students/${ui.studentId}/pause`, {}); toast('Automation paused'); },
  resume: async () => { await call(`students/${ui.studentId}/resume`, {}); toast('Automation resumed'); },
  resend: async () => { await call(`students/${ui.studentId}/resend`, {}); toast(ui.overview.quiet ? 'Queued. It goes out when quiet hours end' : 'Step resent'); },
  attend: async ({ id }) => { await call(`students/${ui.studentId}/sessions/${id}/attend`, {}); },
  resolve: async ({ id }) => { await call(`issues/${id}/resolve`, {}); },
  discard: async () => { ui.dirty = false; await loadConfig(); drawQuestions(); await refreshPreview(); },
  restart: async () => { ui.answers = {}; await refreshPreview(); },
  publish: async () => { const r = await call('tree', ui.tree, 'PUT'); ui.dirty = false; await loadConfig(); drawQuestions(); await refreshPreview(); toast(`Version ${r.version} is live`); },
};

document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b || b.form) return;
  const d = b.dataset;
  try {
    if (d.tab) { ui.tab = d.tab; drawHeader(); if (['questions', 'messages', 'settings'].includes(d.tab)) await loadConfig(); await VIEWS[d.tab](); return; }
    if (d.stage) { ui.stage = ui.stage === d.stage ? null : d.stage; drawPipeline(); return; }
    if (d.student) { ui.studentId = Number(d.student); ui.drawerDirty = false; await drawStudent(); return; }
    if (d.add) { addToTree(d.add, d.to); return; }
    if (d.remove) { const [o, k] = resolvePath(d.remove); o.splice(Number(k), 1); treeChanged(); return; }
    if (d.try) { const q = ui.preview.question; ui.answers[q.id] = q.type === 'multi' ? [d.try] : d.try; await refreshPreview(); return; }
    if (d.act) { b.disabled = true; await ACTIONS[d.act](d); await refresh(); }
  } catch (err) { toast(err.message, true); } finally { if (d.act !== 'publish' && d.act !== 'discard') b.disabled = false; }
});

document.addEventListener('input', (e) => { if (e.target.closest('#drawer form')) ui.drawerDirty = true; });
document.addEventListener('change', async (e) => {
  const el = e.target;
  try {
    if (el.dataset.path) editTree(el);
    if (el.dataset.filter) { ui.status = el.value; await drawOutbox(); }
    if (el.dataset.outage) await call('demo/outage', { channels: [...document.querySelectorAll('[data-outage]:checked')].map((x) => x.dataset.outage) });
  } catch (err) { toast(err.message, true); }
});

const FORMS = {
  add: async (form, data) => {
    if (form.dataset.mode === 'payment') {
      const r = await call('demo/payment', data);
      toast(`3 webhooks received: ${r.outcomes.map((o) => o.replaceAll('_', ' ')).join(', ')}`);
    } else {
      const r = await call('students', data);
      toast(r.created ? 'Onboarding started' : 'Already in the pipeline, nothing sent twice');
    }
    closeDrawer();
  },
  contacts: async (form, data) => { await call(`students/${ui.studentId}/contacts`, data); ui.drawerDirty = false; toast('Contacts saved. Use "Resend this step" to try again'); },
  session: async (form, data) => { await call(`students/${ui.studentId}/sessions`, data); ui.drawerDirty = false; toast('Session booked'); },
  template: async (form, data) => { await call(`templates/${form.dataset.key}`, data, 'PUT'); await loadConfig(); toast('Template saved'); },
  settings: async (form) => { await call('settings', readSettings(form), 'PUT'); await loadConfig(); toast('Settings saved'); },
};
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const button = e.submitter ?? $('button', form);
  button.disabled = true;
  $('.error', form).textContent = '';
  try { await FORMS[form.dataset.form](form, Object.fromEntries(new FormData(form))); await refresh(); } catch (err) { $('.error', form).textContent = err.message; } finally { button.disabled = false; }
});

let offline = false;
async function poll() {
  try { await refresh(); offline = false; } catch (err) { if (!offline) toast(`Lost contact with the server: ${err.message}`, true); offline = true; }
  setTimeout(poll, 2000);
}
poll();
