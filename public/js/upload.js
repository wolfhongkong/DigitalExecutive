import { $, icon, isImageFile, isMediaFile, isVideoFile, knowledgeTitle, node } from './dom.js';
import { app } from './state.js';
import { api, clearError, context, readImportResponse, restartMessage, run, setBusy, updateUploadState } from './core.js';
import { dreamingSummary } from './dreaming.js';
import { refresh } from './workspace.js';
import { openSpeakerReview } from './speakers.js';

let attachmentPreviewUrls = [];
export const participantEditors = new Map();
export function openUploadEditor() {
  $('#upload-editor').hidden = false;
  $('#upload-editor').scrollIntoView({ block: 'nearest' });
  $('#document-content').focus();
}
export function renderSelectedFiles(failed = false) {
  for (const url of attachmentPreviewUrls) URL.revokeObjectURL(url);
  attachmentPreviewUrls = [];
  $('#selected-files').replaceChildren(...app.selectedFiles.map(file => {
    const item = node('li', 'knowledge-attachment');
    if (isImageFile(file)) {
      const preview = node('img', 'knowledge-attachment-preview');
      const url = URL.createObjectURL(file);
      attachmentPreviewUrls.push(url);
      preview.src = url;
      preview.alt = file.name;
      item.append(preview);
    }
    item.append(node('span', '', `${file.name} (${(file.size / 1024).toFixed(1)} KB)${failed ? ' - not imported' : ''}`));
    const remove = node('button', 'tool-button');
    remove.type = 'button';
    remove.title = `Remove ${file.name}`;
    remove.setAttribute('aria-label', remove.title);
    remove.disabled = app.busy;
    remove.append(icon('X'));
    remove.addEventListener('click', run(() => selectFiles(app.selectedFiles.filter(candidate => candidate !== file))));
    item.append(remove);
    return item;
  }));
}
function selectFiles(files) {
  if (!app.state?.documents) throw new Error(restartMessage);
  const candidates = Array.from(files);
  const emailOnly = candidates.every(file => /\.(eml|msg|mbox)$/i.test(file.name));
  const batchLimit = emailOnly ? app.state.documents.emailFiles ?? app.state.documents.files : app.state.documents.files;
  if (candidates.length > batchLimit) {
    throw new Error(`Select at most ${batchLimit} ${emailOnly ? 'email files' : 'files'} per batch.`);
  }
  for (const file of candidates) {
    const extension = `.${file.name.split('.').pop().toLowerCase()}`;
    if (isMediaFile(file) && !app.state.media?.participantLabels) throw new Error(restartMessage);
    if (!isMediaFile(file) && !app.state.documents.extensions.includes(extension)) {
      throw new Error(`Unsupported file: ${file.name}. Use PNG, JPEG, WebP, or a supported document, email, text, video, or audio format. Convert DOC/PPT to DOCX/PPTX.`);
    }
    if (file.name.length > 200) throw new Error(`Filename exceeds 200 characters: ${file.name}`);
    const limit = isMediaFile(file) ? app.state.video.bytes : app.state.documents.bytes;
    if (!file.size || file.size > limit) {
      throw new Error(`${file.name}: file must contain data and be at most ${isMediaFile(file) ? '3 GB' : '25 MB'}.`);
    }
  }
  app.selectedFiles = candidates;
  renderParticipantEditors();
  $('#upload-status').textContent = '';
  $('#analysis-progress').hidden = true;
  $('#upload-details').replaceChildren();
  renderSelectedFiles();
  updateUploadState();
  if (app.selectedFiles.some(isMediaFile)) {
    $('#upload-status').textContent = app.state.video.enabled
      ? 'Recording selected: optionally identify participants below.'
      : app.state.configurationError || 'Recording analysis requires an API key and a transcription endpoint. Configure .env and restart the server.';
  } else if (app.selectedFiles.some(isImageFile)) {
    $('#upload-status').textContent = app.state.images?.enabled
      ? 'Pictures will be sent to the configured AI provider for text extraction and description.'
      : app.state.configurationError || 'Pictures require a configured AI provider and a vision-capable model. Configure the provider or remove the picture to save text only.';
  }
}
export function renderParticipantEditors() {
    for (const [file, editor] of participantEditors) {
      if (!app.selectedFiles.includes(file)) {
        editor.player.pause();
        editor.player.removeAttribute('src');
        editor.player.load();
        URL.revokeObjectURL(editor.url);
        editor.section.remove();
        participantEditors.delete(file);
      }
    }
    for (const file of app.selectedFiles.filter(isMediaFile)) {
      if (participantEditors.has(file)) continue;
      const section = node('details', 'participant-editor');
      section.append(node('summary', '', `Optional preview / manual range labels: ${file.name}`),
        node('p', 'hint', 'You can skip this. With Gemini, voices are separated automatically during analysis and you match each voice card to an executive afterwards. These optional range labels only annotate the archived transcript or sampled scene; they do not replace voice grouping. Use seconds or HH:MM:SS.'));
      const player = node(isVideoFile(file) ? 'video' : 'audio');
      player.controls = true;
      player.preload = 'metadata';
      const url = URL.createObjectURL(file);
      player.src = url;
      const time = node('p', 'hint', 'Current time: 00:00:00');
      player.addEventListener('timeupdate', () => { time.textContent = `Current time: ${player.currentTime.toFixed(1)} seconds`; });
      player.addEventListener('error', () => { time.textContent = 'This browser cannot preview the codec. Use a local player to find timestamps; server decoding may still support this file.'; });
      const speech = node('textarea');
      speech.rows = 3;
      speech.maxLength = 4000;
      speech.placeholder = '00:00:00 | 00:00:10 | Alex Morgan\n00:00:10 | 00:00:20 | Jordan Lee';
      const speechLabel = node('label', '', 'Speaking turns: start | end | person (one turn per line)');
      speechLabel.append(speech);
      section.append(player, time, speechLabel,
        node('p', 'hint', 'Leave unknown or simultaneous speakers unlabeled. A transcript segment crossing a label boundary is marked uncertain, not assigned to a person.'));
      let screen;
      if (isVideoFile(file)) {
        screen = node('textarea');
        screen.rows = 2;
        screen.maxLength = 4000;
        screen.placeholder = '00:00:00 | 00:00:20 | Alex Morgan | left tile, blue shirt';
        const screenLabel = node('label', '', 'On-screen people: start | end | person | location/description');
        screenLabel.append(screen);
        section.append(screenLabel, node('p', 'hint', 'Visual labels apply only at these times and locations. A visible person is not assumed to be speaking.'));
      }
      participantEditors.set(file, { section, player, url, speech, screen });
      $('#participant-editors').append(section);
    }
  }
