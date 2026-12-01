import { InputError } from '../lib/input.js';
import { HANDLED } from '../lib/http.js';
import { ingestVideo, recordingFrame, recordingSample, VIDEO_LIMITS } from '../lib/video.js';
import { diarizeRecording } from '../lib/diarization.js';
import { retainUpload } from '../lib/originals.js';
import { expectedSpeakerCount, validateFingerprints, clusterFingerprintTurns } from '../lib/voice-fingerprints.js';
import { isMediaFile, isVideoFile } from '../lib/media.js';
import { uploadedSource } from './documents.js';

export function recordingRoutes(app) {
  const { store, locks, fingerprints, fingerprinter, provider } = app;

  async function uploadRecording({ request, input, stream }) {
    if (request.headers['x-participants']) {
      try { input.participants = decodeURIComponent(request.headers['x-participants']); }
      catch { throw new InputError('Invalid participant header encoding.'); }
    }
    input.scope = store.uploadScope(input);
    input.expectedSpeakers = expectedSpeakerCount(input.expectedSpeakers);
    store.context({ ...input, mode: 'public' });
    const reviewSpeakers = input.reviewSpeakers !== 'false';
    return locks.run('recording', 'Another video/audio recording is being analyzed. Please retry after it finishes.', () =>
      retainUpload(request, app.directory, input.filename, VIDEO_LIMITS.bytes, async (upload, original) => {
        const analysis = await ingestVideo({
          stream: upload, input, ...app.ai, model: app.videoModel,
          trackSpeakers: reviewSpeakers && provider.transcriptionMode === 'gemini',
          allowPartial: reviewSpeakers,
          fingerprints: { ...fingerprints, expectedSpeakers: input.expectedSpeakers }, fingerprinter,
          onProgress: input.progress === 'true' ? progress => stream.write({ type: 'progress', ...progress }) : undefined,
        });
        return {
          ...(reviewSpeakers
            ? store.insertRecording({ ...input, content: analysis.content, original: original() }, analysis.segments, analysis.trackingError,
              analysis.warnings.filter(warning => warning !== analysis.trackingError))
            : store.insertDocument({ ...input, content: analysis.content, original: original() })),
          duration: analysis.duration, frames: analysis.frames, hasAudio: analysis.hasAudio,
          warnings: analysis.warnings,
        };
      }));
  }

  return [
    { method: 'POST', path: '/api/videos', body: 'stream', dreamSources: uploadedSource, handler: uploadRecording },
    { method: 'POST', path: '/api/media', body: 'stream', dreamSources: uploadedSource, handler: uploadRecording },
    { method: 'GET', path: '/api/documents/:id/voice-sample', async handler({ response, params, input }) {
      const original = store.original(params.id);
      if (!isMediaFile(original.filename)) throw new InputError('A retained audio/video recording is required for voice samples.');
      if (!input.start?.trim() || !input.end?.trim()) throw new InputError('Voice sample start and end times are required.');
      const sample = await locks.run('sample', 'Another voice sample is being extracted. Please retry.',
        () => recordingSample(original.path, Number(input.start), Number(input.end)));
      response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': sample.length });
      response.end(sample);
      return HANDLED;
    } },
    { method: 'GET', path: '/api/documents/:id/frame', async handler({ response, params, input }) {
      const original = store.original(params.id);
      if (!isVideoFile(original.filename)) throw new InputError('A retained video is required to show a frame.');
      if (!input.seconds?.trim()) throw new InputError('Frame time is required.');
      const frame = await locks.run('frame', 'Another frame is being extracted. Please retry.',
        () => recordingFrame(original.path, Number(input.seconds)));
      response.writeHead(200, { 'Content-Type': 'image/jpeg' });
      response.end(frame);
      return HANDLED;
    } },
    { method: 'POST', path: '/api/documents/:id/speaker-groups', handler({ params: { id }, input }) {
      if (!fingerprints.enabled) throw new InputError('Enable SpeechBrain voice fingerprinting to regroup locally.', 503);
      return locks.run('recording', 'Another recording is being analyzed. Retry after it finishes.', async () => {
        const review = store.recordingReview(id);
        const expectedSpeakers = expectedSpeakerCount(input.expectedSpeakers);
        const config = { ...fingerprints, expectedSpeakers };
        const evidence = store.fingerprintInputs(id);
        const segments = evidence.complete
          ? clusterFingerprintTurns(evidence.segments, validateFingerprints(evidence.entries, evidence.entries.map(entry => entry.index)), config)
          : await fingerprinter({ path: store.original(id).path, segments: evidence.segments, config });
        if (!segments.some(segment => segment.speakerId)) throw new InputError('No usable voice groups were found. Try a different speaker count or review the audio quality.');
        return store.saveSpeakerTracks(id, segments, review.segments, { expectedSpeakers });
      });
    } },
    { method: 'POST', path: '/api/documents/:id/speaker-tracks', handler({ params: { id }, input }) {
      const review = store.recordingReview(id);
      const expectedSpeakers = expectedSpeakerCount(input.expectedSpeakers === undefined ? review.expectedSpeakers : input.expectedSpeakers);
      const original = store.original(id);
      if (!isMediaFile(original.filename)) throw new InputError('Speaker tracking requires the retained original audio/video, not a text export.');
      return locks.run('recording', 'Another recording is being analyzed. Please retry after it finishes.', async () => {
        const segments = await diarizeRecording({
          path: original.path, segments: review.segments, ...app.ai,
          hasVideo: isVideoFile(original.filename),
          allowPartial: true,
          fingerprints: { ...fingerprints, expectedSpeakers }, fingerprinter,
        });
        return store.saveSpeakerTracks(id, segments, review.segments, { expectedSpeakers });
      });
    } },
    { method: 'GET', path: '/api/documents/:id/speakers', handler: ({ params }) => store.recordingReview(params.id) },
    // A draft only saves assignments; publishing creates the attributed sources, which then start Dreaming.
    { method: 'POST', path: '/api/documents/:id/speakers',
      dreamSources: (result, input) => input.draft === true ? null : result.generated.map(item => item.documentId),
      async handler({ params: { id }, input }) {
        let result = input.draft === true ? store.saveRecordingReview(id, input.assignments) : store.publishRecording(id, input.assignments);
        const voiceProfileWarning = await app.rememberVoices(id);
        if (voiceProfileWarning) result = { ...result, voiceProfileWarning };
        return result;
      } },
  ];
}
