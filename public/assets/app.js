import { $, api, esc, onSubmit } from './common.js';

/** Stands in for the mobile app. It renders whatever the server decides and holds no rules of its own. */
const root = $('#root');
const code = location.hash.slice(1);
const store = {
  get token() { try { return sessionStorage.getItem('token'); } catch { return this.memory; } },
  set token(v) { this.memory = v; try { sessionStorage.setItem('token', v ?? ''); } catch { /* private mode */ } },
};
const call = (path, body) => api(`/api/app/${path}`, { method: body ? 'POST' : 'GET', body, token: store.token });

function showLogin() {
  root.innerHTML = `<p class="brand">Alcovia</p><h1>Log in</h1>
    <form><label>Login code<input name="code" value="${esc(code)}" required autocapitalize="characters" autocomplete="one-time-code"></label>
    <p class="error" role="alert"></p><button>Log in</button></form>`;
  onSubmit($('form'), async (data) => {
    store.token = (await api('/api/app/login', { method: 'POST', body: { code: data.get('code') } })).token;
    render(await call('state'));
  });
}

function render(state, editing = null) {
  if (state.stage === 'active') return showHome(state);
  const { question: q, value } = editing ?? { question: state.question };
  const input = q.type === 'text'
    ? `<textarea name="value" rows="3" maxlength="500" required aria-label="Your answer">${esc(value)}</textarea>`
    : q.options.map((o) => `<label class="option"><input type="${q.type === 'multi' ? 'checkbox' : 'radio'}" name="value" value="${esc(o)}" ${[value].flat().includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('');
  root.innerHTML = `<p class="brand">Alcovia</p><p class="muted">Hi ${esc(state.name)}. ${state.answered.length} answered so far.</p>
    <form><h1>${esc(q.text)}</h1>${input}<p class="error" role="alert"></p><button>Continue</button></form>
    ${state.answered.length ? `<details><summary>Change an earlier answer</summary>${state.answered.map((a, i) => `<button class="link" data-i="${i}">${esc(a.question.text)} <b>${esc([a.value].flat().join(', '))}</b></button>`).join('')}</details>` : ''}`;
  onSubmit($('form'), async (data) => {
    const values = data.getAll('value');
    render(await call('answer', { questionId: q.id, value: q.type === 'multi' ? values : values[0] }));
  });
  for (const b of root.querySelectorAll('[data-i]')) b.onclick = () => render(state, state.answered[b.dataset.i]);
}

function showHome(state) {
  root.innerHTML = `<p class="brand">Alcovia</p><h1>Welcome, ${esc(state.name)}</h1>
    ${state.cards.map((c) => `<section class="card"><h2>${esc(c.title)}</h2><p>${esc(c.body)}</p></section>`).join('')}
    ${state.sessions.map((s) => `<section class="card"><h2>${esc(s.title)}</h2><p>${esc(new Date(s.starts_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }))}</p><button data-join="${s.id}">Join session</button></section>`).join('')}
    <form><label>${state.loggedToday ? 'Today is logged. Update it?' : 'What did you work on today?'}<textarea name="note" rows="2" required></textarea></label><p class="error" role="alert"></p><button>Save study log</button></form>`;
  onSubmit($('form'), async (data) => render(await call('log', { note: data.get('note') })));
  for (const b of root.querySelectorAll('[data-join]')) b.onclick = async () => {
    b.disabled = true;
    try { await call(`sessions/${b.dataset.join}/attend`, {}); } finally { render(await call('state')); }
  };
}

if (code) store.token = null; // a fresh link means a fresh login
try { if (!store.token) showLogin(); else render(await call('state')); } catch { showLogin(); }
