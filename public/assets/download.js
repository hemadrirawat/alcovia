import { $, api, esc } from './common.js';

const code = location.pathname.split('/').pop();
const { apkUrl, demo } = await api('/api/download');
$('#root').innerHTML = `<p class="brand">Alcovia</p><h1>Get the Alcovia app</h1>
  <ol><li>Download and open the file on the student's phone.</li><li>If Android asks, allow installs from this source.</li><li>Log in with this code:</li></ol>
  <p class="code">${esc(code)}</p>
  <a class="button" href="${esc(apkUrl)}">Download the APK</a>
  ${demo ? `<p class="demo-note">Demo: there is no real APK. <a href="/app#${esc(code)}">Open the simulated student app</a></p>` : ''}`;
