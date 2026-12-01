import { $, node } from './dom.js';
import { app } from './state.js';
import { api, context, run, setBusy } from './core.js';
import { openSource } from './knowledge.js';

let memorySupersedes;
let chatMemoryState;
export function memoryRoute() {
  return `executives/${encodeURIComponent(app.memoryContext.executiveId)}/memory`;
}
function memoryFile() {
  const month = $('#memory-month').value;
  return month === 'index' ? { name: 'memory.md', content: app.memoryState.index }
    : { name: `${month}.md`, content: app.memoryState.months.find(file => file.month === month)?.content || '' };
}
function resetMemoryEditor() {
  memorySupersedes = undefined;
  $('#memory-content').value = '';
  $('#memory-date').value = new Date().toISOString().slice(0, 10);
  $('#memory-status').value = 'inference';
  $('#memory-edit-status').textContent = '';
  $('#memory-cancel-replacement').hidden = true;
}
export function renderMemoryView() {
  const selected = $('#memory-month').value;
  const index = node('option', '', 'memory.md');
  index.value = 'index';
  $('#memory-month').replaceChildren(index, ...app.memoryState.months.map(file => {
    const option = node('option', '', `${file.month}.md`);
    option.value = file.month;
    return option;
  }));
  $('#memory-month').value = app.memoryState.months.some(file => file.month === selected) ? selected : 'index';
  $('#memory-preview').textContent = memoryFile().content;
  $('#memory-count').textContent = `${app.memoryState.entries.filter(entry => !entry.supersededBy).length} active memories. ${app.memoryState.entries.length} total entries in this mode.`;
  $('#memory-entries').replaceChildren(...app.memoryState.entries.map(entry => {
    const row = node('article', 'memory-entry');
    row.append(node('strong', '', `${entry.date} | ${entry.category} | ${entry.supersededBy ? 'superseded' : entry.status === 'inference' ? 'interpretation' : 'user-confirmed'} | ${entry.scope}`),
      node('p', '', entry.content));
    const actions = node('div', 'speaker-tools');
    const source = node('button', 'view-source', `Source: ${entry.sourceTitle}`);
    source.type = 'button';
    source.addEventListener('click', run(() => openSource(entry.sourceId)));
    const replace = node('button', 'view-source', 'Supersede');
    replace.type = 'button';
    replace.dataset.memorySuperseded = String(Boolean(entry.supersededBy));
    replace.disabled = Boolean(entry.supersededBy);
    replace.addEventListener('click', () => {
      memorySupersedes = entry.id;
      $('#memory-source').value = entry.sourceId;
      $('#memory-category').value = entry.category;
      $('#memory-content').value = entry.content;
      $('#memory-date').value = new Date().toISOString().slice(0, 10);
      $('#memory-status').value = 'inference';
      $('#memory-edit-status').textContent = `Replacing the entry dated ${entry.date}.`;
      $('#memory-cancel-replacement').hidden = false;
      $('#memory-editor').open = true;
      $('#memory-content').focus();
    });
    const remove = node('button', 'delete', 'Delete memory');
    remove.type = 'button';
    remove.addEventListener('click', run(async () => {
      if (!confirm('Delete this curated memory? The original source is kept.')) return;
      await api(`${memoryRoute()}/${encodeURIComponent(entry.id)}?${new URLSearchParams(app.memoryContext)}`, 'DELETE');
      app.memoryState = await api(`${memoryRoute()}?${new URLSearchParams(app.memoryContext)}`);
      resetMemoryEditor();
      renderMemoryView();
    }));
    actions.append(source, replace, remove);
    row.append(actions);
    return row;
  }));
  $('#memory-save').disabled = app.busy || !app.memoryDocuments.length;
}
function chatMemoryRoute() {
  return `executives/${encodeURIComponent(app.memoryContext.executiveId)}/chat-memory`;
}
function chatMemoryQuery() {
  const { executiveId, profileId, mode } = app.memoryContext;
  return new URLSearchParams({ executiveId, profileId, mode });
}
const CHAT_MEMORY_LABELS = { decision: 'your decision', commitment: 'your commitment', 'open-question': 'open question', advice: 'executive advice' };
function renderChatMemory(chatMemory) {
  chatMemoryState = chatMemory;
  $('#chat-memory-file').textContent = chatMemory.relationship.content
    ? `Saved in the data directory as ${chatMemory.relationship.path} (generated from the database).` : 'No relationship file yet.';
  $('#chat-memory-download').hidden = !chatMemory.relationship.content;
  const active = chatMemory.entries.filter(entry => !entry.supersededBy).length;
  $('#chat-memory-status').textContent = [
    chatMemory.enabled ? `${active} active, ${chatMemory.entries.length} total.` : 'Conversation memory is off (no AI provider or CHAT_MEMORY=off). Existing entries are not used in chats.',
    chatMemory.pending ? `Remembering ${chatMemory.pending} recent exchange(s)...` : '',
    chatMemory.error || '',
  ].filter(Boolean).join(' ');
  $('#chat-memory-entries').replaceChildren(...chatMemory.entries.map(entry => {
    const row = node('article', 'memory-entry');
    row.append(node('strong', '', `${entry.date} | ${CHAT_MEMORY_LABELS[entry.kind] || entry.kind} | ${entry.topic}${entry.supersededBy ? ' | superseded' : ''}`),
      node('p', '', entry.content), node('p', 'hint', `Quote: "${entry.evidence}" | Chat: ${entry.conversationTitle || 'Earlier conversation'}`));
    const actions = node('div', 'speaker-tools');
    const forget = node('button', 'delete', 'Forget');
    forget.type = 'button';
    forget.addEventListener('click', run(async () => {
      if (!confirm('Forget this conversation memory? The chat itself is kept.')) return;
      await api(`${chatMemoryRoute()}/${encodeURIComponent(entry.id)}?${chatMemoryQuery()}`, 'DELETE');
      renderChatMemory(await api(`${chatMemoryRoute()}?${chatMemoryQuery()}`));
    }));
    actions.append(forget);
    row.append(actions);
    return row;
  }));
}
function downloadMarkdown(name, content) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
  const link = node('a');
  link.href = url;
  link.download = name;
  $('#memory-dialog').append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function initMemory() {
  $('#open-memory').addEventListener('click', run(async () => {
    app.memoryContext = context();
    const [memories, documents, chatMemory] = await Promise.all([
      api(`${memoryRoute()}?${new URLSearchParams(app.memoryContext)}`), api(`documents?${new URLSearchParams(app.memoryContext)}`),
      api(`${chatMemoryRoute()}?${chatMemoryQuery()}`),
    ]);
    app.memoryState = memories;
    renderChatMemory(chatMemory);
    $('#dream-now').disabled = app.busy || !app.state?.dreaming?.enabled;
    $('#dream-status').textContent = app.state?.dreaming?.enabled ? '' : 'Configure an AI provider to enable Dreaming.';
    app.memoryDocuments = documents.filter(document => !document.speakerReview);
    const placeholder = node('option', '', 'Choose a reviewed source');
    placeholder.value = '';
    $('#memory-source').replaceChildren(placeholder, ...app.memoryDocuments.map(document => {
      const option = node('option', '', `${document.title} | ${document.scope}`);
      option.value = document.id;
      return option;
    }));
    $('#memory-title').textContent = `${app.state.executives.find(item => item.id === app.memoryContext.executiveId)?.name} | Executive memory`;
    $('#memory-editor').open = !app.memoryState.entries.length;
    resetMemoryEditor();
    renderMemoryView();
    $('#memory-dialog').showModal();
  }));
  $('#memory-month').addEventListener('change', () => { $('#memory-preview').textContent = memoryFile().content; });
  $('#memory-cancel-replacement').addEventListener('click', resetMemoryEditor);
  $('#memory-form').addEventListener('submit', run(async () => {
    if (app.busy) return;
    setBusy(true);
    try {
      await api(memoryRoute(), 'POST', { ...app.memoryContext, sourceId: $('#memory-source').value,
        category: $('#memory-category').value, status: $('#memory-status').value, date: $('#memory-date').value,
        content: $('#memory-content').value, ...(memorySupersedes ? { supersedes: memorySupersedes } : {}),
      });
      app.memoryState = await api(`${memoryRoute()}?${new URLSearchParams(app.memoryContext)}`);
      resetMemoryEditor();
      renderMemoryView();
      $('#memory-edit-status').textContent = 'Memory saved.';
    } finally { setBusy(false); }
  }));
  $('#memory-download').addEventListener('click', () => {
    const file = memoryFile();
    downloadMarkdown(file.name, file.content);
  });
  $('#chat-memory-download').addEventListener('click', () => {
    if (chatMemoryState?.relationship.content) {
      downloadMarkdown(chatMemoryState.relationship.path.split('/').pop(), chatMemoryState.relationship.content);
    }
  });
}
