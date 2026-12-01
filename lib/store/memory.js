import { randomUUID } from 'node:crypto';
import { readSoul, writeSoul } from '../soul.js';
import { InputError } from '../input.js';
import { renderMemory, validateMemoryEntry } from '../executive-memory.js';
import { currentFindings } from '../dreaming.js';

export function createMemoryStore(ctx) {
  const { db, directory, store, context, visibleDocuments, visibleMemories, dreamedSources, syncMemory, dreamRows, syncDreamSoul } = ctx;
  return {
    dreamingSnapshot(input) {
      const item = context(input);
      const owner = input.mode === 'twin' ? item.owner_id : input.profileId;
      const documents = visibleDocuments(input).filter(document => document.scope === input.mode && !document.speakerReview)
        .map(document => ({ ...document, content: store.document(document.id).content }));
      return { executive: item, documents, input: { ...input, profileId: owner },
        traitTopics: [...new Set(dreamRows(item.id).filter(row => row.kind === 'trait').map(row => row.topic))],
        fingerprint: JSON.stringify(documents), soul: readSoul(directory, item.id).content };
    },
    saveDream(snapshot, findings) {
      const { input } = snapshot;
      const current = store.dreamingSnapshot(input);
      if (snapshot.fingerprint !== current.fingerprint || snapshot.soul !== current.soul) {
        throw new InputError('Knowledge or soul changed during Dreaming. Retry Dreaming with the current sources.', 409);
      }
      const sourceIds = new Set(snapshot.documents.map(document => document.id));
      if (findings.some(item => !sourceIds.has(item.sourceId))) throw new InputError('Dreaming source is outside this collection.');
      db.exec('BEGIN');
      try {
        const previous = dreamRows(input.executiveId).filter(row => row.scope === input.mode &&
          (input.mode === 'public' || row.profileId === input.profileId));
        for (const document of snapshot.documents) {
          db.prepare('INSERT OR IGNORE INTO dream_sources VALUES (?)').run(document.id);
        }
        for (const row of previous) {
          if (row.memoryId) db.prepare('DELETE FROM executive_memories WHERE id = ?').run(row.memoryId);
          else db.prepare('DELETE FROM dream_findings WHERE id = ?').run(row.id);
        }
        const reused = new Set();
        const rows = findings.map(finding => {
          const old = previous.find(row => !reused.has(row.id) && row.sourceId === finding.sourceId &&
            row.kind === finding.kind && row.topic === finding.topic && row.date === finding.date);
          if (old) reused.add(old.id);
          const manualReplacement = old?.supersededBy && !previous.some(row => row.memoryId === old.supersededBy)
            ? old.supersededBy : null;
          return { ...finding, id: old?.id || randomUUID(),
            memoryId: finding.kind === 'memory' ? old?.memoryId || randomUUID() : null, manualReplacement };
        });
        const active = new Set(currentFindings(rows).map(row => row.id));
        for (const row of rows) {
          const source = snapshot.documents.find(document => document.id === row.sourceId);
          if (row.memoryId) {
            const replacement = rows.find(other => other.kind === row.kind && other.topic === row.topic && active.has(other.id));
            db.prepare('INSERT INTO executive_memories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              row.memoryId, input.executiveId, row.sourceId, source.profile_id, source.scope,
              row.content,
              row.category, 'inference', row.date, new Date().toISOString(),
              row.manualReplacement || (active.has(row.id) ? null : replacement.memoryId),
            );
          }
          db.prepare('INSERT INTO dream_findings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, row.sourceId, row.memoryId, row.kind, row.topic, row.content, row.date, row.dateBasis, row.evidence,
          );
        }
        syncMemory(input.executiveId);
        syncDreamSoul(input.executiveId);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        writeSoul(directory, input.executiveId, snapshot.soul);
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
