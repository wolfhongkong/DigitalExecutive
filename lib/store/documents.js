import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { InputError, text } from '../input.js';
import { WIKI_PREFIX } from '../company-wiki.js';
import { BUILTIN_PREFIX } from '../builtin-knowledge.js';

export function createDocumentStore(ctx) {
  const { db, directory, builtinKnowledge, insertDocument, uploadScope, visibleDocuments, syncMemory, syncDreamSoul, companyWiki } = ctx;
  return {
    insertDocument,
    uploadScope,
    insertGeneralKnowledge(sourceId, expectedContent, content) {
      const source = db.prepare('SELECT * FROM documents WHERE id = ?').get(sourceId);
      if (!source || source.scope === 'public' || source.content !== expectedContent) return null;
      let item;
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM documents WHERE derived_from = ?').run(sourceId);
        item = insertDocument({ executiveId: source.executive_id, profileId: source.profile_id, scope: 'public',
          title: `General knowledge: ${source.title}`.slice(0, 200), content });
        db.prepare('UPDATE documents SET derived_from = ? WHERE id = ?').run(sourceId, item.id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      syncMemory(source.executive_id);
      syncDreamSoul(source.executive_id);
      return item;
    },
    visibleDocuments,
    document(id) {
      if (typeof id === 'string' && id.startsWith(WIKI_PREFIX)) {
        const page = companyWiki().document(id);
        if (!page) throw new InputError('Company wiki page not found.', 404);
        return { id: page.id, title: `Company wiki: ${page.title}`, content: page.markdown, scope: 'wiki', hasOriginal: 0 };
      }
      if (typeof id === 'string' && id.startsWith(BUILTIN_PREFIX)) {
        const builtin = builtinKnowledge.document(id);
        if (!builtin) throw new InputError('Built-in knowledge document not found.', 404);
        return { id: builtin.id, title: `Built-in: ${builtin.title}`, content: builtin.content, scope: 'builtin',
          domain: builtin.domain, hasOriginal: 0 };
      }
      const document = db.prepare(`SELECT id, title, content, scope, executive_id, profile_id, created_at,
        EXISTS(SELECT 1 FROM originals WHERE document_id = documents.id) AS hasOriginal FROM documents WHERE id = ?`)
        .get(text(id, 'Document ID'));
      if (!document) throw new InputError('Document not found.', 404);
      return document;
    },
    deleteDocument(id) {
      if (typeof id === 'string' && id.startsWith(BUILTIN_PREFIX)) {
        throw new InputError('Built-in knowledge is read-only. Remove its domain from the executive profile instead.');
      }
      if (typeof id === 'string' && id.startsWith(WIKI_PREFIX)) {
        throw new InputError('The company wiki is maintained from the company website. Change or remove the website in the company profile instead.');
      }
      const review = db.prepare('SELECT generated FROM recording_reviews WHERE document_id = ?').get(text(id, 'Document ID'));
      const ids = [id, ...(review ? JSON.parse(review.generated).map(item => item.documentId) : [])];
      const affectedMemories = db.prepare(`SELECT DISTINCT executive_id FROM documents WHERE id IN
        (${ids.map(() => '?').join(', ')})`).all(...ids);
      const originals = new Set(ids.flatMap(item => {
        const original = db.prepare('SELECT storage_name FROM originals WHERE document_id = ?').get(item);
        return original ? [original.storage_name] : [];
      }));
      db.exec('BEGIN');
      try {
        const result = db.prepare('DELETE FROM documents WHERE id = ?').run(id);
        if (!result.changes) throw new InputError('Document not found.', 404);
        for (const item of ids.slice(1)) db.prepare('DELETE FROM documents WHERE id = ?').run(item);
        for (const name of originals) {
          if (!db.prepare('SELECT 1 FROM originals WHERE storage_name = ?').get(name)) unlinkSync(join(directory, 'originals', name));
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const item of affectedMemories) {
        syncMemory(item.executive_id);
        syncDreamSoul(item.executive_id);
      }
    },
    original(id) {
      const item = db.prepare('SELECT * FROM originals WHERE document_id = ?').get(text(id, 'Document ID'));
      if (!item) throw new InputError('Original file is unavailable. Older uploads and pasted text have no retained original.', 404);
      return { ...item, path: join(directory, 'originals', item.storage_name) };
    },
  };
}
