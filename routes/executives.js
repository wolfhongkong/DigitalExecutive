import { InputError } from '../lib/input.js';

export function executiveRoutes(app) {
  const { store } = app;
  const chatScope = (params, input) => ({ executiveId: params.id, profileId: input.profileId, mode: input.mode });

  return [
    { method: 'POST', path: '/api/executives', handler: ({ input }) => store.addExecutive(input) },
    { method: 'PATCH', path: '/api/executives/:id', handler: ({ params, input }) => store.updateExecutive(params.id, input) },
    { method: 'DELETE', path: '/api/executives/:id', handler({ params }) {
      if (app.locks.any() || app.executiveQueue.has(params.id)) {
        throw new InputError('Wait for the current file, recording or Dreaming operation to finish before deleting this executive.', 409);
      }
      return store.deleteExecutive(params.id);
    } },
    { method: 'POST', path: '/api/executives/:id/dream', handler({ params, input }) {
      const dreamInput = { ...input, executiveId: params.id };
      store.context(dreamInput);
      const scopes = dreamInput.mode === 'public' ? ['public'] : ['public', dreamInput.mode];
      return { dreaming: scopes.map(scope => app.queueDream({ ...dreamInput, mode: scope })) };
    } },
    { method: 'GET', path: '/api/executives/:id/soul', handler: ({ params, input }) => store.soul(params.id, input.mode ? input : undefined) },
    { method: 'POST', path: '/api/executives/:id/soul', handler: ({ params, input }) => store.saveSoul(params.id, input.content) },
    { method: 'GET', path: '/api/executives/:id/memory', handler: ({ params, input }) => store.memory({ ...input, executiveId: params.id }) },
    { method: 'POST', path: '/api/executives/:id/memory', handler: ({ params, input }) => store.addMemory({ ...input, executiveId: params.id }) },
    { method: 'DELETE', path: '/api/executives/:id/memory/:entryId',
      handler: ({ params, input }) => store.deleteMemory({ ...input, executiveId: params.id }, params.entryId) },
    { method: 'GET', path: '/api/executives/:id/chat-memory', handler({ params, input }) {
      const scope = chatScope(params, input);
      const key = app.chatMemoryKey(scope);
      return { enabled: app.chatMemoryActive(), entries: store.chatMemories(scope), relationship: store.relationship(scope),
        pending: app.chatMemoryPending.get(key) || 0, error: app.chatMemoryErrors.get(key) || null };
    } },
    { method: 'DELETE', path: '/api/executives/:id/chat-memory/:entryId',
      handler: ({ params, input }) => store.deleteChatMemory(chatScope(params, input), params.entryId) },
    { method: 'POST', path: '/api/relationships', handler: ({ input }) => store.addRelationship(input) },
    { method: 'DELETE', path: '/api/relationships/:id', handler: ({ params }) => store.deleteRelationship(params.id) },
  ];
}
