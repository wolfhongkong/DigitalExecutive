import { $, icon, node } from './dom.js';
import { app } from './state.js';
import { api, run, setBusy } from './core.js';
import { refresh } from './workspace.js';
import { openSpeakerReview } from './speakers.js';

let knowledgeDocuments = [];
let knowledgeRefreshId = 0;
const knowledgeTypes = [
  { id: 'mails', label: 'Mails', icon: 'Mail' },
  { id: 'videos', label: 'Videos', icon: 'Video' },
  { id: 'presentations', label: 'Presentations', icon: 'Presentation' },
  { id: 'others', label: 'Others', icon: 'Files' },
];
export async function openSource(id) {
  const source = await api(`documents/${encodeURIComponent(id)}`);
  $('#source-title').textContent = source.title;
  $('#source-content').textContent = source.content;
  $('#source-dialog').showModal();
}
export function renderDocuments(documents) {
  knowledgeDocuments = documents;
  renderKnowledge();
}
export async function loadKnowledge() {
  const version = ++knowledgeRefreshId;
  const id = app.executiveEditId;
  if (!id) return;
  $('#document-count').textContent = 'Loading sources...';
  const collections = await Promise.all(['public', 'enriched', 'twin'].map(collection =>
    api(`documents?${new URLSearchParams({ executiveId: id, profileId: app.profileId, mode: collection })}`)));
  if (version !== knowledgeRefreshId || id !== app.executiveEditId) return;
  const sources = [...new Map(collections.flat().map(document => [document.id, document])).values()]
    .sort((first, second) => second.created_at.localeCompare(first.created_at));
  renderDocuments(sources);
}
export function renderKnowledge() {
  const search = $('#knowledge-search').value.trim().toLowerCase();
  const scoped = knowledgeItems(knowledgeDocuments);
  // Type tabs are toggles: with no tab selected, every source type is listed.
  $('#knowledge-categories').replaceChildren(...knowledgeTypes.map((category, index) => {
    const count = scoped.filter(document => (document.type || 'others') === category.id).length;
    const button = node('button', `knowledge-tab${app.knowledgeCategory === category.id ? ' active' : ''}`);
    button.id = `knowledge-tab-${category.id}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(app.knowledgeCategory === category.id));
    button.setAttribute('aria-controls', 'documents');
    button.tabIndex = app.knowledgeCategory === category.id || (app.knowledgeCategory === 'all' && index === 0) ? 0 : -1;
    button.disabled = app.busy;
    button.append(icon(category.icon), node('span', '', category.label), node('span', 'category-count', String(count)));
    button.addEventListener('click', () => {
      app.knowledgeCategory = app.knowledgeCategory === category.id ? 'all' : category.id;
      renderKnowledge();
      $(`#knowledge-tab-${category.id}`).focus();
    });
    return button;
  }));
  if (app.knowledgeCategory === 'all') $('#documents').removeAttribute('aria-labelledby');
  else $('#documents').setAttribute('aria-labelledby', `knowledge-tab-${app.knowledgeCategory}`);
  const visible = scoped.filter(document => (app.knowledgeCategory === 'all' || (document.type || 'others') === app.knowledgeCategory)
    && document.parts.some(part => `${part.title} ${part.sourceFilename || ''}`.toLowerCase().includes(search)));
  $('#document-count').textContent = `${scoped.length} source${scoped.length === 1 ? '' : 's'}${search ? ` · ${visible.length} matching` : ''}`;
  const groups = knowledgeTypes.filter(category => app.knowledgeCategory === 'all' || category.id === app.knowledgeCategory).map(category => {
    const documents = visible.filter(document => (document.type || 'others') === category.id);
    const section = node('section', 'knowledge-group');
    const heading = node('h4');
    heading.append(icon(category.icon), node('span', '', category.label), node('span', 'category-count', String(documents.length)));
    section.append(heading);
    if (!documents.length) section.append(node('p', 'knowledge-empty', search ? 'No matching sources.' : `No ${category.label.toLowerCase()} yet.`));
    section.append(...documents.map(item => item.type === 'videos' ? renderVideo(item) : renderDocument(item.parts[0])));
    return section;
  });
  $('#documents').replaceChildren(...groups);
}
// All sources derived from one video file (archive, published speech, general knowledge, re-uploads) share one library line.
function knowledgeItems(documents) {
  const items = new Map();
  for (const document of documents) {
    const key = document.type === 'videos' ? `video:${(document.sourceFilename || document.title).toLowerCase()}` : `source:${document.id}`;
    if (!items.has(key)) items.set(key, { type: document.type, parts: [] });
    items.get(key).parts.push(document);
  }
  return [...items.values()];
}
function renderVideo(item) {
  const { parts } = item;
  const filename = parts.find(part => part.sourceFilename)?.sourceFilename || parts[0].title.replace(/^General knowledge: /, '').replace(/(\.(?:mp4|mov|webm|mkv)) - .*$/i, '$1');
  const archive = parts.find(part => part.speakerReview);
  const withOriginal = parts.find(part => part.hasOriginal);
  const details = [];
  if (parts.some(part => part.reviewStatus === 'pending')) details.push('awaiting speaker review');
  if (parts.some(part => !part.speakerReview && !part.derivedFrom)) details.push('assigned speech published');
  if (parts.some(part => part.derivedFrom)) details.push('AI general knowledge');
  const card = node('div', 'document');
  const info = node('div', 'document-info');
  info.append(node('strong', '', filename),
    node('p', '', [...details, `${parts.length} source${parts.length === 1 ? '' : 's'}`,
      `${parts.reduce((sum, part) => sum + part.characters, 0).toLocaleString()} characters`].join(' · ')));
  const actions = node('div', 'document-actions');
  if (archive && app.state.media?.speakerReview) {
    const review = node('button', 'view-source', 'Identify speakers');
    review.disabled = app.busy;
    review.addEventListener('click', run(() => openSpeakerReview(archive.id)));
    actions.append(review);
  }
  if (withOriginal) {
    const original = node('a', 'tool-button view-source');
    original.append(icon('ExternalLink'));
    original.title = 'Open original';
    original.href = `/api/documents/${encodeURIComponent(withOriginal.id)}/original`;
    original.target = '_blank';
    original.rel = 'noopener';
    original.setAttribute('aria-label', `Open original: ${filename}`);
    actions.append(original);
  }
  const view = node('button', 'tool-button view-source');
  view.append(icon('Eye'));
  view.title = `View ${filename}`;
  view.setAttribute('aria-label', view.title);
  view.disabled = app.busy;
  view.addEventListener('click', run(async () => {
    const sources = await Promise.all(parts.map(part => api(`documents/${encodeURIComponent(part.id)}`)));
    $('#source-title').textContent = filename;
    $('#source-content').textContent = sources.map(source => `===== ${source.title} =====\n\n${source.content}`).join('\n\n');
    $('#source-dialog').showModal();
  }));
  const remove = node('button', 'tool-button delete');
  remove.append(icon('Trash2'));
  remove.title = `Delete ${filename}`;
  remove.setAttribute('aria-label', remove.title);
  remove.disabled = app.busy;
  remove.addEventListener('click', run(async () => {
    if (!confirm(`Delete "${filename}" and all ${parts.length} sources derived from it (recording archive, published speech and general knowledge)? Existing chat excerpts remain.`)) return;
    setBusy(true);
    try {
      for (const part of parts) {
        const response = await fetch(`/api/documents/${encodeURIComponent(part.id)}`, { method: 'DELETE' });
        if (!response.ok && response.status !== 404) throw new Error((await response.json()).error || `Delete failed (${response.status}).`);
      }
      await refresh();
    } finally { setBusy(false); }
  }));
  actions.append(view, remove);
  card.append(info, actions);
  return card;
}
function renderDocument(document) {
    const card = node('div', 'document');
    const info = node('div', 'document-info');
    const status = document.reviewStatus === 'pending' ? ' · awaiting speaker review (not indexed)'
      : document.reviewStatus === 'published' ? ' · recording archive (assigned speech published separately)' : '';
    info.append(node('strong', '', document.title));
    if (document.originalFilename && document.originalFilename !== document.title) info.append(node('span', 'source-filename', document.originalFilename));
    info.append(node('p', '', `${document.characters.toLocaleString()} characters${status}`));
    const remove = node('button', 'tool-button delete');
    remove.append(icon('Trash2'));
    remove.title = `Delete ${document.title}`;
    remove.setAttribute('aria-label', remove.title);
    remove.disabled = app.busy;
    remove.addEventListener('click', run(async () => {
      if (!confirm(`Delete "${document.title}"? For a recording review, this also deletes its published speaker sources. Existing chat excerpts remain.`)) return;
      setBusy(true);
      try {
        await api(`documents/${encodeURIComponent(document.id)}`, 'DELETE');
        await refresh();
      } finally { setBusy(false); }
    }));
    const view = node('button', 'tool-button view-source');
    view.append(icon('Eye'));
    view.title = `View ${document.title}`;
    view.disabled = app.busy;
    view.setAttribute('aria-label', `View ${document.title}`);
    view.addEventListener('click', run(() => openSource(document.id)));
    const actions = node('div', 'document-actions');
    if (document.speakerReview && app.state.media?.speakerReview) {
      const review = node('button', 'view-source', 'Identify speakers');
      review.disabled = app.busy;
      review.addEventListener('click', run(() => openSpeakerReview(document.id)));
      actions.append(review);
    }
    if (document.hasOriginal) {
      const original = node('a', 'tool-button view-source');
      original.append(icon('ExternalLink'));
      original.title = 'Open original';
      original.href = `/api/documents/${encodeURIComponent(document.id)}/original`;
      original.target = '_blank';
      original.rel = 'noopener';
      original.setAttribute('aria-label', `Open original: ${document.title}`);
      actions.append(original);
    }
    actions.append(view, remove);
    card.append(info, actions);
    return card;
}
