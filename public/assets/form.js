import { $, api, esc, onSubmit } from './common.js';

const token = location.pathname.split('/').pop();
const root = $('#root');

function done(download) {
  root.innerHTML = `<p class="brand">Alcovia</p><h1>Thank you, that's everything</h1>
    <p>We are sending the app link and login code to the mobile numbers you gave us.</p>
    ${download ? `<a class="button" href="${esc(download)}">Get the app now</a>` : ''}`;
}

function expired() {
  root.innerHTML = `<p class="brand">Alcovia</p><h1>This link has expired</h1>
    <p>We can send a fresh one to the phone and email we have on file.</p>
    <form><p class="error" role="alert"></p><button>Send me a new link</button></form>`;
  onSubmit($('form'), async () => {
    await api(`/api/form/${token}/new-link`, { method: 'POST' });
    root.innerHTML = '<p class="brand">Alcovia</p><h1>A new link is on its way</h1><p>Between 8 PM and 8 AM we hold messages until morning.</p>';
  });
}

function open({ studentName, parentName }) {
  root.innerHTML = `<p class="brand">Alcovia</p><h1>Set up ${esc(studentName)}'s account</h1><p>Four quick details and you are done.</p>
    <form>
      <label>Your name<input name="parentName" value="${esc(parentName)}" required autocomplete="name"></label>
      <label>${esc(studentName)}'s grade<select name="grade" required><option value="">Choose</option>${[8, 9, 10, 11, 12].map((g) => `<option>${g}</option>`).join('')}</select></label>
      <label>${esc(studentName)}'s mobile number <small>Optional. Leave empty if they use your phone.</small><input name="studentPhone" type="tel" inputmode="tel"></label>
      <label class="check"><input type="checkbox" name="consent" required> I am the parent or guardian and agree to Alcovia creating this account and sending updates about it.</label>
      <p class="error" role="alert"></p><button>Submit</button>
    </form>`;
  onSubmit($('form'), async (data) => {
    const body = { ...Object.fromEntries(data), consent: data.has('consent') };
    done((await api(`/api/form/${token}`, { method: 'POST', body })).download);
  });
}

try {
  const form = await api(`/api/form/${token}`);
  ({ done: () => done(null), expired, open: () => open(form) })[form.state]();
} catch (err) {
  root.innerHTML = `<p class="brand">Alcovia</p><h1>We can't open this link</h1><p>${esc(err.message)}</p>`;
}
