import { $ } from './dom.js';
import { app } from './state.js';
import { api, context, run, setBusy } from './core.js';
import { memoryRoute, renderMemoryView } from './memory.js';

let dreamingPollTimer;
let dreamingErrors = [];
function dreamingProgress(jobs, now = Date.now()) {
  const total = jobs.reduce((sum, job) => sum + job.totalBatches, 0);
  const completed = jobs.reduce((sum, job) => sum + job.completedBatches, 0);
  const queued = jobs.some(job => job.phase === 'queued');
  const percent = total ? Math.min(99, Math.floor(completed / total * 100)) : 0;
  let timing;
  if (queued) timing = 'Time estimate pending queued work';
  else if (jobs.every(job => job.phase === 'saving')) timing = 'Finishing: saving memory and soul';
  else if (jobs.some(job => !job.completedBatches || !Number.isFinite(job.startedAt) || !Number.isFinite(job.lastBatchAt))) {
    timing = 'Estimating time after the first text batch';
  } else {
    const durations = new Map();
    for (const job of jobs) {
      const average = (job.lastBatchAt - job.startedAt) / job.completedBatches;
      const remaining = Math.max(0, average * (job.totalBatches - job.completedBatches) - (now - job.lastBatchAt));
      durations.set(job.executiveId, (durations.get(job.executiveId) || 0) + remaining);
    }
    const seconds = Math.ceil(Math.max(...durations.values()) / 1000);
    timing = seconds > 0 ? `Estimated ${seconds >= 60 ? `${Math.ceil(seconds / 60)} min` : `${seconds} sec`} remaining`
      : 'Taking longer than estimated; still processing';
  }
  return { percent, indeterminate: !total || queued, text: `${completed}/${total} text batches processed. ${timing}.` };
}
export function renderDreamingIndicator() {
  $('#dreaming-indicator').hidden = false;
  $('#dreaming-indicator').disabled = app.busy || !app.state?.dreaming?.enabled ||
    !app.state.executives.some(item => item.id === app.executiveId) || app.dreamingJobs.some(job => job.executiveId === app.executiveId);
  $('#dreaming-label').textContent = app.dreamingJobs.length ? 'Currently Dreaming' : 'Not dreaming';
  if (!app.dreamingJobs.length) {
    $('#dreaming-progress').value = 0;
    $('#dreaming-percent').textContent = '';
    const error = dreamingErrors.find(item => item.executiveId === app.executiveId);
    const description = error ? `Dreaming failed for ${error.scope}: ${error.error} Click to retry.`
      : !app.state.dreaming?.status ? 'Restart this server to enable live Dreaming status.'
      : !app.state.dreaming.enabled ? 'Configure an AI provider to enable Dreaming.'
        : 'No information is currently being processed. Click to dream now.';
    $('#dreaming-label').textContent = error ? 'Dreaming failed' : 'Not dreaming';
    $('#dreaming-indicator-text').textContent = description;
    $('#dreaming-indicator').title = description;
    return;
  }
  const progress = dreamingProgress(app.dreamingJobs);
  const bar = $('#dreaming-progress');
  if (progress.indeterminate) bar.removeAttribute('value');
  else bar.value = progress.percent;
  $('#dreaming-percent').textContent = progress.indeterminate ? '' : `${progress.percent}%`;
  const names = [...new Set(app.dreamingJobs.map(job => {
    const name = app.state.executives.find(item => item.id === job.executiveId)?.name || 'Executive';
    return name;
  }))].join(', ');
  const description = `${names}: ${progress.text}`;
  $('#dreaming-indicator-text').textContent = description;
  $('#dreaming-indicator').title = `${description} Estimates cover current Dreaming jobs, not files still waiting to upload. AI request times vary.`;
}
export async function pollDreaming() {
  clearTimeout(dreamingPollTimer);
  let delay = 1000;
  try {
    const result = await api('dreaming');
    app.dreamingJobs = result.jobs;
    dreamingErrors = result.errors || [];
    renderDreamingIndicator();
  } catch (error) {
    renderDreamingIndicator();
    $('#dreaming-indicator').hidden = false;
    $('#dreaming-progress').removeAttribute('value');
    $('#dreaming-percent').textContent = '';
    $('#dreaming-label').textContent = 'Dreaming status unavailable';
    $('#dreaming-indicator-text').textContent = `Dreaming status unavailable: ${error.message}`;
    delay = 5000;
  } finally {
    dreamingPollTimer = setTimeout(pollDreaming, delay);
  }
}
export function dreamingSummary(result) {
  return (result.dreaming || []).map(item => item.status === 'completed'
    ? `Dreaming ${item.scope}: ${item.documents} source(s) indexed in ${item.sourceMonths} dated file(s); ${item.memories} memories and ${item.traits} tone/character observations saved.${!item.memories ? ' No durable memories were extracted; the dated source index is available in Executive memory.' : ''}`
    : item.status === 'no-sources' ? `Dreaming ${item.scope}: no eligible sources to process. Upload documents or publish assigned speech first.`
    : item.status === 'queued' ? `Dreaming ${item.scope} started in the background. You can continue using the application.`
    : item.status === 'failed' ? `Dreaming ${item.scope} failed: ${item.error}`
      : 'Dreaming waits for published speaker assignments.').join(' ');
}
async function triggerDreaming(input, statusSelector) {
  if (app.busy || !app.state?.dreaming?.enabled || app.dreamingJobs.some(job => job.executiveId === input.executiveId)) return;
  setBusy(true);
  $('#dreaming-label').textContent = 'Starting Dreaming';
  $('#dreaming-indicator-text').textContent = 'Starting source processing...';
  $('#dreaming-progress').removeAttribute('value');
  $(statusSelector).textContent = 'Starting Dreaming in the background...';
  try {
    const result = await api(`executives/${encodeURIComponent(input.executiveId)}/dream`, 'POST', input);
    if (statusSelector === '#dream-status') {
      app.memoryState = await api(`${memoryRoute()}?${new URLSearchParams(input)}`);
      renderMemoryView();
    }
    const summary = dreamingSummary(result);
    $(statusSelector).textContent = summary;
    $('#upload-result').textContent = summary;
    $('#upload-result').hidden = false;
  } catch (error) {
    const message = `Dreaming failed: ${error.message}`;
    $(statusSelector).textContent = message;
    $('#upload-result').textContent = message;
    $('#upload-result').hidden = false;
    throw error;
  } finally { setBusy(false); }
}
export function initDreaming() {
  $('#dream-now').addEventListener('click', run(() => triggerDreaming(app.memoryContext, '#dream-status')));
  $('#dreaming-indicator').addEventListener('click', run(() => triggerDreaming(context(), '#soul-status')));
}
