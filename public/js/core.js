import { $, icon, isImageFile, isMediaFile, node } from './dom.js';
import { app } from './state.js';
import { refreshSetupStatus } from './setup.js';
import { renderCompanyButton } from './company.js';
import { refresh, renderExecutives } from './workspace.js';
import { updateSpeakerCount, updateSpeakerTracking, updateVoiceMemory } from './speakers.js';

export const restartMessage = 'The server is running an older version. Stop it with Ctrl+C, run npm start again, then refresh this page to enable file uploads.';
export function showError(error) {
  $('#error').textContent = error.message;
  $('#error').hidden = false;
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    let message = dialog.querySelector('.error');
    if (!message) {
      message = node('p', 'error');
      message.setAttribute('role', 'alert');
      (dialog.querySelector('.management-notices') || dialog.querySelector('form') || dialog).append(message);
    }
    message.textContent = error.message;
  }
}
export function clearError() {
  $('#error').hidden = true;
  for (const message of document.querySelectorAll('dialog .error')) message.remove();
}
export async function api(path, method = 'GET', body) {
  const response = await fetch(`/api/${path}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 401) {
    location.replace('/login');
    throw new Error('Your session has ended. Please sign in again.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}
export function context() { return { executiveId: app.executiveId, profileId: app.profileId, mode: app.mode, ...(app.conversationId ? { conversationId: app.conversationId } : {}) }; }
export function personaMode(id = app.executiveId) {
  return app.state?.executives.find(executive => executive.id === id)?.owner_id === app.profileId ? 'twin' : 'enriched';
}
// Without real login (AUTH=off) everyone keeps the full sandbox controls.
function isAdmin() { return !app.state?.auth?.enabled || Boolean(app.state.auth.account?.isAdmin); }
export function profileName(id) { return app.state?.profiles.find(profile => profile.id === id)?.name || 'Unknown person'; }
export const PROVIDER_LABELS = { bosch: 'Bosch SSO', google: 'Google', microsoft: 'Microsoft', apple: 'Apple', facebook: 'Facebook', password: 'Email and password' };
function renderLogin() {
  const account = app.state.auth?.enabled ? app.state.auth.account : null;
  $('#simulated-login').hidden = Boolean(account);
  $('#account-box').hidden = !account;
  if (account) {
    $('#account-name').textContent = profileName(account.profileId);
    $('#account-detail').textContent = [account.email, account.profileName !== account.name ? `account: ${account.name}` : '']
      .filter(Boolean).join(' · ');
    $('#open-users').hidden = !account.isAdmin;
    return;
  }
  $('#login-profile').replaceChildren(...app.state.profiles.map(profile => {
    const option = node('option', '', profile.name);
    option.value = profile.id;
    return option;
  }));
  $('#login-profile').value = app.profileId;
  $('#login-profile').disabled = app.busy;
}
export async function readImportResponse(response, onProgress) {
  return readEventStream(response, { progress: onProgress }, 'Import',
    'Analysis connection ended before completion. Check the library before retrying.');
}
export async function readEventStream(response, handlers, label, endedMessage) {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `${label} failed (${response.status}).`);
    return result;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let result;
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += value || '';
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const event = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (event.type === 'error') throw new Error(event.error);
        if (event.type === 'result') result = event.result;
        else if (handlers[event.type]) handlers[event.type](event);
        else throw new Error(`Unrecognized ${label.toLowerCase()} response.`);
      }
      if (done) break;
    }
    if (pending.trim() || !result) throw new Error(endedMessage);
    return result;
  } finally { reader.releaseLock(); }
}
export function params() { return new URLSearchParams(context()).toString(); }
export function run(action) {
  return async event => {
    event?.preventDefault();
    clearError();
    try { await action(event); } catch (error) { showError(error); }
  };
}
export function setBusy(value) {
  app.busy = value;
  for (const element of document.querySelectorAll('button, select, input, textarea')) {
    element.disabled = value;
  }
  $('#send').replaceChildren(icon(value ? 'LoaderCircle' : 'ArrowUp'));
  $('#send').classList.toggle('is-loading', value);
  $('#send').setAttribute('aria-label', value ? 'Working' : 'Send message');
  updateUploadState();
  $('#open-memory').disabled = value || !app.state?.memory;
  $('#dream-now').disabled = value || !app.state?.dreaming?.enabled;
  if (app.memoryContext) {
    $('#memory-save').disabled = value || !app.memoryDocuments.length;
    for (const button of document.querySelectorAll('[data-memory-superseded]')) {
      button.disabled = value || button.dataset.memorySuperseded === 'true';
    }
  }
  if (app.speakerReview) {
    updateSpeakerCount();
    for (const seek of document.querySelectorAll('.speaker-seek')) seek.disabled = value || !$('#speaker-player video');
    for (const next of document.querySelectorAll('.speaker-next-sample')) next.disabled = value || Number(next.dataset.samples) < 2;
    for (const listen of document.querySelectorAll('.speaker-listen')) listen.disabled = value || !app.speakerReview.hasOriginal;
    updateSpeakerTracking();
    updateVoiceMemory();
  }
  updateExecutiveActions();
}
export function updateExecutiveActions() {
  const available = app.state?.executives.some(executive => executive.id === app.executiveId);
  $('#open-soul').disabled = app.busy || !available || !app.state?.soul;
  $('#open-memory').disabled = app.busy || !available || !app.state?.memory;
  $('#dreaming-indicator').disabled = app.busy || !available || !app.state?.dreaming?.enabled ||
    app.dreamingJobs.some(job => job.executiveId === app.executiveId);
  $('#open-upload').disabled = app.busy || !available;
  $('#composer-upload').disabled = app.busy || !available;
  $('#executive-details').disabled = app.busy || !available;
  $('#open-org-chart').disabled = app.busy || !app.state?.executives.length;
  $('#new-chat').disabled = app.busy || !available;
  $('#edit-conversation').disabled = app.busy || !app.conversationId;
  $('#send').disabled = app.busy || !available;
  $('#question').disabled = app.busy || !available;
  $('#login-profile').disabled = app.busy;
}
export function updateUploadState() {
  const transfer = new DataTransfer();
  for (const file of app.selectedFiles) transfer.items.add(file);
  $('#file').files = transfer.files;
  const hasFiles = app.selectedFiles.length > 0;
  const hasVideo = app.selectedFiles.some(isMediaFile);
  $('#file').disabled = app.busy || !app.state?.documents;
  $('#clear-files').hidden = !hasFiles;
  $('#document-content').required = !hasFiles;
  $('#video-info-group').hidden = !hasVideo;
  $('#upload-submit').textContent = hasFiles
    ? `Import ${app.selectedFiles.length} attachment${app.selectedFiles.length === 1 ? '' : 's'}${hasVideo ? ' and analyze recording' : ''}`
    : 'Add to knowledge library';
  $('#upload-submit').disabled = app.busy || !app.state?.executives.some(executive => executive.id === app.executiveId) || (hasVideo && !app.state?.video.enabled)
    || (app.selectedFiles.some(isImageFile) && !app.state?.images?.enabled);
}
export async function loadState() {
  app.state = await api('state');
  $('#file').accept = [
    ...app.state.documents.extensions,
    ...app.state.media.audioExtensions,
    '.mp4', '.mov', '.webm', '.mkv',
  ].join(',');
  if (app.state.auth?.enabled) app.profileId = app.state.auth.account.profileId;
  else if (!app.state.profiles.some(profile => profile.id === app.profileId)) app.profileId = app.state.profiles[0].id;
  if (!app.state.executives.some(executive => executive.id === app.executiveId)) app.executiveId = app.state.executives[0]?.id;
  renderLogin();
  $('#engine').textContent = app.state.aiConfigured ? 'AI + RETRIEVAL' : 'SOURCE PREVIEW';
  $('#provider-notice').textContent = app.state.aiConfigured
    ? ''
    : app.state.configurationError || 'No API key configured. Chat will show retrieved source excerpts, not generated AI answers.';
  $('#recording-provider').textContent = app.state.providerName || 'the configured AI provider';
  updateUploadState();
  if (!app.state.documents) showError(new Error(restartMessage));
  if (app.state.configurationError) showError(new Error(app.state.configurationError));
  renderExecutives();
  $('#open-company').hidden = !isAdmin();
  $('#open-setup').hidden = !isAdmin();
  if (isAdmin()) {
    renderCompanyButton();
    refreshSetupStatus().catch(() => {});
  }
  await refresh();
}
export function initCore() {
  lucide.createIcons({ attrs: { 'aria-hidden': 'true' } });
}
