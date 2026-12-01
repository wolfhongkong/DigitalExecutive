import { createKeyedQueue } from '../concurrency.js';

// Extracts conversation memory after each answer, serialized per person and executive
// so later exchanges see topics saved by earlier ones.
export function createChatMemoryJobs({ store, ai, aiReady, enabled, memorizer }) {
  const queue = createKeyedQueue();
  const pending = new Map();
  const errors = new Map();
  const key = input => `${input.executiveId}:${input.profileId}:${input.mode}`;
  const active = () => enabled && aiReady();

  function remember(input, executive, question, answer, messageId) {
    const id = key(input);
    const scope = { executiveId: input.executiveId, profileId: input.profileId, mode: input.mode };
    pending.set(id, (pending.get(id) || 0) + 1);
    queue.enqueue(id, async () => {
      const memories = await memorizer({ executive, question, answer: answer.content,
        topics: store.chatMemoryTopics(scope), ...ai });
      store.saveChatMemories(scope, messageId, memories);
      errors.delete(id);
    }, {
      onError: error => {
        console.error('Conversation memory extraction failed:', error);
        errors.set(id, `Conversation memory extraction failed: ${error.message}`);
      },
      onSettled: () => {
        const count = pending.get(id) - 1;
        if (count) pending.set(id, count); else pending.delete(id);
      },
    });
  }

  return { pending, errors, key, active, remember };
}
