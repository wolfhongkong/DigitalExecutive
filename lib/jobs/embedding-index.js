import { embedTexts } from '../embeddings.js';

// Keeps semantic-search vectors in sync with the store; state is reported by the setup status.
export function createEmbeddingIndex({ store, semanticSearch, provider, apiKey, fetcher }) {
  const state = { indexing: false, rerun: false, lastError: '', closed: false, run: Promise.resolve() };
  const embed = texts => embedTexts(texts, { config: semanticSearch, provider, apiKey, fetcher });
  if (semanticSearch.model) store.pruneEmbeddings(semanticSearch.model);

  // Indexes every retrievable passage in the background and drops vectors of deleted content.
  function refresh() {
    if (!semanticSearch.model || state.closed) return state.run;
    if (!semanticSearch.enabled) { store.pruneEmbeddings(semanticSearch.model); return state.run; }
    if (state.indexing) { state.rerun = true; return state.run; }
    state.indexing = true;
    state.run = (async () => {
      do {
        state.rerun = false;
        try {
          store.pruneEmbeddings(semanticSearch.model);
          const missing = store.missingEmbeddings(semanticSearch.model);
          if (missing.length) {
            const vectors = await embed(missing);
            if (state.closed) break;
            store.saveEmbeddings(semanticSearch.model, missing.map((content, index) => ({ content, vector: vectors[index] })));
          }
          state.lastError = '';
        } catch (error) {
          console.error('Semantic search indexing failed:', error);
          state.lastError = error.message;
        }
      } while (state.rerun);
      state.indexing = false;
    })();
    return state.run;
  }

  // Embeds the question and any not-yet-indexed visible passages; on failure retrieval falls back to keywords.
  async function query(input, question, related = []) {
    if (!semanticSearch.enabled) return null;
    try {
      const missing = [...new Set([input, ...related].flatMap(item => store.missingEmbeddings(semanticSearch.model, item)))];
      const [vector, ...vectors] = await embed([question, ...missing]);
      store.saveEmbeddings(semanticSearch.model, missing.map((content, index) => ({ content, vector: vectors[index] })));
      state.lastError = '';
      return { model: semanticSearch.model, vector, minSimilarity: semanticSearch.minSimilarity };
    } catch (error) {
      console.error('Semantic search failed; using keyword search for this question:', error);
      state.lastError = error.message;
      return null;
    }
  }

  return { state, refresh, query, close: () => { state.closed = true; } };
}
