import { text } from '../lib/input.js';
import { HANDLED } from '../lib/http.js';
import { ingestDocument, DOCUMENT_LIMITS, validateDocumentInput } from '../lib/documents.js';
import { retainUpload, sendOriginal } from '../lib/originals.js';
import { recordingSegments } from '../lib/recordings.js';

// Sources created by an upload start Dreaming unless they first need speaker review.
export const uploadedSource = result => result.needsSpeakerReview ? [] : [result.id];

export function documentRoutes(app) {
  const { store, locks } = app;

  // Text with a timestamped transcript is stored as a recording so its speakers can be reviewed.
  function insertSource(input, content, original, recording) {
    return recording
      ? store.insertRecording({ ...input, content, original }, recordingSegments(content))
      : store.insertDocument({ ...input, content, original });
  }

  return [
    { method: 'POST', path: '/api/files', body: 'stream', dreamSources: uploadedSource, async handler({ request, input }) {
      input.scope = store.uploadScope(input);
      store.context({ ...input, mode: 'public' });
      validateDocumentInput(input);
      return locks.run('document', 'Another document is being extracted. Please retry after it finishes.', () =>
        retainUpload(request, app.directory, input.filename, DOCUMENT_LIMITS.bytes, async (stream, original) => {
          const { content, warnings } = await ingestDocument(stream, input, { ...app.ai, model: app.videoModel });
          return {
            ...insertSource(input, content, original(), content.includes('\nTIMESTAMPED SPEECH TRANSCRIPT\n')),
            characters: content.length, warnings,
          };
        }));
    } },
    { method: 'GET', path: '/api/documents', handler: ({ input }) => store.visibleDocuments(input) },
    { method: 'POST', path: '/api/documents', dreamSources: uploadedSource, handler({ input }) {
      input.scope = store.uploadScope(input);
      const content = text(input.content, 'Document text', 200_000);
      return insertSource(input, content, undefined, content.includes('TIMESTAMPED SPEECH TRANSCRIPT\n'));
    } },
    { method: 'GET', path: '/api/documents/:id/original', async handler({ request, response, params }) {
      await sendOriginal(request, response, store.original(params.id));
      return HANDLED;
    } },
    { method: 'GET', path: '/api/documents/:id', handler: ({ params }) => store.document(params.id) },
    { method: 'DELETE', path: '/api/documents/:id', handler({ params }) {
      store.deleteDocument(params.id);
      return { deleted: true };
    } },
  ];
}
