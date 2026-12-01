import { $, icon, node } from './dom.js';
import { app } from './state.js';
import { api, context, readEventStream, run, setBusy } from './core.js';
import { refresh, saveWorkspace } from './workspace.js';
import { openSource } from './knowledge.js';

export function renderMessages(messages) {
  $('#messages').replaceChildren();
  if (!messages.length) {
    const empty = node('div', 'empty');
    const mark = node('span', 'empty-icon');
    mark.append(icon('MessagesSquare'));
    empty.append(mark, node('h2', '', 'What\'s on your mind?'),
      node('p', '', app.state.executives.find(item => item.id === app.executiveId)?.role || ''));
    $('#messages').append(empty);
  }
  for (const message of messages) {
    const card = node('article', `message ${message.role}`);
    const engineLabel = message.engine.endsWith('-general') ? 'GENERAL LLM KNOWLEDGE'
      : message.engine.endsWith('-role-based') ? 'GENERAL ROLE-BASED PERSPECTIVE' : message.engine.toUpperCase();
    card.append(node('div', 'message-label', message.role === 'user' ? 'YOU' : `AI REPRESENTATION · ${engineLabel}`),
      node('div', 'message-text', message.content));
    if (message.sources?.length) {
      const sources = node('div', 'sources');
      const citations = Array.from(message.content.matchAll(/\[(S\d+)(?:\s*@\s*(\d{2,}:\d{2}:\d{2}))?\]/g),
        match => ({ label: match[1], timestamp: match[2] }));
      const citedLabels = new Set(citations.map(citation => citation.label));
      const linkedDocuments = new Set();
      const links = node('div', 'source-links');
      for (const source of message.sources) {
        if (!citedLabels.has(source.label) || !source.documentId || linkedDocuments.has(source.documentId)) continue;
        linkedDocuments.add(source.documentId);
        const citedTimes = [...new Set(citations.filter(citation => citation.label === source.label)
          .map(citation => citation.timestamp).filter(timestamp => source.videoTimestamps?.includes(timestamp)))];
        const sourceTimes = source.video ? (citedTimes.length ? citedTimes : source.videoTimestamps || []) : [];
        const linkText = sourceTimes.length ? `${source.title} · ${sourceTimes.join(', ')}` : source.title;
        const link = node('a', 'source-document-link', linkText);
        link.href = `/api/documents/${encodeURIComponent(source.documentId)}${source.hasOriginal ? '/original' : ''}`;
        link.setAttribute('aria-label', `Open source document: ${linkText}`);
        if (source.hasOriginal) {
          link.target = '_blank';
          link.rel = 'noopener';
        } else {
          link.addEventListener('click', run(() => openSource(source.documentId)));
        }
        links.append(link);
      }
      if (linkedDocuments.size) sources.append(node('strong', '', 'Referenced documents'), links);
      const excerpts = node('details', 'retrieved-excerpts');
      excerpts.append(node('summary', '', 'Retrieved excerpts'));
      for (const source of message.sources) {
        const detail = node('details');
        const timestamps = source.videoTimestamps?.length ? ` · timestamps ${source.videoTimestamps.join(', ')}` : '';
        const origin = source.relatedExecutive ? `view of ${source.relatedExecutive.name} (${source.relatedExecutive.relation})`
          : source.builtin ? 'built-in reference' : source.wiki ? 'company wiki' : source.scope;
        detail.append(node('summary', '', `[${source.label}] ${source.title} · ${origin}${timestamps}`), node('p', '', source.text));
        if (source.documentId) {
          const fullText = node('button', 'view-source', 'View full extracted text');
          fullText.addEventListener('click', run(() => openSource(source.documentId)));
          detail.append(fullText);
        }
        excerpts.append(detail);
      }
      sources.append(excerpts);
      card.append(sources);
    }
    $('#messages').append(card);
  }
  $('#messages').scrollTop = $('#messages').scrollHeight;
}
// Shows the question and a growing answer until the saved exchange (with sources) is re-rendered.
function showStreamingExchange(question) {
  const messages = $('#messages');
  messages.querySelector('.empty')?.remove();
  const asked = node('article', 'message user');
  asked.append(node('div', 'message-label', 'YOU'), node('div', 'message-text', question));
  const card = node('article', 'message assistant streaming');
  const text = node('div', 'message-text');
  card.append(node('div', 'message-label', 'AI REPRESENTATION · WRITING…'), text);
  messages.setAttribute('aria-busy', 'true');
  messages.append(asked, card);
  messages.scrollTop = messages.scrollHeight;
  return {
    append(piece) {
      const following = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 40;
      text.textContent += piece;
      if (following) messages.scrollTop = messages.scrollHeight;
    },
    done() {
      card.classList.remove('streaming');
      messages.removeAttribute('aria-busy');
    },
  };
}
export function initChat() {
  $('#chat-form').addEventListener('submit', run(async () => {
    const question = $('#question').value.trim();
    if (!question || app.busy) return;
    setBusy(true);
    try {
      if (!app.conversationId) {
        const chat = await api('conversations', 'POST', { ...context(), projectId: app.projectId });
        app.conversationId = chat.id;
        saveWorkspace();
      }
      const live = showStreamingExchange(question);
      try {
        const response = await fetch('/api/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...context(), question, stream: true }),
        });
        await readEventStream(response, { delta: event => live.append(event.text) }, 'Chat',
          'The answer was interrupted before it finished. Please ask again.');
      } catch (error) {
        await refresh().catch(() => {});
        throw error;
      } finally { live.done(); }
      $('#question').value = '';
      await refresh();
    } finally { setBusy(false); }
  }));
  $('#question').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!app.busy) $('#chat-form').requestSubmit();
    }
  });
}
