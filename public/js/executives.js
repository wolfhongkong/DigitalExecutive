import { $, node } from './dom.js';
import { app } from './state.js';
import { api, loadState, profileName, run, setBusy, updateUploadState } from './core.js';
import { loadKnowledge, openSource, renderDocuments } from './knowledge.js';
import { participantEditors, renderParticipantEditors, renderSelectedFiles } from './upload.js';

let soulExecutiveId;
export async function openExecutiveForm(id) {
  const executive = id ? app.state.executives.find(item => item.id === id) : undefined;
  if (id && !executive) throw new Error('Executive no longer exists. Refresh the directory.');
  if (app.executiveEditId !== executive?.id) {
    $('#upload-form').reset();
    app.selectedFiles = [];
    renderParticipantEditors();
    renderSelectedFiles();
    $('#upload-details').replaceChildren();
    $('#upload-result').hidden = true;
    $('#upload-editor').hidden = true;
    updateUploadState();
  }
  app.executiveEditId = executive?.id;
  app.knowledgeCategory = 'all';
  $('#knowledge-search').value = '';
  $('#profile-save-status').hidden = true;
  $('#knowledge-library').hidden = !executive;
  $('#knowledge-unavailable').hidden = Boolean(executive);
  $('#executive-tools').hidden = !executive;
  $('#executive-name').textContent = executive?.name || 'New executive';
  $('#executive-role').textContent = executive?.role || '';
  $('#executive-form').reset();
  $('#executive-form-title').textContent = executive ? 'Profile' : 'Add an executive';
  $('#executive-submit').textContent = executive ? 'Save changes' : 'Create executive';
  $('#executive-create-note').hidden = Boolean(executive);
  $('#delete-executive').hidden = !executive;
  $('#executive-owner-note').textContent = executive
    ? `Only ${profileName(executive.owner_id)} can enrich this digital twin by logging in as themselves.`
    : 'Creating an executive also creates a person you can log in as. Use material you have permission to process.';
  if (executive) {
    $('#new-name').value = executive.name;
    $('#new-role').value = executive.role;
    $('#new-bio').value = executive.bio;
  }
  renderKnowledgeDomains(executive);
  renderDocuments([]);
  if (!$('#executive-dialog').open) $('#executive-dialog').showModal();
  if (executive) await loadKnowledge();
}
function renderKnowledgeDomains(executive) {
  const domains = app.state?.builtinKnowledge?.domains || [];
  $('#knowledge-domains').hidden = !executive || !domains.length;
  if (!executive) return;
  $('#knowledge-domain-options').replaceChildren(...domains.map(domain => {
    const label = node('label', 'domain-option');
    const input = node('input');
    input.type = 'checkbox';
    input.name = 'knowledgeDomains';
    input.value = domain.id;
    input.checked = executive.knowledgeDomains?.includes(domain.id);
    input.addEventListener('change', renderBuiltinDocuments);
    label.append(input, ` ${domain.title} (${domain.documents.length})`);
    return label;
  }));
  renderBuiltinDocuments();
}
function renderBuiltinDocuments() {
  const selected = new Set(new FormData($('#executive-form')).getAll('knowledgeDomains'));
  const documents = (app.state?.builtinKnowledge?.domains || []).filter(domain => selected.has(domain.id)).flatMap(domain => domain.documents);
  $('#builtin-document-list').replaceChildren(...(documents.length ? documents.map(document => {
    const button = node('button', 'view-source', document.title);
    button.type = 'button';
    button.addEventListener('click', run(() => openSource(document.id)));
    return button;
  }) : [node('p', 'hint', 'No built-in knowledge selected. Answers use uploaded sources and general model knowledge only.')]));
}
export function initExecutives() {
  $('#add-executive').addEventListener('click', run(() => openExecutiveForm()));
  for (const button of document.querySelectorAll('.close')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }
  $('#open-soul').addEventListener('click', run(async () => {
    const id = app.executiveId;
    const executive = app.state.executives.find(item => item.id === id);
    const soul = await api(`executives/${encodeURIComponent(id)}/soul`);
    if (id !== app.executiveId) return;
    soulExecutiveId = id;
    $('#soul-title').textContent = `${executive.name} - executive soul`;
    $('#soul-content').value = soul.content;
    $('#soul-content').maxLength = app.state.soul.maxCharacters;
    $('#soul-dialog').showModal();
  }));
  $('#soul-form').addEventListener('submit', run(async () => {
    if (app.busy) return;
    const id = soulExecutiveId;
    setBusy(true);
    try {
      await api(`executives/${encodeURIComponent(id)}/soul`, 'POST', { content: $('#soul-content').value });
      $('#soul-dialog').close();
      if (id === app.executiveId) $('#soul-status').textContent = 'Executive soul saved. Future AI answers will use this style in all modes.';
    } finally { setBusy(false); }
  }));
  $('#executive-dialog').addEventListener('cancel', event => { if (app.busy) event.preventDefault(); });
  $('#executive-form').addEventListener('submit', run(async () => {
    if (app.busy) return;
    const form = $('#executive-form');
    const values = Object.fromEntries(new FormData(form));
    delete values.knowledgeDomains;
    if (app.executiveEditId) values.knowledgeDomains = new FormData(form).getAll('knowledgeDomains');
    $('#upload-result').hidden = true;
    setBusy(true);
    try {
      const executive = app.executiveEditId
        ? await api(`executives/${encodeURIComponent(app.executiveEditId)}`, 'PATCH', values)
        : await api('executives', 'POST', values);
      app.executiveId = executive.id;
      if (!app.executiveEditId) app.conversationId = undefined;
      app.executiveEditId = executive.id;
      $('#executive-form-title').textContent = 'Profile';
      $('#executive-submit').textContent = 'Save changes';
      $('#executive-create-note').hidden = true;
      $('#delete-executive').hidden = false;
      $('#executive-owner-note').textContent = `Only ${values.name} can enrich this digital twin by logging in as themselves.`;
      $('#knowledge-library').hidden = false;
      $('#knowledge-unavailable').hidden = true;
      $('#executive-tools').hidden = false;
      await loadState();
      renderKnowledgeDomains(app.state.executives.find(item => item.id === executive.id));
      $('#profile-save-status').textContent = 'Executive saved.';
      $('#profile-save-status').hidden = false;
    } finally { setBusy(false); }
  }));
  $('#delete-executive').addEventListener('click', run(async () => {
    if (app.busy || !app.executiveEditId) return;
    const executive = app.state.executives.find(item => item.id === app.executiveEditId);
    if (!confirm(`Delete "${executive.name}"? This permanently removes this executive's sources, conversation history, soul, memory files, and saved voice identity. Other executives' published speech and shared recordings are kept.`)) return;
    setBusy(true);
    try {
      await api(`executives/${encodeURIComponent(app.executiveEditId)}`, 'DELETE');
      $('#executive-dialog').close();
      app.executiveEditId = undefined;
      app.memoryContext = undefined;
      app.memoryState = undefined;
      app.speakerReview = undefined;
      app.speakerQueue = [];
      app.selectedFiles = [];
      participantEditors.clear();
      await loadState();
    } finally { setBusy(false); }
  }));
}
