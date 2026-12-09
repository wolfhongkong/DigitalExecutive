import { randomUUID } from 'node:crypto';
import { readSoul, writeSoul } from '../soul.js';
import { InputError } from '../input.js';
import { renderMemory, validateMemoryEntry } from '../executive-memory.js';
import { currentFindings, dreamedSoul, traitFingerprint } from '../dreaming.js';

const sourceFingerprint = documents => JSON.stringify([...documents].sort((a, b) => a.id.localeCompare(b.id)));

export function createMemoryStore(ctx) {
  const { db, directory, store, context, visibleDocuments, visibleMemories, dreamedSources, syncMemory, dreamRows, syncDreamSoul } = ctx;
  return {
    dreamingSnapshot(input) {
      const item = context(input);
      const owner = input.mode === 'twin' ? item.owner_id : input.profileId;
      const processed = new Set(dreamedSources(item.id).map(source => source.id));
      const documents = visibleDocuments(input).filter(document =>
        document.scope === input.mode && !document.speakerReview && !processed.has(document.id))
        .map(document => ({ ...document, content: store.document(document.id).content }));
      const rows = dreamRows(item.id);
      const traits = rows.filter(row => row.kind === 'trait');
      const existingTopics = [...new Set(rows.filter(row => row.kind === 'trait' ||
        (row.scope === input.mode && (input.mode === 'public' || row.profileId === owner)))
        .map(row => `${row.kind}:${row.topic}`))];
      const coreSoul = readSoul(directory, item.id).content;
      return { executive: item, documents, input: { ...input, profileId: owner },
        traitTopics: [...new Set(traits.map(row => row.topic))], existingTopics, traits,
        fingerprint: sourceFingerprint(documents), traitState: JSON.stringify(traits), coreSoul,
        soul: dreamedSoul(coreSoul, traits) };
    },
    saveDream(snapshot, findings, description = '') {
      const { input } = snapshot;
      const current = store.dreamingSnapshot(input);
      const sourceIds = new Set(snapshot.documents.map(document => document.id));
      const currentSources = current.documents.filter(document => sourceIds.has(document.id));
      if (snapshot.fingerprint !== sourceFingerprint(currentSources) || snapshot.soul !== current.soul || snapshot.traitState !== current.traitState) {
        throw new InputError('Knowledge or soul changed during Dreaming. Retry Dreaming with the current sources.', 409);
      }
      if (findings.some(item => !sourceIds.has(item.sourceId))) throw new InputError('Dreaming source is outside this collection.');
      db.exec('BEGIN');
      try {
        const previous = dreamRows(input.executiveId).filter(row => row.scope === input.mode &&
          (input.mode === 'public' || row.profileId === input.profileId));
        for (const document of snapshot.documents) {
          db.prepare('INSERT OR IGNORE INTO dream_sources VALUES (?)').run(document.id);
        }
        const rows = findings.map(finding => {
          return { ...finding, id: randomUUID(), memoryId: finding.kind === 'memory' ? randomUUID() : null };
        });
        const allRows = [...previous, ...rows];
        const activeRows = currentFindings(allRows);
        const active = new Set(activeRows.map(row => row.id));
        const replacements = new Map(activeRows.filter(row => row.memoryId).map(row => [row.topic, row.memoryId]));
        const previousMemoryIds = new Set(previous.map(row => row.memoryId).filter(Boolean));
        for (const row of rows) {
          const source = snapshot.documents.find(document => document.id === row.sourceId);
          if (row.memoryId) {
            db.prepare('INSERT INTO executive_memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              row.memoryId, input.executiveId, row.sourceId, source.profile_id, source.scope,
              row.content,
              row.category, 'inference', row.date, new Date().toISOString(), null,
            );
          }
          db.prepare('INSERT INTO dream_findings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, row.sourceId, row.memoryId, row.kind, row.topic, row.content, row.date, row.dateBasis, row.evidence,
          );
        }
        const updateSuperseded = db.prepare('UPDATE executive_memories SET superseded_by = ? WHERE id = ?');
        for (const row of allRows.filter(item => item.memoryId)) {
          const manualReplacement = row.supersededBy && !previousMemoryIds.has(row.supersededBy) ? row.supersededBy : null;
          updateSuperseded.run(manualReplacement || (active.has(row.id) ? null : replacements.get(row.topic)), row.memoryId);
        }
        db.prepare('DELETE FROM dream_souls WHERE executive_id = ?').run(input.executiveId);
        if (description) {
          db.prepare('INSERT INTO dream_souls VALUES (?, ?, ?)').run(input.executiveId,
            traitFingerprint(dreamRows(input.executiveId)), description);
        }
        syncMemory(input.executiveId);
        syncDreamSoul(input.executiveId);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        writeSoul(directory, input.executiveId, snapshot.coreSoul);
        syncMemory(input.executiveId);
        syncDreamSoul(input.executiveId);
        throw error;
      }
      return { status: 'completed', executiveId: input.executiveId, scope: input.mode,
        documents: snapshot.documents.length, memories: findings.filter(item => item.kind === 'memory').length,
        sourceMonths: new Set(snapshot.documents.map(document => document.created_at.slice(0, 7))).size,
        traits: findings.filter(item => item.kind === 'trait').length };
    },
    memory(input) {
      context(input);
      syncMemory(input.executiveId);
      const entries = visibleMemories(input);
      const allowed = new Set(visibleDocuments(input).map(document => document.id));
      const sources = dreamedSources(input.executiveId).filter(source => allowed.has(source.id));
      const rendered = renderMemory(entries, sources);
      return { entries, sources, index: rendered.index, months: rendered.files };
    },
    addMemory(input) {
      context(input);
      const entry = validateMemoryEntry(input);
      const source = visibleDocuments(input).find(document => document.id === input.sourceId);
      if (!source) throw new InputError('Memory source must be visible for this executive and persona mode.', 404);
      if (source.speakerReview) throw new InputError('Use a published, speaker-assigned source, not a recording review, for executive memory.');
      const id = randomUUID();
      const previous = input.supersedes ? visibleMemories(input).find(memory => memory.id === input.supersedes) : undefined;
      if (input.supersedes && (!previous || previous.supersededBy || previous.scope !== source.scope || previous.profileId !== source.profile_id)) {
        throw new InputError('Superseded memory must be active and in the same source visibility namespace.');
      }
      db.exec('BEGIN');
      try {
        db.prepare(`INSERT INTO executive_memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
          id, input.executiveId, source.id, source.profile_id, source.scope, entry.content, entry.category, entry.status, entry.date,
          new Date().toISOString(),
        );
        if (previous) db.prepare('UPDATE executive_memories SET superseded_by = ? WHERE id = ?').run(id, previous.id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      syncMemory(input.executiveId);
      return { id };
    },
    deleteMemory(input, id) {
      context(input);
      if (!visibleMemories(input).some(entry => entry.id === id)) throw new InputError('Memory not found in this persona mode.', 404);
      db.prepare('DELETE FROM executive_memories WHERE id = ?').run(id);
      syncMemory(input.executiveId);
      return { deleted: true };
    },
  };
}
