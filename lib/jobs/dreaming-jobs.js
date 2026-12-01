import { createKeyedQueue } from '../concurrency.js';
import { dreamDocuments } from '../dreaming.js';

const noSources = input => ({ status: 'no-sources', executiveId: input.executiveId, scope: input.mode,
  documents: 0, memories: 0, traits: 0, sourceMonths: 0 });

// Dreaming and general-knowledge extraction share one queue per executive.
export function createDreamingJobs({ store, ai, aiReady, concurrency, generalizer, onSettled = () => {} }) {
  const queue = createKeyedQueue();
  const jobs = new Set();
  const errors = new Map();

  function dream(input) {
    const job = { executiveId: input.executiveId, phase: 'queued', completedBatches: 0, totalBatches: 0 };
    jobs.add(job);
    return queue.enqueue(input.executiveId, async () => {
      errors.delete(input.executiveId);
      // Re-read at run time: the sources may have changed while this job was queued.
      const snapshot = store.dreamingSnapshot(input);
      if (!snapshot.documents.length) return noSources(input);
      job.startedAt = Date.now();
      job.lastBatchAt = job.startedAt;
      const findings = await dreamDocuments({ ...snapshot, ...ai, concurrency,
        onProgress: progress => {
          if (progress.completedBatches > job.completedBatches) job.lastBatchAt = Date.now();
          Object.assign(job, progress);
        } });
      job.phase = 'saving';
      return store.saveDream(snapshot, findings);
    }, {
      onError: error => {
        console.error('Automatic Dreaming failed:', error);
        errors.set(input.executiveId, { executiveId: input.executiveId, scope: input.mode, error: error.message });
      },
      onSettled: () => { jobs.delete(job); onSettled(); },
    });
  }

  function queueDream(input) {
    if (!store.dreamingSnapshot(input).documents.length) return noSources(input);
    errors.delete(input.executiveId);
    dream(input);
    return { status: 'queued', executiveId: input.executiveId, scope: input.mode };
  }

  function generalize(source) {
    if (!aiReady()) return;
    const executiveId = source.executive_id;
    queue.enqueue(executiveId, async () => {
      const executive = store.context({ executiveId, profileId: source.profile_id, mode: 'public' });
      const knowledge = await generalizer({ executive, document: source, ...ai });
      if (knowledge && store.insertGeneralKnowledge(source.id, source.content, knowledge)) {
        queueDream({ executiveId, profileId: source.profile_id, mode: 'public' });
      }
    }, {
      onError: error => {
        console.error('General knowledge extraction failed:', error);
        errors.set(executiveId, { executiveId, scope: 'public', error: `General knowledge extraction failed: ${error.message}` });
      },
    });
  }

  // Newly published sources start Dreaming; private ones also feed general-knowledge extraction.
  function dreamAbout(ids) {
    if (!ids.length) return [{ status: 'pending-speaker-review' }];
    return ids.map(id => {
      const source = store.document(id);
      const queued = queueDream({ executiveId: source.executive_id, profileId: source.profile_id, mode: source.scope });
      if (source.scope !== 'public') generalize(source);
      return queued;
    });
  }

  return { queue, jobs, errors, queueDream, dreamAbout };
}