function participantLabels(file) {
    const editor = participantEditors.get(file);
    const seconds = value => {
      if (!/^(?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?$/.test(value)) throw new Error(`${file.name}: use seconds or HH:MM:SS for participant times.`);
      const parts = value.split(':').map(Number);
      if (parts.length > 1 && parts.slice(1).some(part => part >= 60)) throw new Error(`${file.name}: minutes/seconds must be below 60.`);
      return parts.reduce((total, part) => total * 60 + part, 0);
    };
    const result = [];
    for (const [kind, field] of [['speech', editor.speech], ['screen', editor.screen]]) {
      for (const line of (field?.value || '').split('\n').filter(line => line.trim())) {
        const parts = line.split('|').map(part => part.trim());
        if (parts.length !== (kind === 'speech' ? 3 : 4)) throw new Error(`${file.name}: invalid participant line. Use the displayed start | end | person${kind === 'screen' ? ' | location' : ''} format.`);
        const [start, end, name, cue = ''] = parts;
        result.push({ kind, start: seconds(start), end: seconds(end), name, cue });
      }
    }
    const encoded = JSON.stringify(result);
    if (encoded.length > 6000 || encodeURIComponent(encoded).length > 12000) throw new Error(`${file.name}: participant labels are too large. Use fewer or shorter labels.`);
    return encoded;
  }
function pasteKnowledge(event) {
  if (app.busy) return;
  const clipboard = event.clipboardData;
  const files = Array.from(clipboard?.files || []);
  if (!files.length) return;
  event.preventDefault();
  const attachments = files.map(file => {
    if (!file.type.startsWith('image/')) return file;
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[file.type];
    if (!extension) throw new Error('Paste a PNG, JPEG, or WebP picture.');
    return new File([file], `Pasted picture ${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`, { type: file.type });
  });
  selectFiles([...app.selectedFiles, ...attachments]);
  const text = clipboard.getData('text/plain');
  if (text) {
    const field = $('#document-content');
    if (field.value.length - (field.selectionEnd - field.selectionStart) + text.length > field.maxLength) throw new Error('Pasted text exceeds the 200,000-character limit.');
    field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
  }
}
const uploadDialog = $('#executive-dialog');
const dropZone = $('#drop-zone');
function isFileDrag(event) {
  const transfer = event.dataTransfer;
  if (!transfer) return false;
  return transfer.files.length > 0 ||
    Array.from(transfer.types).includes('Files') ||
    Array.from(transfer.items).some(item => item.kind === 'file');
}
export function initUpload() {
  $('#open-upload').addEventListener('click', openUploadEditor);
  for (const button of document.querySelectorAll('[data-cancel-upload]')) {
    button.addEventListener('click', run(() => {
      if (app.busy) return;
      $('#upload-form').reset();
      app.selectedFiles = [];
      renderParticipantEditors();
      renderSelectedFiles();
      $('#upload-details').replaceChildren();
      $('#upload-status').textContent = '';
      $('#analysis-progress').hidden = true;
      $('#upload-result').hidden = true;
      updateUploadState();
      $('#upload-editor').hidden = true;
      $('#open-upload').focus();
      $('#open-upload').scrollIntoView({ block: 'nearest' });
    }));
  }
  $('#file').addEventListener('change', run(() => {
    try {
      if ($('#file').files.length) selectFiles($('#file').files);
    } finally { updateUploadState(); }
  }));
  $('#clear-files').addEventListener('click', run(() => {
    selectFiles([]);
    $('#file').value = '';
    $('#document-content').focus();
  }));
  $('#document-content').addEventListener('paste', event => {
    if (event.clipboardData?.files.length) void run(pasteKnowledge)(event);
  });
  document.addEventListener('dragenter', event => {
    if (!uploadDialog.open || (!uploadDialog.contains(event.target) && !isFileDrag(event))) return;
    if (isFileDrag(event)) dropZone.classList.add('drag-over');
  });
  document.addEventListener('dragover', event => {
    if (!uploadDialog.open || (!uploadDialog.contains(event.target) && !isFileDrag(event))) return;
    event.preventDefault();
    if (isFileDrag(event)) {
      event.dataTransfer.dropEffect = 'copy';
      dropZone.classList.add('drag-over');
    }
  });
  document.addEventListener('dragleave', event => {
    if (uploadDialog.open && !uploadDialog.contains(event.relatedTarget)) dropZone.classList.remove('drag-over');
  });
  document.addEventListener('drop', event => {
    if (!uploadDialog.open || (!uploadDialog.contains(event.target) && !isFileDrag(event))) return;
    event.preventDefault();
    event.stopPropagation();
    dropZone.classList.remove('drag-over');
    clearError();
    if (app.busy) {
      $('#upload-status').textContent = 'Wait for the current import to finish before adding more files.';
      return;
    }
    const files = Array.from(event.dataTransfer.files);
    $('#upload-editor').hidden = false;
    if (!files.length) {
      const itemFiles = Array.from(event.dataTransfer.items)
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter(Boolean);
      files.push(...itemFiles);
    }
    if (!files.length) {
      $('#upload-status').textContent = 'The drop reached the app, but the browser did not provide a file. Use “Choose files” to select the .eml file instead.';
      return;
    }
    try {
      selectFiles([...app.selectedFiles, ...files]);
    } catch (error) {
      $('#upload-status').textContent = error.message;
    }
  }, true);
  $('#upload-form').addEventListener('submit', run(async () => {
    if (app.busy) return;
    const form = $('#upload-form');
    const input = { ...context(), ...Object.fromEntries(new FormData(form)), title: knowledgeTitle($('#document-content').value) };
    const files = [...app.selectedFiles];
    if (!files.length && !input.content.trim()) throw new Error('Paste text or add an attachment first.');
    const labels = new Map(files.filter(isMediaFile).map(file => [file, participantLabels(file)]));
    setBusy(true);
    $('#profile-save-status').hidden = true;
    $('#upload-result').hidden = true;
    $('#upload-details').replaceChildren();
    $('#analysis-progress').hidden = true;
    try {
      let message = 'Text added to the knowledge library.';
      const notices = [];
      if (files.length) {
        const failures = [];
        for (const [index, file] of files.entries()) {
          const video = isMediaFile(file);
          const image = isImageFile(file);
          $('#analysis-progress').hidden = !video;
          $('#analysis-progress-bar').removeAttribute('value');
          $('#analysis-progress-label').textContent = `${file.name}: uploading recording...`;
          $('#upload-status').textContent = `${index + 1}/${files.length}: ${file.name} - ${video ? 'uploading and analyzing recording; this may take several minutes' : image ? 'extracting image text and description with AI' : 'extracting document text and Dreaming'}... Keep this page open.`;
          const detail = node('li', '', `${file.name}: processing...`);
          $('#upload-details').append(detail);
          try {
            const query = new URLSearchParams({
              executiveId: input.executiveId, profileId: input.profileId,
              title: file.name, filename: file.name,
              ...(video ? { reviewSpeakers: 'true', progress: 'true', expectedSpeakers: $('#voice-speaker-count').value } : {}),
            });
            const response = await fetch(`/api/${video ? 'media' : 'files'}?${query}`, {
              method: 'POST', headers: {
                'Content-Type': 'application/octet-stream',
                ...(video ? { 'X-Participants': encodeURIComponent(labels.get(file)) } : {}),
              }, body: file,
            });
            const result = await readImportResponse(response, progress => {
              const percent = Math.floor(progress.percent);
              $('#analysis-progress-bar').value = percent;
              $('#analysis-progress-label').textContent = `${file.name}: ${percent}% - ${progress.message}`;
            });
            if (video) {
              $('#analysis-progress-bar').value = 100;
              $('#analysis-progress-label').textContent = `${file.name}: 100% - Analysis saved`;
            }
            if (result.needsSpeakerReview) app.speakerQueue.push(result.id);
            const summary = video
              ? `${result.frames} sampled frame(s), ${result.hasAudio ? 'timestamped speech' : 'no audio track'}`
              : `${result.characters.toLocaleString()} extracted characters`;
            const warnings = result.warnings?.length ? ` Notice: ${result.warnings.join(' ')}` : '';
            detail.textContent = `${file.name}: ${result.needsSpeakerReview ? 'analyzed; awaiting speaker review before RAG indexing' : 'imported'} (${summary}). ${dreamingSummary(result)}${warnings}`;
            if (result.dreaming?.some(item => ['completed', 'queued'].includes(item.status))) notices.push(dreamingSummary(result));
            if (warnings) notices.push(`${file.name}:${warnings}`);
          } catch (error) {
            if (video) $('#analysis-progress-label').textContent = `${file.name}: analysis failed - ${error.message}`;
            detail.textContent = `${file.name}: FAILED - ${error.message}`;
            detail.className = 'import-error';
            failures.push(file);
          }
        }
        message = `${files.length - failures.length} of ${files.length} files saved.`;
        if (files.some(isMediaFile)) message += ' Recordings await speaker review before RAG indexing. Use Identify speakers in the library to reopen a review.';
        if (failures.length) {
          app.selectedFiles = failures;
          renderParticipantEditors();
          renderSelectedFiles(true);
          $('#upload-result').textContent = message;
          $('#upload-result').hidden = false;
          await refresh();
          throw new Error(`${failures.length} file(s) failed. See the per-file errors below. Retry imports only the failed files; successful files will not be duplicated.`);
        }
        app.selectedFiles = [];
        renderParticipantEditors();
        renderSelectedFiles();
        updateUploadState();
        $('#upload-result').textContent = message;
        $('#upload-result').hidden = false;
      }
      if (input.content.trim()) {
        $('#upload-status').textContent = 'Saving text...';
        const result = await api('documents', 'POST', input);
        notices.push(dreamingSummary(result));
        if (files.length) message += ' Pasted text was also added as a separate source.';
      }
      form.reset();
      app.selectedFiles = [];
      renderParticipantEditors();
      renderSelectedFiles();
      $('#upload-editor').hidden = true;
      app.knowledgeCategory = 'all';
      $('#knowledge-search').value = '';
      $('#upload-result').textContent = [message, ...notices].join('\n');
      $('#upload-result').hidden = false;
      await refresh();
    } finally {
      $('#upload-status').textContent = '';
      setBusy(false);
    }
    if (app.speakerQueue.length) await openSpeakerReview(app.speakerQueue.shift());
  }));
}
