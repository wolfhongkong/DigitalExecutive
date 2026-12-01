import { $, node } from './dom.js';
import { app } from './state.js';
import { api, run, showError } from './core.js';
import { refreshSetupStatus } from './setup.js';
import { openSource } from './knowledge.js';

let companyState;
let companyTranscript = [];
export function renderCompanyButton() {
  const company = app.state?.company;
  $('#company-light').className = `status-light ${company ? (company.filled ? 'ok' : 'warn') : ''}`;
  $('#company-label').textContent = company?.filled ? 'Company profile' : 'Company profile: not set up';
}
function renderCompanyMeta(message = '') {
  const filled = companyState.fields.filter(field => companyState.profile[field.id]?.length).length;
  $('#company-meta').textContent = message || (companyState.updatedAt
    ? `${filled} of ${companyState.fields.length} fields filled. Last saved ${new Date(companyState.updatedAt).toLocaleString()}${companyState.updatedByName ? ` by ${companyState.updatedByName}` : ''}.`
    : 'Not saved yet. Every field is optional; leave unknown fields empty.');
}
function renderCompanyFields(profile) {
  $('#company-fields').replaceChildren(...companyState.fields.map(field => {
    const wrapper = node('div', field.list || field.max > 300 ? 'wide' : '');
    const label = node('label', '', field.list ? `${field.label} (one per line)` : field.label);
    label.htmlFor = `company-${field.id}`;
    const input = node(field.list || field.max > 300 ? 'textarea' : 'input');
    input.id = `company-${field.id}`;
    input.dataset.field = field.id;
    if (field.list) {
      input.rows = 3;
      input.value = (profile[field.id] || []).join('\n');
    } else {
      if (input.tagName === 'TEXTAREA') input.rows = 2;
      input.maxLength = field.max;
      input.value = profile[field.id] || '';
    }
    if (field.placeholder) input.placeholder = field.placeholder;
    wrapper.append(label, input);
    return wrapper;
  }));
}
function readCompanyForm() {
  return Object.fromEntries([...document.querySelectorAll('#company-fields [data-field]')].map(input => {
    const field = companyState.fields.find(item => item.id === input.dataset.field);
    return [field.id, field.list ? input.value.split('\n').map(item => item.trim()).filter(Boolean) : input.value.trim()];
  }).filter(([, value]) => value.length));
}
function renderCompanyInterview(status) {
  const asked = companyTranscript.filter(message => message.role === 'assistant').length;
  const limit = companyState.interview.questionLimit;
  $('#company-transcript').replaceChildren(...companyTranscript.map(message =>
    node('li', message.role, `${message.role === 'assistant' ? 'Interviewer' : 'You'}: ${message.content}`)));
  $('#company-transcript').scrollTop = $('#company-transcript').scrollHeight;
  $('#company-interview-status').textContent = status || (companyTranscript.length
    ? `Question ${asked} of at most ${limit}. Answer it, or draft the profile now.`
    : `Describe your company in a few sentences. The AI asks up to ${limit} follow-up questions, then drafts the profile below for you to review. Nothing is saved until you click Save profile.`);
  $('#company-answer').placeholder = companyTranscript.length ? 'Your answer' : 'What does the company do, for whom, and where does it stand?';
  $('#company-draft').disabled = !companyTranscript.length;
  $('#company-restart').disabled = !companyTranscript.length;
}
async function companyInterviewStep(draftNow) {
  const answer = $('#company-answer').value.trim();
  if (!answer && !draftNow) throw new Error(companyTranscript.length ? 'Write an answer first.' : 'Describe the company first.');
  const messages = answer ? [...companyTranscript, { role: 'user', content: answer }] : [...companyTranscript];
  // Saving or editing while a draft is pending would be overwritten by the arriving draft.
  const locked = ['#company-send', '#company-draft', '#company-restart', '#company-save', '#company-clear', '#company-answer']
    .map(selector => $(selector)).concat([...document.querySelectorAll('#company-fields [data-field]')]);
  for (const element of locked) element.disabled = true;
  renderCompanyInterview(draftNow ? 'Drafting the profile. This can take up to a minute...' : 'Thinking about the next question...');
  try {
    const result = await api('company/interview', 'POST', { profileId: app.profileId, messages, draftNow });
    companyTranscript = messages;
    $('#company-answer').value = '';
    if (result.question) {
      companyTranscript.push({ role: 'assistant', content: result.question });
      renderCompanyInterview();
    } else {
      renderCompanyFields(result.draft);
      renderCompanyInterview('Draft ready below. Review and edit it, then click Save profile. Nothing has been saved yet.');
      renderCompanyMeta('Unsaved draft from the interview.');
      $('#company-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  } finally {
    for (const element of [...locked, ...document.querySelectorAll('#company-fields [data-field]')]) element.disabled = false;
    $('#company-draft').disabled = !companyTranscript.length;
    $('#company-restart').disabled = !companyTranscript.length;
  }
}
async function refreshCompanyIndicator() {
  app.state.company = (await api('state')).company;
  renderCompanyButton();
  refreshSetupStatus().catch(() => {});
}
let wikiPollTimer;
const WIKI_CATEGORY_LABELS = { overview: 'Overview', entity: 'Entity', topic: 'Topic' };
function renderWiki(wiki) {
  const status = wiki.status;
  const busy = ['crawling', 'compiling'].includes(status.state) || status.running;
  const parts = [];
  if (busy || status.state === 'error' || status.message) parts.push(status.message);
  if (status.pages) parts.push(`${status.pages} wiki page(s) from ${status.sources} website page(s)${status.updatedAt ? `, compiled ${new Date(status.updatedAt).toLocaleString()}` : ''}.`);
  if (status.lint?.orphans?.length) parts.push(`${status.lint.orphans.length} page(s) are not linked from any other page.`);
  if (!parts.length) parts.push(companyState.profile.website ? 'No wiki yet. Click Refresh from website to build it.' : 'Enter the company website above and save the profile to build the wiki.');
  $('#wiki-status').textContent = parts.filter(Boolean).join(' ');
  $('#wiki-status').classList.toggle('error-text', status.state === 'error');
  const disabled = busy || !companyState.profile.website || !companyState.interview.enabled;
  $('#wiki-refresh').disabled = disabled;
  $('#wiki-rebuild').disabled = disabled || !status.pages;
  const order = ['overview', 'entity', 'topic'];
  $('#wiki-pages').replaceChildren(...[...wiki.pages].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category) || a.title.localeCompare(b.title)).map(page => {
    const item = node('li');
    const link = node('button', 'link-button', page.title);
    link.type = 'button';
    link.addEventListener('click', run(() => openSource(page.id)));
    item.append(node('span', 'wiki-category', WIKI_CATEGORY_LABELS[page.category] || page.category), link, node('span', 'wiki-summary', page.summary));
    return item;
  }));
  $('#wiki-index').textContent = wiki.index || 'Not created yet.';
  $('#wiki-log').textContent = wiki.log || 'Not created yet.';
  clearTimeout(wikiPollTimer);
  if (busy && $('#company-dialog').open) wikiPollTimer = setTimeout(() => refreshWiki().catch(showError), 3000);
}
async function refreshWiki() {
  renderWiki(await api('company/wiki'));
}
async function startWiki(reset) {
  if (reset && !confirm('Delete the current company wiki and build it again from the website?')) return;
  await api('company/wiki', 'POST', { reset });
  await refreshWiki();
}
export function initCompany() {
  $('#wiki-refresh').addEventListener('click', run(() => startWiki(false)));
  $('#wiki-rebuild').addEventListener('click', run(() => startWiki(true)));
  $('#company-dialog').addEventListener('close', () => clearTimeout(wikiPollTimer));
  $('#open-company').addEventListener('click', run(async () => {
    companyState = await api('company');
    renderCompanyFields(companyState.profile);
    renderCompanyMeta();
    $('#company-interview').hidden = !companyState.interview.enabled;
    renderCompanyInterview();
    $('#company-dialog').showModal();
    await refreshWiki();
  }));
  $('#company-send').addEventListener('click', run(() => companyInterviewStep(false)));
  $('#company-draft').addEventListener('click', run(() => companyInterviewStep(true)));
  $('#company-answer').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('#company-send').click(); }
  });
  $('#company-restart').addEventListener('click', () => {
    companyTranscript = [];
    $('#company-answer').value = '';
    renderCompanyInterview();
  });
  $('#company-form').addEventListener('submit', run(async () => {
    Object.assign(companyState, await api('company', 'PATCH', { profileId: app.profileId, profile: readCompanyForm() }));
    renderCompanyFields(companyState.profile);
    renderCompanyMeta();
    await refreshCompanyIndicator();
    await refreshWiki();
    if (companyState.wiki?.state === 'error') throw new Error(companyState.wiki.message);
  }));
  $('#company-clear').addEventListener('click', run(async () => {
    if (!confirm('Clear the company profile for every executive?')) return;
    Object.assign(companyState, await api(`company?${new URLSearchParams({ profileId: app.profileId })}`, 'DELETE'));
    renderCompanyFields(companyState.profile);
    renderCompanyMeta();
    await refreshCompanyIndicator();
    await refreshWiki();
  }));
}
