import { $, node } from './dom.js';
import { app } from './state.js';
import { api, run, setBusy } from './core.js';
import { dreamingSummary } from './dreaming.js';
import { refresh, renderExecutives } from './workspace.js';

let savedSpeakerAssignments;
let savedVoiceProfiles = [];
let speakerFrameLoading = false;
let speakerFrameWanted;
let speakerPreviewCache = new Map();
let speakerFrameTasks = Promise.resolve();
let speakerPlaybackEnd;
let activeSpeakerSample;
function speakerOptions(value = '') {
  const unknown = node('option', '', 'Unknown / exclude from executive RAG');
  unknown.value = '';
  const recognized = new Map();
  for (const id of app.speakerReview?.voiceSuggestions || []) if (id) recognized.set(id, (recognized.get(id) || 0) + 1);
  const executives = [...app.state.executives].sort((a, b) => (recognized.get(b.id) || 0) - (recognized.get(a.id) || 0));
  return [unknown, ...executives.map(executive => {
    const count = recognized.get(executive.id);
    const option = node('option', '', `${executive.name} - ${executive.role}${count ? ` · voice recognized in ${count} turn(s)` : ''}`);
    option.value = executive.id;
    option.selected = executive.id === value;
    return option;
  })];
}
function renderSpeakerOptions() {
  $('#speaker-bulk').replaceChildren(...speakerOptions($('#speaker-bulk').value));
  for (const select of document.querySelectorAll('.speaker-assignment')) {
    select.replaceChildren(...speakerOptions(app.speakerReview.assignments[Number(select.dataset.index)] || ''));
  }
  renderSpeakerGroups();
}
export function updateSpeakerTracking() {
  const media = app.speakerReview?.hasOriginal && /\.(mp4|mov|webm|mkv|mp3|wav|m4a|ogg|flac|aac)$/i.test(app.speakerReview.originalFilename);
  const detected = app.speakerReview?.segments.some(segment => segment.speakerId);
  $('#speaker-regroup').disabled = app.busy || !app.state.media?.voiceFingerprints?.enabled ||
    (!app.speakerReview?.hasOriginal && !app.speakerReview?.hasVoiceFingerprints);
  $('#speaker-detect').disabled = app.busy || !media || !app.state.media?.speakerTracking || !app.speakerReview?.segments.length;
  $('#speaker-detect').textContent = detected ? 'Re-analyze speaker tracks (AI)' : 'Detect speaker tracks across recording (AI)';
  $('#speaker-track-status').textContent = !media ? 'Tracking requires a retained audio/video original, not just a text export.'
    : !app.state.media?.speakerTracking ? 'Configure Gemini audio input to enable anonymous speaker tracking.'
    : app.speakerReview.trackingError ? app.speakerReview.trackingError
    : detected ? 'Speaker tracks saved. Label a voice card once to assign all its matching turns. Unknown speech stays excluded; no automatic publishing.'
    : 'Analyze speech across the recording using voice characteristics and, for video, time-aligned frames. Match the detected speaker cards to executives yourself; the AI does not infer names.';
}
function renderSpeakerGroups() {
  stopSpeakerSample();
  const groups = new Map();
  app.speakerReview.segments.forEach((segment, index) => {
    const matched = app.speakerReview.voiceSuggestions?.[index];
    const id = matched && matched === app.speakerReview.assignments[index] ? `voice-match-${matched}` : segment.speakerId;
    if (!id) return;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(index);
  });
  const cards = [...groups].map(([id, indices]) => {
    const card = node('section', 'speaker-group');
    const seconds = indices.reduce((total, index) => total + app.speakerReview.segments[index].end - app.speakerReview.segments[index].start, 0);
    const name = id.startsWith('voice-match-')
      ? app.state.executives.find(executive => executive.id === id.slice('voice-match-'.length))?.name || 'Saved voice'
      : id.replace('speaker-', 'Speaker ');
    const title = node('h3', '', `${name} · ${indices.length} turn(s)`);
    card.append(title, node('p', 'hint', `${Math.round(seconds)} seconds of speech across this recording`));
    const recognized = indices.filter(index => app.speakerReview.voiceSuggestions?.[index] &&
      app.speakerReview.voiceSuggestions[index] === app.speakerReview.assignments[index]);
    if (recognized.length) card.append(node('p', 'hint', 'Saved voice match (unverified)'));
    const representatives = [...indices].sort((a, b) =>
      Number(Boolean(app.speakerReview.segments[b].speakerVisual)) - Number(Boolean(app.speakerReview.segments[a].speakerVisual)) ||
      (app.speakerReview.segments[b].end - app.speakerReview.segments[b].start) - (app.speakerReview.segments[a].end - app.speakerReview.segments[a].start));
    let turn = 0;
    const video = /\.(mp4|mov|webm|mkv)$/i.test(app.speakerReview.originalFilename);
    const image = node('img', 'speaker-portrait');
    image.alt = `Video still during ${name}; AI-suggested association requires review`;
    const caption = node('p', 'hint');
    caption.setAttribute('role', 'status');
    const cue = node('p', 'speaker-visual-cue');
    const updateCue = () => {
      const visual = app.speakerReview.segments[representatives[turn]].speakerVisual;
      cue.textContent = visual
        ? `AI visual cue: ${visual.description} (verify against playback)`
        : 'No confident visible-speaker association for this sample. Identify this speaker by listening.';
    };
    updateCue();
    if (video && app.speakerReview.hasOriginal) {
      card.append(cue, image, caption);
      loadSpeakerImage(representatives[turn], image, caption);
    } else {
      card.append(node('p', 'hint', 'Voice sample only — no video still is available.'));
    }
    const values = new Set(indices.map(index => app.speakerReview.assignments[index]));
    const select = node('select', 'speaker-group-assignment');
    select.disabled = app.busy;
    select.setAttribute('aria-label', `Executive for ${id}`);
    select.replaceChildren(...speakerOptions(values.size === 1 ? [...values][0] || '' : ''));
    if (values.size > 1) {
      const mixed = node('option', '', 'Mixed assignments — review or choose to replace all');
      mixed.value = 'mixed';
      mixed.disabled = true;
      mixed.selected = true;
      select.prepend(mixed);
    }
    select.addEventListener('change', () => {
      for (const index of indices) app.speakerReview.assignments[index] = select.value || null;
      renderSpeakerOptions();
      updateSpeakerCount();
    });
    const inspect = node('button', '', 'Listen to voice sample');
    inspect.className = 'speaker-listen';
    inspect.type = 'button';
    inspect.disabled = app.busy || !app.speakerReview.hasOriginal;
    const audio = node('audio', 'speaker-sample');
    audio.controls = true;
    audio.preload = 'none';
    audio.hidden = true;
    const sampleStatus = node('p', 'hint');
    sampleStatus.setAttribute('role', 'status');
    let sampleUrl;
    let sampleController;
    let sampleFailed = false;
    audio.addEventListener('sample-reset', () => {
      sampleController?.abort();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (sampleUrl) URL.revokeObjectURL(sampleUrl);
      sampleUrl = undefined;
      audio.hidden = true;
      inspect.textContent = 'Listen to voice sample';
      sampleStatus.textContent = '';
    });
    audio.addEventListener('play', () => {
      if (activeSpeakerSample && activeSpeakerSample !== audio) activeSpeakerSample.pause();
      $('#speaker-player video')?.pause();
      speakerPlaybackEnd = undefined;
      activeSpeakerSample = audio;
    });
    audio.addEventListener('playing', () => {
      if (audio.hidden) return;
      sampleStatus.textContent = 'Playing voice sample';
      inspect.textContent = 'Pause voice sample';
    });
    audio.addEventListener('pause', () => {
      if (sampleFailed) return;
      inspect.textContent = 'Listen to voice sample';
      if (!audio.hidden && !sampleFailed) sampleStatus.textContent = audio.ended ? 'Sample finished' : 'Sample paused';
    });
    audio.addEventListener('waiting', () => { if (!audio.hidden) sampleStatus.textContent = 'Loading voice sample...'; });
    audio.addEventListener('error', () => {
      sampleFailed = true;
      sampleStatus.className = 'error';
      sampleStatus.textContent = 'Voice sample could not be loaded. Retry, or use recording playback below.';
      inspect.textContent = 'Retry voice sample';
    });
    inspect.addEventListener('click', run(async () => {
      if (!audio.paused) { audio.pause(); return; }
      const review = app.speakerReview;
      const index = representatives[turn % representatives.length];
      const segment = review.segments[index];
      const end = Math.min(segment.end, segment.start + 12);
      sampleFailed = false;
      audio.hidden = false;
      sampleStatus.className = 'hint';
      sampleStatus.textContent = `Loading ${segment.start.toFixed(2)}s - ${end.toFixed(2)}s voice sample...`;
      try {
        if (!audio.getAttribute('src') || audio.error) {
          sampleController?.abort();
          const controller = new AbortController();
          sampleController = controller;
          const response = await fetch(`/api/documents/${encodeURIComponent(review.id)}/voice-sample?${new URLSearchParams({ start: segment.start, end })}`, { signal: controller.signal });
          if (!response.ok) {
            const result = await response.json();
            throw new Error(response.status === 404
              ? 'Voice sample endpoint or recording is unavailable. Restart the server with npm start, refresh, and reopen speaker review.'
              : result.error || `Voice sample request failed (${response.status}).`);
          }
          if (!response.headers.get('content-type')?.startsWith('audio/mpeg')) throw new Error('The server did not return an audio sample. Restart the server and refresh.');
          const blob = await response.blob();
          if (controller.signal.aborted || !audio.isConnected || !$('#speaker-dialog').open || app.speakerReview !== review) return;
          if (sampleUrl) URL.revokeObjectURL(sampleUrl);
          sampleUrl = URL.createObjectURL(blob);
          audio.src = sampleUrl;
        }
        if (audio.ended) audio.currentTime = 0;
        await audio.play();
      }
      catch (error) {
        if (error.name === 'AbortError' && (sampleController?.signal.aborted || !audio.isConnected || audio.hidden || !$('#speaker-dialog').open || app.speakerReview !== review)) return;
        sampleFailed = true;
        inspect.textContent = 'Retry voice sample';
        sampleStatus.className = 'error';
        sampleStatus.textContent = `Voice sample could not play: ${error.message} Use its audio controls to retry.`;
        throw error;
      }
    }));
    const next = node('button', '', 'Try another sample / still');
    next.className = 'speaker-next-sample';
    next.dataset.samples = representatives.length;
    next.type = 'button';
    next.disabled = app.busy || representatives.length < 2;
    next.addEventListener('click', () => {
      turn = (turn + 1) % representatives.length;
      audio.dispatchEvent(new Event('sample-reset'));
      updateCue();
      if (video && app.speakerReview.hasOriginal) loadSpeakerImage(representatives[turn], image, caption);
    });
    const label = node('label', '', 'Connect this speaker to an existing executive');
    label.append(select);
    card.append(inspect, audio, sampleStatus, next, label, node('p', 'hint', 'One selection assigns every matching turn in this recording.'));
    return card;
  });
  const unknown = app.speakerReview.segments.filter((segment, index) => !segment.speakerId && !app.speakerReview.assignments[index]).length;
  const timingIssues = app.speakerReview.segments.filter(segment => segment.speakerIssue).length;
  const notice = node('p', 'hint', groups.size
    ? `${groups.size} distinct speaker group(s) detected. ${unknown} uncertain or untracked turn(s) stay excluded unless corrected in Advanced.${timingIssues ? ` ${timingIssues} transcript entries have timing or analysis issues; see the warnings and Advanced.` : ''}`
    : app.speakerReview.segments.length ? 'No speakers were detected. Use Re-analyze speakers below to analyze the retained recording. If detection still fails, re-import to regenerate speaker-separated timestamps.'
    : 'No speech detected. There are no voice cards to match.');
  const warning = app.speakerReview.trackingError || (!app.state.media?.speakerTracking && !app.state.media?.voiceFingerprints?.enabled && app.speakerReview.segments.length
    ? 'Automatic speaker detection requires Gemini audio input. Configure AI_TRANSCRIPTION_MODE=gemini and a compatible Gemini endpoint, then restart the server and re-analyze this recording.'
    : '');
  const warnings = [...new Set([...(app.speakerReview.warnings || []), ...(warning ? [warning] : [])])];
  const errors = warnings.map(message => node('p', 'error', message));
  for (const error of errors) error.setAttribute('role', 'alert');
  $('#speaker-groups').replaceChildren(...errors, notice, ...cards);
}
function stopSpeakerSample() {
  for (const audio of document.querySelectorAll('.speaker-sample')) audio.dispatchEvent(new Event('sample-reset'));
  activeSpeakerSample = undefined;
}
async function speakerPreviewFrame(review, seconds) {
  const cache = speakerPreviewCache;
  const key = `${review.id}:${seconds}`;
  if (!cache.has(key)) {
    const pending = speakerFrameTasks.then(async () => {
      if (app.speakerReview !== review || !$('#speaker-dialog').open) return null;
      const response = await fetch(`/api/documents/${encodeURIComponent(review.id)}/frame?seconds=${seconds}`);
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || `Frame extraction failed (${response.status}).`);
      }
      const blob = await response.blob();
      if (speakerPreviewCache !== cache) return null;
      return URL.createObjectURL(blob);
    });
    cache.set(key, pending);
    // Keep later frame requests running after an error; each caller displays its own failure.
    speakerFrameTasks = pending.then(() => undefined, () => undefined);
  }
  return cache.get(key);
}
async function loadSpeakerImage(index, image, caption) {
  const review = app.speakerReview;
  const segment = review.segments[index];
  const request = String(index);
  image.dataset.turn = request;
  image.hidden = true;
  caption.textContent = `Loading still during voice sample at ${segment.start.toFixed(2)}s...`;
  try {
    const seconds = segment.speakerVisual?.seconds ?? segment.start + Math.min(1, (segment.end - segment.start) / 2);
    const url = await speakerPreviewFrame(review, seconds);
    if (!url || app.speakerReview !== review || image.dataset.turn !== request) return;
    image.src = url;
    image.hidden = false;
    caption.textContent = `Still at ${seconds.toFixed(2)}s. ${segment.speakerVisual ? 'Selected from the AI speaker analysis; verify the visible person by listening.' : 'Scene context only; the visible person may not be speaking.'}`;
    caption.className = 'hint';
  } catch (error) {
    if (image.dataset.turn !== request) return;
    caption.textContent = `Video still unavailable: ${error.message} You can still identify this voice by listening.`;
    caption.className = 'error';
  }
}
async function showSpeakerMoment(index, play = false) {
  const review = app.speakerReview;
  const segment = review.segments[index];
  const player = $('#speaker-player video');
  if (!player) return;
  player.currentTime = segment.start;
  speakerPlaybackEnd = play ? Math.min(segment.end, segment.start + 12) : undefined;
  if (play) {
    stopSpeakerSample();
    try { await player.play(); }
    catch (error) {
      if (error.name === 'AbortError' && (!$('#speaker-dialog').open || app.speakerReview !== review)) return;
      throw error;
    }
  }
  if (!/\.(mp4|mov|webm|mkv)$/i.test(review.originalFilename)) return;
  const requested = { review, index };
  speakerFrameWanted = requested;
  if (speakerFrameLoading) return;
  speakerFrameLoading = true;
  $('#speaker-frame').hidden = true;
  $('#speaker-frame-status').textContent = `Loading frame at ${segment.start.toFixed(2)}s…`;
  try {
    const url = await speakerPreviewFrame(review, segment.start);
    if (!url) return;
    if (speakerFrameWanted !== requested || app.speakerReview !== review || !$('#speaker-dialog').open) return;
    $('#speaker-frame-image').src = url;
    $('#speaker-frame-caption').textContent = `Turn ${index + 1}, ${segment.start.toFixed(2)}s — visual aid only; the visible person may not be speaking.`;
    $('#speaker-frame').hidden = false;
  } finally {
    speakerFrameLoading = false;
    $('#speaker-frame-status').textContent = '';
    if (speakerFrameWanted && speakerFrameWanted !== requested &&
        speakerFrameWanted.review === app.speakerReview && $('#speaker-dialog').open) {
      await showSpeakerMoment(speakerFrameWanted.index);
    }
  }
}
export function updateSpeakerCount() {
  const assigned = app.speakerReview.assignments.filter(Boolean);
  $('#speaker-count').textContent = `${assigned.length}/${app.speakerReview.segments.length} segments assigned to ${new Set(assigned).size} executive(s). Speech assigned to the uploader's own executive enriches their digital twin; other assigned speech stays private to the uploader, and AI-extracted general knowledge becomes public.`;
  $('#speaker-publish').disabled = app.busy || !assigned.length;
  updateVoiceMemory();
}
export function updateVoiceMemory() {
  $('#speaker-voice-memory-status').textContent = `${savedVoiceProfiles.length} saved voice profile(s), shared by all users.` +
    (savedVoiceProfiles.length ? ` ${savedVoiceProfiles.map(item => item.name).join(', ')}.` : '') +
    (!app.state.media?.voiceFingerprints?.enabled ? ' Voice fingerprinting is disabled; new uploads cannot recognize saved voices.'
      : app.speakerReview.hasVoiceFingerprints ? ' Fingerprint data is available for this recording.' : ' This recording has no voice fingerprints.');
}
async function refreshVoiceMemory() {
  savedVoiceProfiles = await api(`voice-profiles?${new URLSearchParams({ profileId: app.profileId })}`);
  updateVoiceMemory();
}
export async function openSpeakerReview(id) {
  app.speakerReview = await api(`documents/${encodeURIComponent(id)}/speakers`);
  savedSpeakerAssignments = [...app.speakerReview.assignments];
  $('#speaker-expected-speakers').value = app.speakerReview.expectedSpeakers || '';
  $('#speaker-regroup-status').textContent = '';
  await refreshVoiceMemory();
  $('#speaker-title').textContent = `Identify speakers: ${app.speakerReview.title}`;
  $('#speaker-player').replaceChildren();
  $('#speaker-frame').hidden = true;
  $('#speaker-propagate').checked = true;
  $('#speaker-corrections').open = false;
  $('#speaker-playback').open = false;
  $('#speaker-tracking-tools').open = Boolean(app.speakerReview.trackingError) || !app.speakerReview.segments.some(segment => segment.speakerId);
  const playable = app.speakerReview.hasOriginal && /\.(mp4|mov|webm|mkv|mp3|wav|m4a|ogg|flac|aac)$/i.test(app.speakerReview.originalFilename);
  if (playable) {
    const player = node('video');
    player.controls = true;
    player.preload = 'metadata';
    player.src = `/api/documents/${encodeURIComponent(id)}/original`;
    player.addEventListener('timeupdate', () => {
      if (speakerPlaybackEnd !== undefined && player.currentTime >= speakerPlaybackEnd) {
        player.pause();
        speakerPlaybackEnd = undefined;
      }
    });
    $('#speaker-player').append(player);
  } else {
    $('#speaker-player').append(node('p', 'hint', 'No playable original recording available here. Use your local recording to verify times. Extracted meeting analyses can still be assigned.'));
  }
  $('#speaker-segments').replaceChildren(...app.speakerReview.segments.map((segment, index) => {
    const row = node('section', 'speaker-segment');
    const selected = node('input');
    selected.type = 'checkbox';
    selected.className = 'speaker-selected';
    selected.dataset.index = index;
    selected.setAttribute('aria-label', `Select segment ${index + 1}`);
    const seek = node('button', 'speaker-seek', `${segment.start.toFixed(2)}s - ${segment.end.toFixed(2)}s`);
    seek.type = 'button';
    seek.disabled = app.busy || !playable;
    seek.addEventListener('click', run(async () => {
      await showSpeakerMoment(index, true);
    }));
    const assignment = node('select', 'speaker-assignment');
    assignment.disabled = app.busy;
    assignment.dataset.index = index;
    assignment.setAttribute('aria-label', `Speaker for segment ${index + 1}`);
    assignment.addEventListener('change', () => {
      const executive = assignment.value || null;
      if (segment.speakerId && $('#speaker-propagate').checked) {
        app.speakerReview.segments.forEach((other, turn) => {
          if (other.speakerId === segment.speakerId) app.speakerReview.assignments[turn] = executive;
        });
      } else {
        app.speakerReview.assignments[index] = executive;
      }
      renderSpeakerOptions();
      updateSpeakerCount();
    });
    const track = segment.speakerId ? segment.speakerId.replace('speaker-', 'Speaker ') : 'Unknown / not tracked';
    const description = node('p', '', `${track}: ${segment.text}${segment.speakerIssue ? `\n${segment.speakerIssue}` : ''}`);
    const match = app.speakerReview.voiceDiagnostics?.[index];
    if (match) {
      const labels = { 'no-fingerprint': 'No usable voice fingerprint', 'no-references': 'No saved reference from another recording',
        'below-threshold': 'Below identity threshold', ambiguous: 'Competing voice too similar',
        matched: 'Saved voice match (unverified)', 'group-supported': 'Recording-supported voice match (unverified)' };
      const candidate = app.state.executives.find(executive => executive.id === match.candidateId)?.name;
      const scores = Number.isFinite(match.score)
        ? `; ${candidate || 'best candidate'}: ${match.score.toFixed(3)}, threshold: ${match.threshold.toFixed(3)}` +
          (match.competitorScore !== null ? `, competitor: ${match.competitorScore.toFixed(3)}` : '') +
          (Number.isFinite(match.groupScore) ? `, group support: ${match.groupScore.toFixed(3)}` : '') : '';
      description.append(node('span', 'hint', `\nVoice check: ${labels[match.status] || match.status}${scores}`));
    }
    row.append(selected, seek, description, assignment);
    return row;
  }));
  $('#speaker-dialog').showModal();
  renderSpeakerOptions();
  updateSpeakerCount();
  updateSpeakerTracking();
}
export function initSpeakers() {
  $('#speaker-regroup').addEventListener('click', run(async () => {
    if (app.busy) return;
    const id = app.speakerReview.id;
    const expectedSpeakers = $('#speaker-expected-speakers').value ? Number($('#speaker-expected-speakers').value) : null;
    if (expectedSpeakers !== null && (!Number.isInteger(expectedSpeakers) || expectedSpeakers < 1 || expectedSpeakers > 20)) throw new Error('Choose between 1 and 20 speakers, or leave the count empty.');
    setBusy(true);
    $('#speaker-regroup-status').textContent = 'Grouping voice fingerprints across the recording locally...';
    try {
      if (JSON.stringify(savedSpeakerAssignments) !== JSON.stringify(app.speakerReview.assignments)) {
        await api(`documents/${encodeURIComponent(id)}/speakers`, 'POST', {
          draft: true, assignments: app.speakerReview.assignments,
        });
      }
      await api(`documents/${encodeURIComponent(id)}/speaker-groups`, 'POST', { expectedSpeakers });
      $('#speaker-dialog').close();
      await openSpeakerReview(id);
      $('#speaker-regroup-status').textContent = 'Recording-wide groups saved. Existing assignments are preserved for review.';
    } finally { setBusy(false); }
  }));
  $('#speaker-detect').addEventListener('click', run(async () => {
    if (app.busy) return;
    const id = app.speakerReview.id;
    setBusy(true);
    $('#speaker-track-status').textContent = 'Analyzing voice characteristics and available video frames across the recording… Keep this page open. Existing assignments and published knowledge are preserved.';
    try {
      if (JSON.stringify(savedSpeakerAssignments) !== JSON.stringify(app.speakerReview.assignments)) {
        await api(`documents/${encodeURIComponent(id)}/speakers`, 'POST', {
          draft: true, assignments: app.speakerReview.assignments,
        });
      }
      await api(`documents/${encodeURIComponent(id)}/speaker-tracks`, 'POST', {
        expectedSpeakers: $('#speaker-expected-speakers').value ? Number($('#speaker-expected-speakers').value) : null,
      });
      $('#speaker-dialog').close();
      await openSpeakerReview(id);
    } finally { setBusy(false); }
  }));
  $('#speaker-select-all').addEventListener('click', () => {
    for (const box of document.querySelectorAll('.speaker-selected')) box.checked = true;
  });
  $('#speaker-clear-selection').addEventListener('click', () => {
    for (const box of document.querySelectorAll('.speaker-selected')) box.checked = false;
  });
  $('#speaker-apply').addEventListener('click', run(async () => {
    const selected = [...document.querySelectorAll('.speaker-selected:checked')];
    if (!selected.length) throw new Error('Select at least one transcript segment.');
    for (const box of selected) app.speakerReview.assignments[Number(box.dataset.index)] = $('#speaker-bulk').value || null;
    renderSpeakerOptions();
    updateSpeakerCount();
  }));
  $('#speaker-create').addEventListener('click', run(async () => {
    await api('executives', 'POST', {
      name: $('#speaker-new-name').value, role: $('#speaker-new-role').value,
    });
    app.state = await api('state');
    $('#speaker-new-name').value = '';
    $('#speaker-new-role').value = '';
    renderSpeakerOptions();
    renderExecutives();
  }));
  $('#speaker-form').addEventListener('submit', run(async () => {
    if (app.busy) return;
    setBusy(true);
    try {
      const result = await api(`documents/${encodeURIComponent(app.speakerReview.id)}/speakers`, 'POST', {
        assignments: app.speakerReview.assignments,
      });
      $('#speaker-dialog').close();
      $('#upload-result').textContent = `${result.assignedSegments} speech segments published to ${result.generated.length} executive(s). Unknown speech and visuals excluded. ${dreamingSummary(result)}${result.voiceProfileWarning ? ` ${result.voiceProfileWarning}` : ''}`;
      $('#upload-result').hidden = false;
      await refresh();
    } finally { setBusy(false); }
    if (app.speakerQueue.length) await openSpeakerReview(app.speakerQueue.shift());
  }));
  $('#speaker-save').addEventListener('click', run(async () => {
    if (app.busy) return;
    setBusy(true);
    try {
      const saved = await api(`documents/${encodeURIComponent(app.speakerReview.id)}/speakers`, 'POST', {
        draft: true, assignments: app.speakerReview.assignments,
      });
      savedSpeakerAssignments = [...app.speakerReview.assignments];
      app.speakerReview.assignmentsReviewed = true;
      app.speakerReview.hasVoiceFingerprints = (await api(`documents/${encodeURIComponent(app.speakerReview.id)}/speakers`)).hasVoiceFingerprints;
      await refreshVoiceMemory();
      if (saved.voiceProfileWarning) $('#speaker-voice-memory-status').textContent += ` ${saved.voiceProfileWarning}`;
    } finally { setBusy(false); }
    $('#speaker-count').textContent += ' Draft saved. You can close and reopen this review later.';
  }));
  $('#speaker-dialog').addEventListener('close', () => {
    stopSpeakerSample();
    const player = $('#speaker-player video');
    if (player) { player.pause(); player.removeAttribute('src'); player.load(); }
    for (const pending of speakerPreviewCache.values()) pending.then(url => {
      if (url) URL.revokeObjectURL(url);
    }, () => undefined);
    speakerPreviewCache = new Map();
    speakerPlaybackEnd = undefined;
    speakerFrameWanted = undefined;
    $('#speaker-frame-image').removeAttribute('src');
  });
}
