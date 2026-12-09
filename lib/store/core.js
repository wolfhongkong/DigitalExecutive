import { randomUUID } from 'node:crypto';
import { rmSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { readSoul, writeSoul, writeSoulSections, validateSoulContent } from '../soul.js';
import { InputError, text } from '../input.js';
import { loadCompanyWiki } from '../company-wiki.js';
import { syncExecutiveMemory } from '../executive-memory.js';
import { dreamedSoul, dreamedSoulFiles, soulCore, traitFingerprint } from '../dreaming.js';
import { syncRelationships } from '../chat-memory.js';

// Helpers shared by every store domain: lookups, visibility rules and the files mirrored from the database.
export function createCore(ctx) {
  const { db, directory } = ctx;
  const insertExecutive = db.prepare('INSERT INTO executives (id, name, role, bio, owner_id, knowledge_domains) VALUES (?, ?, ?, ?, ?, ?)');
  function profile(id) {
    if (!db.prepare('SELECT id FROM profiles WHERE id = ?').get(text(id, 'Profile ID'))) {
      throw new InputError('Profile not found.', 404);
    }
  }
  function executive(id) {
    const executive = db.prepare('SELECT * FROM executives WHERE id = ?')
      .get(text(id, 'Executive ID'));
    if (!executive) throw new InputError('Executive not found.', 404);
    return executive;
  }
  function publicExecutive({ knowledge_domains: domains, ...item }) {
    return { ...item, knowledgeDomains: JSON.parse(domains) };
  }
  function executiveLinks() {
    return db.prepare(`SELECT id, from_id AS fromId, to_id AS toId, type, created_at AS createdAt
      FROM executive_relationships ORDER BY created_at, id`).all().map(row => ({ ...row }));
  }
  function context(input) {
    profile(input.profileId);
    const item = executive(input.executiveId);
    if (!['public', 'enriched', 'twin'].includes(input.mode)) throw new InputError('Invalid persona mode.');
    return item;
  }
  function insertDocument(input, id = randomUUID()) {
    const executive = context({ ...input, mode: 'public' });
    if (!['public', 'enriched', 'twin'].includes(input.scope)) throw new InputError('Invalid document scope.');
    const title = text(input.title, 'Document title');
    const content = text(input.content, 'Document text', 200_000);
    if (content.includes('\0')) throw new InputError('Upload a text document, not a binary file.');
    // Twin knowledge belongs to the executive, regardless of the active sandbox profile.
    const owner = input.scope === 'twin' ? executive.owner_id : input.profileId;
    db.exec('SAVEPOINT insert_document');
    try {
      db.prepare('INSERT INTO documents (id, executive_id, profile_id, scope, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, input.executiveId, owner, input.scope, title, content, new Date().toISOString());
      if (input.original) {
        db.prepare('INSERT INTO originals VALUES (?, ?, ?, ?)')
          .run(id, input.original.storageName, input.original.filename, input.original.bytes);
      }
      const insert = db.prepare('INSERT INTO chunks VALUES (?, ?, ?, ?)');
      const words = content.split(/\s+/);
      for (let start = 0, index = 0; start < words.length; start += 150, index++) {
        insert.run(randomUUID(), id, index, words.slice(start, start + 190).join(' '));
      }
      db.exec('RELEASE insert_document');
    } catch (error) {
      db.exec('ROLLBACK TO insert_document; RELEASE insert_document');
      throw error;
    }
    return { id };
  }
  function uploadScope(input) {
    const item = context({ ...input, mode: 'public' });
    return item.owner_id === input.profileId ? 'twin' : 'enriched';
  }
  function visibleDocuments(input) {
    context(input);
    // Concrete knowledge is visible only to its uploader; the twin collection belongs to the executive's own person.
    return db.prepare(`
      SELECT id, title, scope, profile_id, created_at, length(content) AS characters, derived_from AS derivedFrom,
        EXISTS(SELECT 1 FROM originals WHERE document_id = documents.id) AS hasOriginal,
        (SELECT filename FROM originals WHERE document_id = documents.id) AS originalFilename,
        COALESCE((SELECT filename FROM originals WHERE document_id = documents.id),
          (SELECT filename FROM originals WHERE document_id = documents.derived_from)) AS sourceFilename,
        (EXISTS(SELECT 1 FROM recording_reviews WHERE document_id = documents.id)
          OR content LIKE '%TIMESTAMPED SPEECH TRANSCRIPT%') AS speakerReview,
        (SELECT CASE WHEN generated = '[]' THEN 'pending' ELSE 'published' END
          FROM recording_reviews WHERE document_id = documents.id) AS reviewStatus
      FROM documents WHERE executive_id = ? AND (
        scope = 'public' OR (? != 'public' AND scope IN ('enriched', 'twin') AND profile_id = ?)
      ) ORDER BY created_at DESC
    `).all(input.executiveId, input.mode, input.profileId)
      .map(document => {
        const extension = extname(document.sourceFilename || document.title).toLowerCase();
        const type = ['.eml', '.msg', '.mbox'].includes(extension) ? 'mails'
          : ['.mp4', '.mov', '.webm', '.mkv'].includes(extension) ? 'videos'
          : ['.ppt', '.pptx', '.pps', '.ppsx', '.odp', '.key'].includes(extension) ? 'presentations' : 'others';
        return { ...document, type };
      });
  }
  function memoryRows(executiveId) {
    return db.prepare(`SELECT executive_memories.id, executive_memories.content, category, status, executive_memories.date,
      executive_memories.scope, executive_memories.profile_id AS profileId, executive_memories.source_id AS sourceId,
      documents.title AS sourceTitle, superseded_by AS supersededBy,
      dream_findings.topic AS dreamTopic, dream_findings.date_basis AS dateBasis, dream_findings.evidence FROM executive_memories
      JOIN documents ON documents.id = executive_memories.source_id
      LEFT JOIN dream_findings ON dream_findings.memory_id = executive_memories.id WHERE executive_memories.executive_id = ?
      ORDER BY executive_memories.date DESC, executive_memories.created_at DESC, executive_memories.id DESC`).all(executiveId);
  }
  function visibleMemories(input) {
    const documents = new Set(visibleDocuments(input).map(document => document.id));
    return memoryRows(input.executiveId).filter(entry => documents.has(entry.sourceId));
  }
  const memoryText = entry => `Curated memory | ${entry.date} | ${entry.category} | ${entry.status}\n${entry.content}`;
  function dreamedSources(executiveId) {
    return db.prepare(`SELECT documents.id, title, substr(created_at, 1, 10) AS date, scope,
      profile_id AS profileId FROM dream_sources JOIN documents ON documents.id = source_id
      WHERE executive_id = ?`).all(executiveId);
  }
  function syncMemory(executiveId) {
    return syncExecutiveMemory(directory, executiveId, memoryRows(executiveId), dreamedSources(executiveId));
  }
  function relationshipRows(executiveId, profileId) {
    return db.prepare(`SELECT chat_memories.id, chat_memories.profile_id AS profileId, chat_memories.mode, kind, topic,
      chat_memories.content, evidence, speaker, date, superseded_by AS supersededBy,
      messages.conversation_id AS conversationId, conversations.title AS conversationTitle
      FROM chat_memories JOIN messages ON messages.id = chat_memories.message_id
      LEFT JOIN conversations ON conversations.id = messages.conversation_id
      WHERE chat_memories.executive_id = ? AND (? IS NULL OR chat_memories.profile_id = ?)
      ORDER BY chat_memories.created_at DESC, chat_memories.rowid DESC`).all(executiveId, profileId ?? null, profileId ?? null);
  }
  function syncRelationshipMemory(executiveId) {
    const item = db.prepare('SELECT * FROM executives WHERE id = ?').get(executiveId);
    if (!item) return;
    const rows = relationshipRows(executiveId);
    const people = db.prepare('SELECT * FROM profiles WHERE id IN (SELECT profile_id FROM chat_memories WHERE executive_id = ?)').all(executiveId);
    syncRelationships(directory, item, people.map(person => ({ person, entries: rows.filter(row => row.profileId === person.id) })));
  }
  function dreamRows(executiveId) {
    return db.prepare(`SELECT dream_findings.id, memory_id AS memoryId, kind, topic,
      dream_findings.content, date, date_basis AS dateBasis, evidence, source_id AS sourceId,
      documents.scope, documents.profile_id AS profileId,
      (SELECT superseded_by FROM executive_memories WHERE executive_memories.id = memory_id) AS supersededBy FROM dream_findings
      JOIN documents ON documents.id = source_id WHERE executive_id = ? ORDER BY dream_findings.rowid`).all(executiveId);
  }
  function syncDreamSoul(executiveId) {
    const rows = dreamRows(executiveId);
    const saved = db.prepare('SELECT trait_fingerprint, description FROM dream_souls WHERE executive_id = ?').get(executiveId);
    const description = saved?.trait_fingerprint === traitFingerprint(rows) ? saved.description : '';
    if (saved && !description) db.prepare('DELETE FROM dream_souls WHERE executive_id = ?').run(executiveId);
    const base = soulCore(readSoul(directory, executiveId).content, description);
    const content = dreamedSoul(base, rows);
    validateSoulContent(content);
    writeSoul(directory, executiveId, base);
    writeSoulSections(directory, executiveId, dreamedSoulFiles(rows));
    const root = join(directory, 'executives', executiveId, 'memory');
    for (const scope of ['enriched', 'twin']) {
      for (const item of readdirSync(join(root, scope), { withFileTypes: true })) {
        if (item.isDirectory() && /^[a-zA-Z0-9-]+$/.test(item.name)) {
          rmSync(join(root, scope, item.name, 'soul.md'), { force: true });
        }
      }
    }
  }
  let wiki = loadCompanyWiki(directory);
  return {
    insertExecutive, profile, executive, publicExecutive, executiveLinks, context, insertDocument, uploadScope, visibleDocuments,
    memoryRows, visibleMemories, memoryText, dreamedSources, syncMemory, relationshipRows, syncRelationshipMemory,
    dreamRows, syncDreamSoul,
    companyWiki: () => wiki,
    reloadCompanyWiki() { wiki = loadCompanyWiki(directory); },
  };
}
