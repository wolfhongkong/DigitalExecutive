import { createHash } from 'node:crypto';
import { cosine } from '../embeddings.js';

export function createRetrievalStore(ctx) {
  const { db, builtinKnowledge, executive, visibleDocuments, memoryRows, visibleMemories, memoryText, companyWiki, reloadCompanyWiki } = ctx;
  // Everything retrieval can rank: visible chunks, active curated memories and the executive's built-in sections.
  function retrievalCandidates(input, { ownOnly = false } = {}) {
    const documents = visibleDocuments(input);
    const domains = JSON.parse(executive(input.executiveId).knowledge_domains);
    const builtin = ownOnly ? [] : builtinKnowledge.documents.filter(document => domains.includes(document.domain));
    const ids = documents.map(document => document.id);
    const placeholders = ids.map(() => '?').join(', ');
    const chunks = ids.length ? db.prepare(`SELECT * FROM chunks WHERE document_id IN (${placeholders})`).all(...ids) : [];
    for (const entry of visibleMemories(input).filter(memory => !memory.supersededBy)) {
      chunks.push({ document_id: entry.sourceId, content: memoryText(entry),
        memoryId: entry.id, memoryStatus: entry.status, eventDate: entry.date });
    }
    for (const document of builtin) {
      for (const content of document.chunks) chunks.push({ document_id: document.id, content, builtin: document });
    }
    for (const page of ownOnly ? [] : companyWiki().pages) {
      for (const content of page.chunks) chunks.push({ document_id: page.id, content, wiki: page });
    }
    return { documents, ids, placeholders, chunks };
  }
  // All texts that any person could retrieve; used to index in the background and to drop stale vectors.
  function allRetrievalTexts() {
    const texts = new Set(db.prepare('SELECT content FROM chunks').all().map(row => row.content));
    for (const { id } of db.prepare('SELECT id FROM executives').all()) {
      for (const entry of memoryRows(id)) if (!entry.supersededBy) texts.add(memoryText(entry));
    }
    for (const document of builtinKnowledge.documents) for (const content of document.chunks) texts.add(content);
    for (const page of companyWiki().pages) for (const content of page.chunks) texts.add(content);
    return texts;
  }
  const embeddingHash = (model, content) => createHash('sha256').update(`${model}\n${content}`).digest('hex');
  const vectorCache = new Map();
  const selectVector = db.prepare('SELECT vector FROM embeddings WHERE hash = ?');
  function cachedVector(model, content) {
    const hash = embeddingHash(model, content);
    if (vectorCache.has(hash)) return vectorCache.get(hash);
    const row = selectVector.get(hash);
    if (!row) return null;
    const bytes = row.vector;
    const vector = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    vectorCache.set(hash, vector);
    return vector;
  }
  return {
    builtinCatalog: () => builtinKnowledge.catalog,
    reloadCompanyWiki,
    companyWikiPages: () => companyWiki().pages.length,
    missingEmbeddings(model, input = null) {
      const texts = input ? new Set(retrievalCandidates(input).chunks.map(chunk => chunk.content)) : allRetrievalTexts();
      return [...texts].filter(content => !cachedVector(model, content));
    },
    saveEmbeddings(model, entries) {
      const insert = db.prepare('INSERT OR REPLACE INTO embeddings VALUES (?, ?, ?)');
      db.exec('BEGIN');
      try {
        for (const { content, vector } of entries) {
          insert.run(embeddingHash(model, content), model, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    // Removes vectors of deleted or superseded content and of other embedding models.
    pruneEmbeddings(model) {
      const current = new Set([...allRetrievalTexts()].map(content => embeddingHash(model, content)));
      const stale = db.prepare('SELECT hash FROM embeddings').all().map(row => row.hash).filter(hash => !current.has(hash));
      const remove = db.prepare('DELETE FROM embeddings WHERE hash = ?');
      db.exec('BEGIN');
      try {
        for (const hash of stale) { remove.run(hash); vectorCache.delete(hash); }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return stale.length;
    },
    embeddingCount(model) {
      return db.prepare('SELECT COUNT(*) AS count FROM embeddings WHERE model = ?').get(model).count;
    },
    retrieve(input, question, semantic = null, { ownOnly = false, limit = 5, withScore = false } = {}) {
      const { documents, ids, placeholders, chunks } = retrievalCandidates(input, { ownOnly });
      if (!chunks.length) return [];
      const allowed = new Map(documents.map(document => [document.id, document]));
      const videos = new Set(ids.length ? db.prepare(`SELECT document_id FROM originals WHERE document_id IN (${placeholders})
        AND (lower(filename) GLOB '*.mp4' OR lower(filename) GLOB '*.mov' OR
          lower(filename) GLOB '*.webm' OR lower(filename) GLOB '*.mkv')`).all(...ids)
        .map(original => original.document_id) : []);
      const sampledVideoTimestamps = new Map();
      for (const chunk of chunks) {
        if (!videos.has(chunk.document_id)) continue;
        const sampled = chunk.content.match(/Sampled frame timestamps:\s*([^\n]+)/)?.[1];
        if (!sampled) continue;
        const timestamps = Array.from(sampled.matchAll(/\b(\d{2,}:\d{2}:\d{2})\b/g), match => match[1]);
        sampledVideoTimestamps.set(chunk.document_id, [
          ...new Set([...(sampledVideoTimestamps.get(chunk.document_id) || []), ...timestamps]),
        ]);
      }
      const terms = tokenize(question);
      const distinctTerms = new Set(terms);
      // Built-in reference text is broad, so it must share several question terms to count as relevant.
      const builtinMinimum = Math.min(distinctTerms.size, Math.max(2, Math.ceil(distinctTerms.size * 0.4)));
      const frequencies = new Map();
      for (const chunk of chunks) {
        for (const term of new Set(tokenize(chunk.content))) {
          frequencies.set(term, (frequencies.get(term) || 0) + 1);
        }
      }
      const ranked = chunks.map(chunk => {
        const tokens = tokenize(chunk.content);
        const present = new Set(tokens);
        const score = terms.reduce((sum, term) => {
          const count = tokens.filter(token => token === term).length;
          return sum + (count ? (1 + Math.log(count)) * Math.log(1 + chunks.length / (frequencies.get(term) || 1)) : 0);
        }, 0) / Math.sqrt(Math.max(tokens.length, 1));
        const keyword = score > 0 && (!chunk.builtin || [...distinctTerms].filter(term => present.has(term)).length >= builtinMinimum)
          ? score : 0;
        const vector = semantic ? cachedVector(semantic.model, chunk.content) : null;
        const similarity = vector ? cosine(semantic.vector, vector) : null;
        const meaning = similarity !== null &&
          similarity >= semantic.minSimilarity + (chunk.builtin ? BUILTIN_SIMILARITY_MARGIN : 0);
        // A shared word alone is not relevance when the meaning is clearly unrelated.
        const noise = similarity !== null && similarity < KEYWORD_SIMILARITY_FLOOR;
        return { chunk, keyword: noise ? 0 : keyword, similarity, meaning };
      }).filter(item => item.keyword > 0 || item.meaning);
      // Hybrid relevance: keyword and meaning scores, each relative to the best candidate, count equally.
      const bestKeyword = Math.max(0, ...ranked.map(item => item.keyword));
      const bestSimilarity = Math.max(0, ...ranked.map(item => item.similarity ?? 0));
      const scored = ranked.map(({ chunk, keyword, similarity, meaning }) => {
        const relevance = semantic
          ? 0.5 * (bestKeyword ? keyword / bestKeyword : 0) + 0.5 * (bestSimilarity ? Math.max(0, similarity ?? 0) / bestSimilarity : 0)
          : keyword;
        const match = semantic ? { match: keyword > 0 && meaning ? 'hybrid' : meaning ? 'semantic' : 'keyword' } : {};
        if (chunk.builtin) {
          return { ...chunk, ...match, title: `Built-in: ${chunk.builtin.title}`, scope: 'builtin', score: relevance * BUILTIN_WEIGHT };
        }
        if (chunk.wiki) {
          return { ...chunk, ...match, title: `Company wiki: ${chunk.wiki.title}`, scope: 'wiki', date: chunk.wiki.updatedAt.slice(0, 10), score: relevance * WIKI_WEIGHT };
        }
        const date = chunk.eventDate || allowed.get(chunk.document_id).created_at.slice(0, 10);
        const age = Math.max(0, (Date.now() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
        return { ...chunk, ...match, date, title: allowed.get(chunk.document_id).title, scope: allowed.get(chunk.document_id).scope,
          score: relevance * (0.5 + 0.5 / (1 + age / 180)) };
      }).filter(chunk => chunk.score > 0).sort((a, b) => b.score - a.score);
      const selected = [];
      for (const chunk of scored) {
        if (selected.length === limit) break;
        if (chunk.builtin && selected.filter(item => item.builtin).length === BUILTIN_LIMIT) continue;
        if (chunk.wiki && selected.filter(item => item.wiki).length === WIKI_LIMIT) continue;
        selected.push(chunk);
      }
      return selected.map((chunk, index) => chunk.wiki ? {
        label: `S${index + 1}`, documentId: chunk.document_id, title: chunk.title, scope: 'wiki', text: chunk.content,
        date: chunk.date, wiki: true, website: companyWiki().website, pageSources: chunk.wiki.sources, hasOriginal: false,
        ...(chunk.match ? { match: chunk.match } : {}),
      } : chunk.builtin ? {
        label: `S${index + 1}`, documentId: chunk.document_id, title: chunk.title, scope: 'builtin',
        text: chunk.content, builtin: true, domain: chunk.builtin.domain, hasOriginal: false,
        ...(chunk.match ? { match: chunk.match } : {}),
      } : {
          label: `S${index + 1}`, documentId: chunk.document_id,
          title: chunk.title, scope: chunk.scope, text: chunk.content, date: chunk.date,
          hasOriginal: Boolean(allowed.get(chunk.document_id).hasOriginal),
          ...(chunk.match ? { match: chunk.match } : {}),
          ...(videos.has(chunk.document_id) ? {
            video: true,
            videoTimestamps: [...new Set([
              ...(sampledVideoTimestamps.get(chunk.document_id) || []),
              ...Array.from(chunk.content.matchAll(/\b(\d{2,}:\d{2}:\d{2})\b/g), match => match[1]),
            ])],
          } : {}),
          ...(chunk.memoryId ? { memoryId: chunk.memoryId, memoryStatus: chunk.memoryStatus } : {}),
          ...(withScore ? { score: chunk.score } : {}),
        });
    },
  };
}

// Built-in reference ranks below comparable uploaded evidence and never fills every source slot.
const BUILTIN_WEIGHT = 0.75;
// The company wiki is AI-compiled public website material: below uploaded evidence, above general reference.
const WIKI_WEIGHT = 0.85;
const WIKI_LIMIT = 3;
const BUILTIN_LIMIT = 3;
// Built-in sections are broad, so meaning alone must be a little stronger to count.
const BUILTIN_SIMILARITY_MARGIN = 0.05;
// On real mailboxes, off-topic keyword hits scored about 0.07 and genuine ones (names, acronyms) at least 0.24.
const KEYWORD_SIMILARITY_FLOOR = 0.15;
const STOP_WORDS = new Set(`a an the is are was were be been being to of and or in on for with my me i you your we our us it its this that
  these those what which who how why when where does do did can could should would will shall may might must about from by at as into than
  then so if not no but all any some there their they them he she his her has have had also just get got`.split(/\s+/));
// Light English suffix normalization so "discounting", "discounts" and "discount" match; numbers are kept intact.
function stem(term) {
  if (term.length <= 4 || /\d/.test(term)) return term;
  let result = term;
  if (result.endsWith('ies')) result = `${result.slice(0, -3)}y`;
  else if (result.endsWith('ing') && result.length > 6) result = result.slice(0, -3);
  else if (result.endsWith('ed') && result.length > 5) result = result.slice(0, -2);
  else if (result.endsWith('s') && !/(ss|us|is)$/.test(result)) result = result.slice(0, -1);
  return result.length > 4 && result.endsWith('e') ? result.slice(0, -1) : result;
}
function tokenize(value) {
  return (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter(term => term.length > 1 && !STOP_WORDS.has(term)).map(stem);
}
