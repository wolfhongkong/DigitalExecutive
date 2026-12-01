import { randomUUID } from 'node:crypto';
import { InputError, text } from '../input.js';
import { relationshipPath, renderRelationship } from '../chat-memory.js';

export function createConversationStore(ctx) {
  const { db, store, profile, context, relationshipRows, syncRelationshipMemory } = ctx;
  return {
    projects(profileId) {
      profile(profileId);
      return db.prepare('SELECT * FROM projects WHERE profile_id = ? ORDER BY created_at, rowid').all(profileId);
    },
    addProject(input) {
      profile(input.profileId);
      const id = randomUUID();
      db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?)').run(id, input.profileId, text(input.name, 'Project name', 80), new Date().toISOString());
      return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    },
    deleteProject(id, profileId) {
      profile(profileId);
      if (!db.prepare('DELETE FROM projects WHERE id = ? AND profile_id = ?').run(id, profileId).changes) throw new InputError('Project not found.', 404);
    },
    conversations(profileId) {
      profile(profileId);
      return db.prepare('SELECT * FROM conversations WHERE profile_id = ? ORDER BY updated_at DESC, rowid DESC').all(profileId);
    },
    addConversation(input) {
      context(input);
      if (input.projectId && !db.prepare('SELECT id FROM projects WHERE id = ? AND profile_id = ?').get(input.projectId, input.profileId)) {
        throw new InputError('Project not found.', 404);
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, input.executiveId, input.profileId, input.mode, input.projectId || null, 'New conversation', now, now);
      return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    },
    updateConversation(id, input) {
      const item = db.prepare('SELECT * FROM conversations WHERE id = ? AND profile_id = ?').get(id, input.profileId);
      if (!item) throw new InputError('Conversation not found.', 404);
      const projectId = input.projectId === undefined ? item.project_id : input.projectId || null;
      if (projectId && !db.prepare('SELECT id FROM projects WHERE id = ? AND profile_id = ?').get(projectId, input.profileId)) throw new InputError('Project not found.', 404);
      const title = input.title === undefined ? item.title : text(input.title, 'Conversation title', 80);
      db.prepare('UPDATE conversations SET title = ?, project_id = ? WHERE id = ?').run(title, projectId, id);
      return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    },
    deleteConversation(id, profileId) {
      profile(profileId);
      const item = db.prepare('SELECT executive_id FROM conversations WHERE id = ? AND profile_id = ?').get(id, profileId);
      if (!db.prepare('DELETE FROM conversations WHERE id = ? AND profile_id = ?').run(id, profileId).changes) throw new InputError('Conversation not found.', 404);
      syncRelationshipMemory(item.executive_id);
    },
    history(input) {
      context(input);
      if (input.conversationId && !db.prepare('SELECT id FROM conversations WHERE id = ? AND executive_id = ? AND profile_id = ? AND mode = ?')
        .get(input.conversationId, input.executiveId, input.profileId, input.mode)) throw new InputError('Conversation not found in this context.', 404);
      return db.prepare(`
        SELECT * FROM messages WHERE executive_id = ? AND profile_id = ? AND mode = ?
        AND (? IS NULL OR conversation_id = ?)
        ORDER BY rowid
      `).all(input.executiveId, input.profileId, input.mode, input.conversationId || null, input.conversationId || null)
        .map(message => ({ ...message, sources: JSON.parse(message.sources) }));
    },
    saveExchange(input, question, answer) {
      store.history(input);
      const insert = db.prepare('INSERT INTO messages (id, executive_id, profile_id, mode, role, content, sources, engine, created_at, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const ids = { questionId: randomUUID(), answerId: randomUUID() };
      db.exec('BEGIN');
      try {
        for (const [id, role, content, sources] of [
          [ids.questionId, 'user', question, []], [ids.answerId, 'assistant', answer.content, answer.sources],
        ]) {
          insert.run(id, input.executiveId, input.profileId, input.mode,
            role, content, JSON.stringify(sources), answer.engine, new Date().toISOString(), input.conversationId || null);
        }
        if (input.conversationId) db.prepare("UPDATE conversations SET updated_at = ?, title = CASE WHEN (SELECT COUNT(*) FROM messages WHERE conversation_id = ?) = 2 AND title = 'New conversation' THEN ? ELSE title END WHERE id = ?")
          .run(new Date().toISOString(), input.conversationId, question.slice(0, 80), input.conversationId);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return ids;
    },
    chatMemories(input, { activeOnly = false, limit } = {}) {
      context(input);
      return db.prepare(`SELECT chat_memories.id, kind, topic, chat_memories.content, evidence, speaker, date,
        superseded_by AS supersededBy, messages.conversation_id AS conversationId, conversations.title AS conversationTitle
        FROM chat_memories JOIN messages ON messages.id = chat_memories.message_id
        LEFT JOIN conversations ON conversations.id = messages.conversation_id
        WHERE chat_memories.executive_id = ? AND chat_memories.profile_id = ? AND chat_memories.mode = ?
        AND (? = 0 OR superseded_by IS NULL)
        ORDER BY chat_memories.created_at DESC, chat_memories.rowid DESC LIMIT ?`)
        .all(input.executiveId, input.profileId, input.mode, activeOnly ? 1 : 0, limit ?? -1);
    },
    chatMemoryTopics(input) {
      return db.prepare(`SELECT DISTINCT kind || ':' || topic AS key FROM chat_memories WHERE executive_id = ? AND profile_id = ?
        AND mode = ? AND superseded_by IS NULL ORDER BY created_at DESC LIMIT 200`)
        .all(input.executiveId, input.profileId, input.mode).map(row => row.key);
    },
    saveChatMemories(input, messageId, memories) {
      // The chat or executive may have been deleted while extraction was running.
      const message = db.prepare("SELECT created_at FROM messages WHERE id = ? AND executive_id = ? AND profile_id = ? AND mode = ? AND role = 'assistant'")
        .get(messageId, input.executiveId, input.profileId, input.mode);
      if (!message) return { saved: 0 };
      const insert = db.prepare('INSERT INTO chat_memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)');
      const supersede = db.prepare(`UPDATE chat_memories SET superseded_by = ? WHERE executive_id = ? AND profile_id = ?
        AND mode = ? AND kind = ? AND topic = ? AND superseded_by IS NULL AND id != ?`);
      db.exec('BEGIN');
      try {
        for (const memory of memories) {
          const id = randomUUID();
          insert.run(id, input.executiveId, input.profileId, input.mode, messageId, memory.kind, memory.topic,
            memory.content, memory.evidence, memory.speaker, message.created_at.slice(0, 10), new Date().toISOString());
          supersede.run(id, input.executiveId, input.profileId, input.mode, memory.kind, memory.topic, id);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      syncRelationshipMemory(input.executiveId);
      return { saved: memories.length };
    },
    relationship(input) {
      const executive = context(input);
      const person = db.prepare('SELECT * FROM profiles WHERE id = ?').get(input.profileId);
      const entries = relationshipRows(executive.id, person.id);
      return { path: relationshipPath(executive.id, person.id),
        content: entries.length ? renderRelationship({ executive, person, entries }) : '' };
    },
    deleteChatMemory(input, id) {
      context(input);
      if (!db.prepare('DELETE FROM chat_memories WHERE id = ? AND executive_id = ? AND profile_id = ? AND mode = ?')
        .run(id, input.executiveId, input.profileId, input.mode).changes) throw new InputError('Conversation memory not found.', 404);
      syncRelationshipMemory(input.executiveId);
      return { deleted: true };
    },
  };
}
