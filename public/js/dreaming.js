import { $ } from './dom.js';
import { app } from './state.js';
import { api, context, run, setBusy } from './core.js';
import { memoryRoute, renderMemoryView } from './memory.js';

let dreamingPollTimer;
let dreamingErrors = [];
let dreamingRecent = [];
function dreamingProgress(jobs, now = Date.now()) {
  const active = jobs.filter(job => job.phase !== 'queued');
  if (!active.length) {
    return { percent: 0, indeterminate: true, text: 'Waiting to start; time estimate pending queued work.' };
  }
  jobs = active;
  if (jobs.some(job => job.phase === 'extracting')) {
    return { percent: 0, indeterminate: true,
      text: 'Extracting reusable general knowledge. New knowledge will queue another Dreaming run.' };
  }
  const total = jobs.reduce((sum, job) => sum + job.totalBatches, 0);
  const completed = jobs.reduce((sum, job) => sum + job.completedBatches, 0);
  const percent = total ? Math.min(99, Math.floor(completed / total * 100)) : 0;
  let timing;
  if (jobs.every(job => job.phase === 'saving')) timing = 'Finishing: saving memory and soul';
  else if (jobs.every(job => job.phase === 'describing')) timing = 'Writing the shared personality summary with AI; memory is not saved yet';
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
  return { percent, indeterminate: !total, text: `${completed}/${total} text batches processed. ${timing}.` };
}

function dreamingDuration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds < 60 ? `${seconds} sec` : `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
}

function dreamingActivity(jobs, recent, now = Date.now()) {
  function describe(job) {
    const name = job.kind === 'generalize' ? 'General knowledge extraction' : 'Dreaming';
    const prefix = `#${job.id}: ${name}`;
    if (job.phase === 'queued') {
      return `${prefix} - waiting, queue position ${job.queuePosition} for this executive (${dreamingDuration(now - job.queuedAt)} queued).`;
    }
    if (job.finishedAt !== undefined) {
      const time = new Date(job.finishedAt).toLocaleTimeString();
      const duration = dreamingDuration(job.finishedAt - job.startedAt);
      if (job.phase === 'failed') return `${time} ${prefix} - failed after ${duration}: ${job.error}`;
      if (job.outcome === 'no-sources') return `${time} ${prefix} - skipped: no unprocessed sources remain; no AI call.`;
      if (job.outcome === 'generated') return `${time} ${prefix} - generated new public knowledge; a follow-up Dreaming run was queued (${duration}).`;
      if (job.outcome === 'no-new-knowledge') return `${time} ${prefix} - completed; no new general knowledge to add (${duration}).`;
      return `${time} ${prefix} - saved ${job.documents} source(s), ${job.memories} memories, ${job.traits} character observations (${duration}).`;
    }
    const stage = job.phase === 'extracting' ? 'extracting reusable general knowledge with AI'
      : job.phase === 'describing' ? 'writing the shared personality summary with AI; not saved yet'
      : job.phase === 'saving' ? 'saving memory and soul'
      : `reading ${job.documents} source(s), ${job.completedBatches}/${job.totalBatches} text batches processed`;
    const elapsed = dreamingDuration(now - (job.phaseStartedAt ?? job.startedAt));
    const waiting = job.phase === 'organizing' && now - job.lastBatchAt >= 60_000
      ? ` No batch finished in ${dreamingDuration(now - job.lastBatchAt)}; waiting for AI.` : '';
    return `${prefix} - ${stage} (${elapsed} in this stage).${waiting}`;
  }
  return [
    'Current queue (for the selected executive):',
    ...(jobs.length ? jobs.map(describe) : ['No active or queued jobs.']),
    '',
    'Recent results (newest first):',
    ...(recent.length ? recent.map(describe) : ['No recent results recorded for this executive.']),
  ].join('\n');
}

