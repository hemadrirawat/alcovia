const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);
export const $ = (selector, root = document) => root.querySelector(selector);

export async function api(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Something went wrong'), { status: res.status });
  return data;
}

/** Runs a submit handler with the button locked, and shows any error in the form. */
export function onSubmit(form, handler) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = $('button[type=submit], button:not([type])', form);
    const error = $('.error', form);
    button.disabled = true;
    error.textContent = '';
    try { await handler(new FormData(form, e.submitter)); } catch (err) { error.textContent = err.message; } finally { button.disabled = false; }
  });
}
