import { $, node } from './dom.js';
import { api, run } from './core.js';

const SETUP_LABELS = { ok: 'OK', warn: 'Attention', error: 'Problem' };
let setupState;
function renderSetupLight() {
  const status = setupState?.overall;
  $('#setup-light').className = `status-light ${status || ''}`;
  $('#setup-label').textContent = status ? `Setup status: ${SETUP_LABELS[status]}` : 'Setup status';
}
function renderSetup() {
  renderSetupLight();
  if (!setupState?.checks) return;
  const counts = Object.fromEntries(Object.keys(SETUP_LABELS).map(status => [status, setupState.checks.filter(item => item.status === status).length]));
  $('#setup-summary').textContent = `${counts.ok} OK, ${counts.warn} need attention, ${counts.error} problem(s). ${setupState.live ? 'Including live checks' : 'Configuration checks'} at ${new Date(setupState.checkedAt).toLocaleTimeString()}.`;
  $('#setup-checks').replaceChildren(...setupState.checks.map(item => {
    const row = node('li', `setup-check ${item.status}`);
    const light = node('span', `status-light ${item.status}`);
    light.setAttribute('aria-hidden', 'true');
    const body = node('div', 'setup-check-body');
    body.append(node('strong', '', `${item.title} · ${SETUP_LABELS[item.status]}`), node('p', '', item.summary));
    if (item.action) body.append(node('p', 'setup-action', `What to do: ${item.action}`));
    if (item.details.length) {
      const details = node('details');
      details.append(node('summary', '', 'Details'), ...item.details.map(line => node('p', '', line)));
      body.append(details);
    }
    row.append(light, body);
    return row;
  }));
}
export async function refreshSetupStatus(live = false) {
  try {
    setupState = await api('setup', live ? 'POST' : 'GET', live ? {} : undefined);
  } catch (error) {
    setupState = { overall: 'error', checkedAt: new Date().toISOString(), live, checks: [{
      id: 'server', title: 'Server', status: 'error', details: [error.message],
      summary: /not found/i.test(error.message) ? 'The server is running an older version without setup checks.' : `Setup checks failed: ${error.message}`,
      action: 'Stop the server with Ctrl+C, run npm start again, then refresh this page.',
    }] };
  }
  renderSetup();
}
export function initSetup() {
  $('#open-setup').addEventListener('click', run(async () => {
    $('#setup-summary').textContent = 'Checking...';
    $('#setup-dialog').showModal();
    await refreshSetupStatus();
  }));
  $('#setup-refresh').addEventListener('click', run(async () => {
    $('#setup-summary').textContent = 'Checking...';
    await refreshSetupStatus();
  }));
  $('#setup-live').addEventListener('click', run(async () => {
    $('#setup-live').disabled = true;
    $('#setup-summary').textContent = 'Running live checks. Loading the voice libraries can take up to a minute...';
    try { await refreshSetupStatus(true); } finally { $('#setup-live').disabled = false; }
  }));
}