export function renderDreamingIndicator() {
  const jobs = app.dreamingJobs.filter(job => job.executiveId === app.executiveId);
  const recent = dreamingRecent.filter(job => job.executiveId === app.executiveId);
  $('#dreaming-activity').textContent = dreamingActivity(jobs, recent);
  $('#dreaming-indicator').hidden = false;
  $('#dreaming-indicator').disabled = app.busy || !app.state?.dreaming?.enabled ||
    !app.state.executives.some(item => item.id === app.executiveId) || jobs.length > 0;
  $('#dreaming-label').textContent = jobs.length ? 'Currently Dreaming' : 'Not dreaming';
  if (!jobs.length) {
    $('#dreaming-progress').value = 0;
    $('#dreaming-percent').textContent = '';
    const error = dreamingErrors.find(item => item.executiveId === app.executiveId);
    const description = error ? `Dreaming failed for ${error.scope}: ${error.error} Click to retry.`
      : !app.state.dreaming?.status ? 'Restart this server to enable live Dreaming status.'
      : !app.state.dreaming.enabled ? 'Configure an AI provider to enable Dreaming.'
        : 'No information is currently being processed for this executive. Recent results are below. Click to dream now.';
    $('#dreaming-label').textContent = error ? 'Dreaming failed' : 'Not dreaming';
    $('#dreaming-indicator-text').textContent = description;
    $('#dreaming-indicator').title = description;
    return;
  }
  const progress = dreamingProgress(jobs);
  const bar = $('#dreaming-progress');
  if (progress.indeterminate) bar.removeAttribute('value');
  else bar.value = progress.percent;
  $('#dreaming-percent').textContent = progress.indeterminate ? '' : `${progress.percent}% of current run`;
  const name = app.state.executives.find(item => item.id === app.executiveId)?.name || 'Executive';
  const running = jobs.filter(job => job.phase !== 'queued');
  const queued = jobs.length - running.length;
  const elapsed = running.length && Number.isFinite(running[0].phaseStartedAt)
    ? ` Current stage: ${dreamingDuration(Date.now() - running[0].phaseStartedAt)} elapsed.` : '';
  const error = dreamingErrors.find(item => item.executiveId === app.executiveId);
  const description = `${name}: ${progress.text} ${running.length} running, ${queued} waiting.${elapsed}${error ? ` Last failure: ${error.error}` : ''}`;
  $('#dreaming-indicator-text').textContent = description;
  $('#dreaming-indicator').title = `${description} Progress and estimates cover only the current run, not the queue or files still uploading. See processing details for individual jobs. AI request times vary.`;
}
export async function pollDreaming() {
  clearTimeout(dreamingPollTimer);
  let delay = 1000;
  try {
    const result = await api('dreaming');
    app.dreamingJobs = result.jobs;
    dreamingErrors = result.errors || [];
    dreamingRecent = result.recent || [];
    renderDreamingIndicator();
  } catch (error) {
    renderDreamingIndicator();
    $('#dreaming-indicator').hidden = false;
    $('#dreaming-progress').removeAttribute('value');
    $('#dreaming-percent').textContent = '';
    $('#dreaming-label').textContent = 'Dreaming status unavailable';
    $('#dreaming-indicator-text').textContent = `Dreaming status unavailable: ${error.message}`;
    $('#dreaming-activity').textContent = `Live status unavailable: ${error.message}. The queue may still be running; reconnecting automatically.`;
    delay = 5000;
  } finally {
    dreamingPollTimer = setTimeout(pollDreaming, delay);
  }
}
export function dreamingSummary(result) {
  return (result.dreaming || []).map(item => item.status === 'completed'
    ? `Dreaming ${item.scope}: ${item.documents} source(s) indexed in ${item.sourceMonths} dated file(s); ${item.memories} memories and ${item.traits} tone/character observations saved.${!item.memories ? ' No durable memories were extracted; the dated source index is available in Executive memory.' : ''}`
    : item.status === 'no-sources' ? `Dreaming ${item.scope}: no unprocessed sources. Upload documents or publish assigned speech to add sources.`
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
