import { $, icon, node } from './dom.js';
import { app } from './state.js';
import { api, context, params, personaMode, profileName, run, setBusy, updateExecutiveActions } from './core.js';
import { loadKnowledge, renderDocuments, renderKnowledge } from './knowledge.js';
import { renderMessages } from './chat.js';
import { openUploadEditor } from './upload.js';
import { openExecutiveForm } from './executives.js';

let conversations = [];
let projects = [];
let navigationVersion = 0;
let refreshId = 0;
export function renderExecutives() {
  $('#executives').replaceChildren(...app.state.executives.map(executive => {
    const option = node('option', '', executive.name);
    option.value = executive.id;
    return option;
  }));
  if (!app.state.executives.length) $('#executives').append(node('option', '', 'No executives'));
  $('#executives').value = app.executiveId || '';
  $('#executives').disabled = app.busy || !app.state.executives.length;
}
async function loadNavigation() {
  const version = ++navigationVersion;
  const selectedProfile = app.profileId;
  const query = new URLSearchParams({ profileId: selectedProfile });
  const [chatList, projectList] = await Promise.all([api(`conversations?${query}`), api(`projects?${query}`)]);
  if (version !== navigationVersion || selectedProfile !== app.profileId) return;
  conversations = chatList;
  projects = projectList;
  if (app.projectId && !projects.some(project => project.id === app.projectId)) app.projectId = undefined;
  if (app.conversationId && !conversations.some(chat => chat.id === app.conversationId && chat.executive_id === app.executiveId && chat.mode === app.mode)) app.conversationId = undefined;
  renderNavigation();
}
function renderNavigation() {
  $('#projects').replaceChildren(...projects.map(project => {
    const button = node('button', `nav-item${project.id === app.projectId ? ' selected' : ''}`);
    button.append(icon('Folder'), node('span', '', project.name));
    button.title = project.name;
    button.setAttribute('aria-pressed', String(project.id === app.projectId));
    button.disabled = app.busy;
    button.addEventListener('click', run(async () => {
      app.projectId = project.id;
      app.conversationId = undefined;
      $('#question').value = '';
      await refresh();
      closeMobileSidebar();
    }));
    return button;
  }));
  const search = $('#chat-search').value.trim().toLowerCase();
  const visible = conversations.filter(chat => (!app.projectId || chat.project_id === app.projectId) && chat.title.toLowerCase().includes(search));
  $('#history-heading').textContent = app.projectId ? 'Project chats' : 'Recent chats';
  $('#all-chats').setAttribute('aria-pressed', String(!app.projectId));
  $('#conversations').replaceChildren(...visible.map(chat => {
    const button = node('button', `nav-item chat-link${chat.id === app.conversationId ? ' selected' : ''}`);
    const executive = app.state.executives.find(item => item.id === chat.executive_id);
    const label = node('span', 'chat-link-label');
    label.append(node('span', 'chat-link-title', chat.title), node('small', '', executive?.name || 'Executive'));
    button.append(label);
    button.title = `${chat.title} · ${executive?.name || 'Executive'}`;
    button.setAttribute('aria-current', chat.id === app.conversationId ? 'page' : 'false');
    button.disabled = app.busy;
    button.addEventListener('click', run(async () => {
      app.conversationId = chat.id;
      app.executiveId = chat.executive_id;
      app.mode = chat.mode;
      app.projectId = chat.project_id || undefined;
      $('#question').value = '';
      renderExecutives();
      await refresh();
      closeMobileSidebar();
    }));
    return button;
  }));
  $('#no-chats').hidden = visible.length > 0;
  $('#no-chats').textContent = search ? 'No matching conversations' : app.projectId ? 'No chats in this project yet' : 'No conversations yet';
  const chat = conversations.find(item => item.id === app.conversationId);
  const project = projects.find(item => item.id === app.projectId);
  $('#conversation-title').textContent = chat?.title || 'New conversation';
  $('#active-project-status').textContent = project?.name || '';
  $('#active-project-status').hidden = !project;
  $('#delete-project').hidden = !project;
  $('#edit-conversation').disabled = app.busy || !chat;
}
export function saveWorkspace() {
  try { localStorage.setItem('ue-workspace', JSON.stringify({ ...context(), projectId: app.projectId })); } catch {}
}
export async function refresh() {
  const version = ++refreshId;
  if (!app.conversationId) app.mode = personaMode();
  await loadNavigation();
  if (version !== refreshId) return;
  saveWorkspace();
  const executive = app.state.executives.find(item => item.id === app.executiveId);
  updateExecutiveActions();
  if (!executive) {
    $('#executive-name').textContent = 'No executives';
    $('#executive-role').textContent = '';
    $('#executive-bio').textContent = '';
    $('#soul-status').textContent = '';
    $('#mode-description').textContent = '';
    $('#scope-help').textContent = '';
    $('#persona-mode').textContent = '';
    $('#upload-destination').textContent = '';
    $('#question').value = '';
    $('#messages').replaceChildren();
    renderDocuments([]);
    return;
  }
  $('#executive-name').textContent = executive.name;
  $('#executive-role').textContent = executive.role;
  $('#executive-bio').textContent = executive.bio;
  $('#open-soul').disabled = app.busy || !app.state.soul;
  $('#open-memory').disabled = app.busy || !app.state.memory;
  $('#soul-status').textContent = '';
  const me = profileName(app.profileId);
  const descriptions = {
    public: 'Evidence: public general knowledge only (earlier conversation). Relevant sources take priority; general LLM knowledge fills gaps.',
    enriched: `Evidence: public general knowledge + concrete knowledge uploaded by ${me}. Relevant sources take priority; general LLM knowledge fills gaps.`,
    twin: `Evidence: public general knowledge + ${me}’s digital twin collection. Relevant sources take priority; general LLM knowledge fills gaps.`,
  };
  $('#persona-mode').textContent = app.mode === 'twin' ? `Your digital twin · logged in as ${me}`
    : app.mode === 'enriched' ? `Public persona + your private knowledge · logged in as ${me}` : `Public persona · logged in as ${me}`;
  $('#mode-description').textContent = descriptions[app.mode];
  $('#scope-help').textContent = 'Where knowledge goes is inferred from who is logged in. Concrete knowledge is only available to the person who uploaded it; uploading to your own executive enriches your digital twin. With AI configured, general non-confidential knowledge is extracted into a public source for everyone.';
  $('#upload-destination').textContent = executive.owner_id === app.profileId
    ? `Logged in as ${me}: this is your own executive, so uploads enrich your digital twin (only you can use the concrete details).`
    : `Logged in as ${me}: concrete details stay private to you. ${executive.name}'s public persona only receives AI-extracted general knowledge.`;
  $('#messages').replaceChildren(node('p', 'hint', 'Loading conversation...'));
  $('#documents').replaceChildren();
  const [documents, messages] = await Promise.all([api(`documents?${params()}`), app.conversationId ? api(`messages?${params()}`) : Promise.resolve([])]);
  if (version !== refreshId) return;
  renderDocuments(documents);
  if ($('#executive-dialog').open && app.executiveEditId === app.executiveId) await loadKnowledge();
  renderMessages(messages);
}
function syncSidebar() {
  const mobile = matchMedia('(max-width: 700px)').matches;
  const open = mobile ? document.body.classList.contains('sidebar-open') : !document.body.classList.contains('sidebar-collapsed');
  $('#sidebar-backdrop').hidden = !mobile || !open;
  $('#toggle-sidebar').setAttribute('aria-expanded', String(open));
  $('#sidebar').inert = !open;
  $('main').inert = mobile && open;
}
function closeMobileSidebar() {
  if (matchMedia('(max-width: 700px)').matches) {
    document.body.classList.remove('sidebar-open');
    syncSidebar();
    $('#toggle-sidebar').focus();
  }
}
export function initWorkspace() {
  $('#toggle-sidebar').addEventListener('click', () => {
    document.body.classList.toggle(matchMedia('(max-width: 700px)').matches ? 'sidebar-open' : 'sidebar-collapsed');
    syncSidebar();
    if (document.body.classList.contains('sidebar-open')) $('#close-sidebar').focus();
  });
  $('#close-sidebar').addEventListener('click', () => {
    document.body.classList.remove('sidebar-open');
    document.body.classList.add('sidebar-collapsed');
    syncSidebar();
    $('#toggle-sidebar').focus();
  });
  $('#sidebar-backdrop').addEventListener('click', closeMobileSidebar);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMobileSidebar(); });
  matchMedia('(max-width: 700px)').addEventListener('change', syncSidebar);
  syncSidebar();
  $('#executive-details').addEventListener('click', run(() => openExecutiveForm(app.executiveId)));
  $('#composer-upload').addEventListener('click', run(async () => { await openExecutiveForm(app.executiveId); openUploadEditor(); }));
  $('#knowledge-search').addEventListener('input', renderKnowledge);
  $('#knowledge-categories').addEventListener('keydown', event => {
    const tabs = [...$('#knowledge-categories').querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(event.target);
    if (index < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].click();
  });
  $('#new-chat').addEventListener('click', run(async () => {
    app.conversationId = undefined;
    $('#question').value = '';
    await refresh();
    closeMobileSidebar();
    $('#question').focus();
  }));
  $('#executives').addEventListener('change', run(async () => {
    app.executiveId = $('#executives').value;
    app.conversationId = undefined;
    $('#question').value = '';
    await refresh();
  }));
  $('#chat-search').addEventListener('input', renderNavigation);
  $('#all-chats').addEventListener('click', run(async () => {
    app.projectId = undefined;
    app.conversationId = undefined;
    await refresh();
  }));
  $('#add-project').addEventListener('click', () => { $('#project-form').reset(); $('#project-dialog').showModal(); });
  $('#project-form').addEventListener('submit', run(async () => {
    if (app.busy) return;
    setBusy(true);
    try {
      const project = await api('projects', 'POST', { profileId: app.profileId, name: $('#project-name').value.trim() });
      app.projectId = project.id;
      app.conversationId = undefined;
      $('#question').value = '';
      $('#project-dialog').close();
      await refresh();
      closeMobileSidebar();
    } finally { setBusy(false); }
  }));
  $('#delete-project').addEventListener('click', run(async () => {
    if (!app.projectId || !confirm('Delete this project? Its conversations will be kept in Recent chats.')) return;
    setBusy(true);
    try {
      await api(`projects/${encodeURIComponent(app.projectId)}?${new URLSearchParams({ profileId: app.profileId })}`, 'DELETE');
      app.projectId = undefined;
      await refresh();
    } finally { setBusy(false); }
  }));
  $('#edit-conversation').addEventListener('click', () => {
    const chat = conversations.find(item => item.id === app.conversationId);
    if (!chat) return;
    $('#conversation-name').value = chat.title;
    $('#conversation-project').replaceChildren(...[{ id: '', name: 'No project' }, ...projects].map(project => {
      const option = node('option', '', project.name);
      option.value = project.id;
      return option;
    }));
    $('#conversation-project').value = chat.project_id || '';
    $('#conversation-dialog').showModal();
  });
  $('#conversation-form').addEventListener('submit', run(async () => {
    if (app.busy || !app.conversationId) return;
    setBusy(true);
    try {
      const chat = await api(`conversations/${encodeURIComponent(app.conversationId)}`, 'PATCH', {
        profileId: app.profileId, title: $('#conversation-name').value.trim(), projectId: $('#conversation-project').value || null,
      });
      app.projectId = chat.project_id || undefined;
      $('#conversation-dialog').close();
      await refresh();
    } finally { setBusy(false); }
  }));
  $('#delete-conversation').addEventListener('click', run(async () => {
    if (!app.conversationId || !confirm('Permanently delete this conversation?')) return;
    setBusy(true);
    try {
      await api(`conversations/${encodeURIComponent(app.conversationId)}?${new URLSearchParams({ profileId: app.profileId })}`, 'DELETE');
      app.conversationId = undefined;
      $('#conversation-dialog').close();
      await refresh();
    } finally { setBusy(false); }
  }));
  $('#sign-out').addEventListener('click', run(async () => {
    const response = await fetch('/auth/logout', { method: 'POST' });
    if (!response.ok) throw new Error('Sign-out failed. Please try again.');
    localStorage.removeItem('ue-workspace');
    location.replace('/login');
  }));
}
