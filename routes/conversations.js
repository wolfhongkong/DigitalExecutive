import { text } from '../lib/input.js';
import { answerQuestion } from '../lib/chat.js';
import { rememberableEngine, CHAT_MEMORY_PROMPT_LIMIT } from '../lib/chat-memory.js';

export function conversationRoutes(app) {
  const { store, promptCache } = app;

  async function chat({ input, stream }) {
    const executive = { ...store.context(input) };
    executive.relationships = store.relationshipSummary(executive.id);
    const question = text(input.question, 'Question', 4000);
    const semantic = await app.semanticQuery(input, question, store.reportingContexts(input).map(item => item.input));
    const sources = [...store.retrieve(input, question, semantic), ...store.reportingViews(input, question, semantic)]
      .map((source, index) => ({ ...source, label: `S${index + 1}` }));
    const { usage, ...answer } = await answerQuestion({
      executive, soul: store.effectiveSoul(executive.id, input).content,
      question, sources, history: store.history(input),
      pastMemories: app.chatMemoryActive() ? store.chatMemories(input, { activeOnly: true, limit: CHAT_MEMORY_PROMPT_LIMIT }) : [],
      company: store.companyProfile().profile, ...app.ai,
      onDelta: input.stream === true ? delta => stream.write({ type: 'delta', text: delta }) : undefined,
    });
    if (usage) {
      promptCache.answers++;
      promptCache.promptTokens += usage.promptTokens;
      if (usage.cachedTokens !== null) { promptCache.reported++; promptCache.cachedTokens += usage.cachedTokens; }
    }
    const saved = store.saveExchange(input, question, answer);
    if (app.chatMemoryActive() && rememberableEngine(answer.engine)) app.rememberExchange(input, executive, question, answer, saved.answerId);
    return answer;
  }

  return [
    { method: 'GET', path: '/api/projects', handler: ({ input }) => store.projects(input.profileId) },
    { method: 'POST', path: '/api/projects', handler: ({ input }) => store.addProject(input) },
    { method: 'DELETE', path: '/api/projects/:id', handler({ params, input }) {
      store.deleteProject(params.id, input.profileId);
      return { deleted: true };
    } },
    { method: 'GET', path: '/api/conversations', handler: ({ input }) => store.conversations(input.profileId) },
    { method: 'POST', path: '/api/conversations', handler: ({ input }) => store.addConversation(input) },
    { method: 'PATCH', path: '/api/conversations/:id', handler: ({ params, input }) => store.updateConversation(params.id, input) },
    { method: 'DELETE', path: '/api/conversations/:id', handler({ params, input }) {
      store.deleteConversation(params.id, input.profileId);
      return { deleted: true };
    } },
    { method: 'GET', path: '/api/messages', handler: ({ input }) => store.history(input) },
    { method: 'POST', path: '/api/chat', refreshEmbeddings: false, handler: chat },
  ];
}
