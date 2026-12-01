import { mkdirSync } from 'node:fs';
import { ensureSoul } from './soul.js';
import { InputError } from './input.js';
import { createAccountStore } from './accounts.js';
import { loadBuiltinKnowledge } from './builtin-knowledge.js';
import { openDatabase, seedDatabase } from './store/schema.js';
import { createCore } from './store/core.js';
import { createExecutiveStore } from './store/executives.js';
import { createDocumentStore } from './store/documents.js';
import { createRecordingStore } from './store/recordings.js';
import { createMemoryStore } from './store/memory.js';
import { createRetrievalStore } from './store/retrieval.js';
import { createCompanyStore } from './store/company.js';
import { createConversationStore } from './store/conversations.js';
export { InputError, text } from './input.js';
export { RELATIONSHIP_TYPES } from './store/executives.js';

// The store is composed from domain modules that share one context: the database, the data directory,
// core helpers, and `store` itself so modules can call each other's methods.
export function createStore(directory, { voiceIdentityThreshold = 0.8, builtinKnowledge = loadBuiltinKnowledge() } = {}) {
  if (!Number.isFinite(voiceIdentityThreshold) || voiceIdentityThreshold <= 0 || voiceIdentityThreshold > 1) {
    throw new InputError('Invalid voice identity threshold.');
  }
  mkdirSync(directory, { recursive: true });
  const db = openDatabase(directory);
  const store = {};
  const ctx = { db, directory, builtinKnowledge, voiceIdentityThreshold, store };
  Object.assign(ctx, createCore(ctx));
  seedDatabase(ctx);
  try {
    for (const item of db.prepare('SELECT id FROM executives').all()) {
      ensureSoul(directory, item.id);
      ctx.syncMemory(item.id);
      ctx.syncDreamSoul(item.id);
      ctx.syncRelationshipMemory(item.id);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return Object.assign(store, {
    close: () => db.close(),
    accounts: createAccountStore(db),
    context: ctx.context,
  },
  createExecutiveStore(ctx), createDocumentStore(ctx), createRecordingStore(ctx), createMemoryStore(ctx),
  createRetrievalStore(ctx), createCompanyStore(ctx), createConversationStore(ctx));
}
