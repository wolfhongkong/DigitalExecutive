import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensureSoul, readSoul, writeSoul, validateSoulContent } from '../soul.js';
import { InputError, text } from '../input.js';
import { syncExecutiveMemory } from '../executive-memory.js';
import { inferKnowledgeDomains, validateKnowledgeDomains } from '../builtin-knowledge.js';
import { dreamedSoul, generatedSoulCore } from '../dreaming.js';

// "from" is the subject of the sentence: from reports to / advises / works with "to".
export const RELATIONSHIP_TYPES = {
  reports_to: { label: 'reports to', inverse: 'direct report', symmetric: false },
  dotted_line: { label: 'has a dotted-line report to', inverse: 'dotted-line report', symmetric: false },
  advises: { label: 'advises', inverse: 'advised by', symmetric: false },
  works_with: { label: 'works closely with', inverse: 'works closely with', symmetric: true },
};

export function createExecutiveStore(ctx) {
  const { db, directory, store, insertExecutive, profile, executive, publicExecutive, executiveLinks, context, dreamRows, syncRelationshipMemory, syncDreamSoul } = ctx;
  return {
    state: () => ({
      profiles: db.prepare('SELECT * FROM profiles ORDER BY name').all(),
      executives: db.prepare('SELECT * FROM executives ORDER BY name').all().map(publicExecutive),
      relationships: executiveLinks(),
      relationshipTypes: RELATIONSHIP_TYPES,
    }),
    relationships: executiveLinks,
    addRelationship(input) {
      const from = executive(input.fromId);
      const to = executive(input.toId);
      const type = input.type;
      if (!Object.hasOwn(RELATIONSHIP_TYPES, type)) throw new InputError('Unknown relationship type.');
      if (from.id === to.id) throw new InputError('An executive cannot be connected to themselves.');
      const existing = executiveLinks();
      const duplicate = existing.some(item => item.type === type && ((item.fromId === from.id && item.toId === to.id) ||
        (RELATIONSHIP_TYPES[type].symmetric && item.fromId === to.id && item.toId === from.id)));
      if (duplicate) throw new InputError('These executives already have this relationship.', 409);
      if (type === 'reports_to') {
        const manager = existing.find(item => item.type === 'reports_to' && item.fromId === from.id);
        if (manager) throw new InputError(`${from.name} already reports to ${executive(manager.toId).name}. Remove that connection first.`, 409);
        // Walk up from the new manager; reaching the new report would close a reporting loop.
        const managers = new Map(existing.filter(item => item.type === 'reports_to').map(item => [item.fromId, item.toId]));
        for (let current = to.id; current; current = managers.get(current)) {
          if (current === from.id) throw new InputError(`${to.name} already reports (directly or indirectly) to ${from.name}.`, 409);
        }
      }
      const item = { id: randomUUID(), fromId: from.id, toId: to.id, type, createdAt: new Date().toISOString() };
      db.prepare('INSERT INTO executive_relationships VALUES (?, ?, ?, ?, ?)').run(item.id, item.fromId, item.toId, item.type, item.createdAt);
      return item;
    },
    deleteRelationship(id) {
      const result = db.prepare('DELETE FROM executive_relationships WHERE id = ?').run(text(id, 'Relationship ID'));
      if (!result.changes) throw new InputError('Relationship not found.', 404);
      return { deleted: true };
    },
    relationshipSummary(id) {
      const names = new Map(db.prepare('SELECT id, name, role FROM executives').all()
        .map(item => [item.id, `${item.name} (${item.id === id ? 'you' : item.role})`]));
      return executiveLinks().filter(item => item.fromId === id || item.toId === id)
        .map(item => `${names.get(item.fromId)} ${RELATIONSHIP_TYPES[item.type].label} ${names.get(item.toId)}.`);
    },
    // The whole management chain above (each level up counts half as much) and the direct reports below.
    // Only "reports to" counts; dotted lines, advisers and peers never contribute views.
    // Each is seen with the asking person's own visibility: public knowledge plus what this person
    // uploaded, never another executive's private twin collection.
    reportingContexts(input) {
      context(input);
      const mode = input.mode === 'public' ? 'public' : 'enriched';
      const reports = executiveLinks().filter(item => item.type === 'reports_to');
      const managers = new Map(reports.map(item => [item.fromId, item.toId]));
      const person = (id, relation, level) => {
        const related = executive(id);
        return { input: { executiveId: related.id, profileId: input.profileId, mode },
          executive: { id: related.id, name: related.name, role: related.role, relation, level, weight: 0.5 ** (level - 1) } };
      };
      const chain = [];
      const seen = new Set([input.executiveId]);
      for (let current = managers.get(input.executiveId), level = 1; current && !seen.has(current); current = managers.get(current), level++) {
        seen.add(current);
        chain.push(person(current, level === 1 ? 'manager' : level === 2 ? "manager's manager" : `manager ${level} levels up`, level));
      }
      return [...chain, ...reports.filter(item => item.toId === input.executiveId).map(item => person(item.fromId, 'direct report', 1))];
    },
    reportingViews(input, question, semantic = null, { limit = 4 } = {}) {
      return store.reportingContexts(input).flatMap(({ input: related, executive: person }) =>
        store.retrieve(related, question, semantic, { ownOnly: true, limit: person.level === 1 ? 2 : 1, withScore: true })
          .map(source => ({ ...source, score: source.score * person.weight, relatedExecutive: person })))
        .sort((a, b) => b.score - a.score || a.relatedExecutive.level - b.relatedExecutive.level)
        .slice(0, limit).map(({ score, ...source }) => source);
    },
    addProfile(name) {
      const item = { id: randomUUID(), name: text(name, 'Profile name', 80) };
      db.prepare('INSERT INTO profiles VALUES (?, ?)').run(item.id, item.name);
      return item;
    },
    addExecutive(input) {
      const item = {
        id: randomUUID(), name: text(input.name, 'Executive name', 80),
        role: text(input.role, 'Executive role', 120),
        bio: typeof input.bio === 'string' ? input.bio.trim() : '',
      };
      if (item.bio.length > 2000) throw new InputError('Bio must be at most 2000 characters.');
      item.knowledgeDomains = input.knowledgeDomains === undefined
        ? inferKnowledgeDomains(item.role) : validateKnowledgeDomains(input.knowledgeDomains);
      ensureSoul(directory, item.id);
      syncExecutiveMemory(directory, item.id, []);
      db.exec('BEGIN');
      try {
        db.prepare('INSERT INTO profiles VALUES (?, ?)').run(item.id, item.name);
        insertExecutive.run(item.id, item.name, item.role, item.bio, item.id, JSON.stringify(item.knowledgeDomains));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return publicExecutive(executive(item.id));
    },
    updateExecutive(id, input) {
      const current = executive(id);
      const name = text(input.name === undefined ? current.name : input.name, 'Executive name', 80);
      const role = text(input.role === undefined ? current.role : input.role, 'Executive role', 120);
      const bio = input.bio === undefined ? current.bio : input.bio;
      if (typeof bio !== 'string' || bio.length > 2000 || bio.includes('\0')) throw new InputError('Executive background must be text of at most 2000 characters.');
      if (input.ownerId !== undefined && input.ownerId !== current.owner_id) throw new InputError('Executive ownership cannot be changed by editing its profile.');
      const domains = input.knowledgeDomains === undefined ? current.knowledge_domains : JSON.stringify(validateKnowledgeDomains(input.knowledgeDomains));
      db.prepare('UPDATE executives SET name = ?, role = ?, bio = ?, knowledge_domains = ? WHERE id = ?').run(name, role, bio.trim(), domains, current.id);
      if (current.owner_id === current.id) db.prepare('UPDATE profiles SET name = ? WHERE id = ?').run(name, current.id);
      // Names appear in relationship files, including those where this executive is the conversation partner.
      for (const other of db.prepare('SELECT DISTINCT executive_id FROM chat_memories').all()) syncRelationshipMemory(other.executive_id);
      return publicExecutive(executive(current.id));
    },
    deleteExecutive(id) {
      const item = executive(id);
      const documents = db.prepare('SELECT id FROM documents WHERE executive_id = ?').all(item.id).map(document => document.id);
      const removed = new Set(documents);
      const originals = documents.length ? db.prepare(`SELECT DISTINCT storage_name FROM originals WHERE document_id IN
        (${documents.map(() => '?').join(', ')})`).all(...documents).map(original => original.storage_name) : [];
      db.exec('BEGIN');
      try {
        for (const review of db.prepare('SELECT document_id, assignments, voice_suggestions, generated FROM recording_reviews').all()) {
          if (removed.has(review.document_id)) continue;
          const assignments = JSON.parse(review.assignments).map(target => target === item.id ? null : target);
          const suggestions = JSON.parse(review.voice_suggestions).map(target => target === item.id ? null : target);
          const generated = JSON.parse(review.generated).filter(source => source.executiveId !== item.id && !removed.has(source.documentId));
          db.prepare('UPDATE recording_reviews SET assignments = ?, voice_suggestions = ?, generated = ? WHERE document_id = ?').run(
            JSON.stringify(assignments), JSON.stringify(suggestions), JSON.stringify(generated), review.document_id,
          );
        }
        db.prepare('DELETE FROM voice_samples WHERE executive_id = ?').run(item.id);
        db.prepare('DELETE FROM executive_memories WHERE executive_id = ?').run(item.id);
        db.prepare('DELETE FROM messages WHERE executive_id = ?').run(item.id);
        db.prepare('DELETE FROM documents WHERE executive_id = ?').run(item.id);
        db.prepare('DELETE FROM executives WHERE id = ?').run(item.id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const name of originals) {
        if (!db.prepare('SELECT 1 FROM originals WHERE storage_name = ?').get(name)) rmSync(join(directory, 'originals', name), { force: true });
      }
      rmSync(join(directory, 'executives', item.id), { recursive: true, force: true });
      return { deleted: true };
    },
    soul(id, input) {
      const item = executive(id);
      if (input) context({ ...input, executiveId: id });
      return readSoul(directory, item.id);
    },
    effectiveSoul(id, input) {
      const item = executive(id);
      if (input) context({ ...input, executiveId: id });
      return { content: dreamedSoul(readSoul(directory, item.id).content, dreamRows(item.id)) };
    },
    saveSoul(id, content) {
      const item = executive(id);
      const previous = readSoul(directory, item.id).content;
      validateSoulContent(content);
      if (generatedSoulCore(content) !== generatedSoulCore(previous)) {
        throw new InputError('The generated core character section is managed by Dreaming. Edit guidance outside that section.');
      }
      writeSoul(directory, item.id, content);
      try { syncDreamSoul(id); }
      catch (error) {
        writeSoul(directory, item.id, previous);
        syncDreamSoul(id);
        throw error;
      }
      return readSoul(directory, item.id);
    },
    requireProfile(id) { profile(id); },
  };
}
