import { createKeyedQueue } from '../concurrency.js';
import { dreamDocuments, describeSoul } from '../dreaming.js';

const noSources = input => ({ status: 'no-sources', executiveId: input.executiveId, scope: input.mode,
  documents: 0, memories: 0, traits: 0, sourceMonths: 0 });

// Dreaming and general-knowledge extraction share one queue per executive.
export function createDreamingJobs({ store, ai, aiReady, concurrency, generalizer, onSettled = () => {} }) {
  const queue = createKeyedQueue();
  const jobs = new Set();
  const errors = new Map();
  const recent = [];
  let nextId = 0;

  function enqueueJob(input, kind, task) {
    const job = { id: ++nextId, executiveId: input.executiveId, kind, phase: 'queued',
      queuedAt: Date.now(), completedBatches: 0, totalBatches: 0 };
    jobs.add(job);
    return queue.enqueue(input.executiveId, async () => {
      job.startedAt = Date.now();
      job.phaseStartedAt = job.startedAt;
      const result = await task(job);
      job.phase = 'completed';
      job.outcome = result.status;
      for (const key of ['documents', 'memories', 'traits']) {
        if (result[key] !== undefined) job[key] = result[key];
      }
      return result;
    }, {
      onError: error => {
        job.phase = 'failed';
        job.error = error.message;
        const label = kind === 'generalize' ? 'General knowledge extraction' : 'Automatic Dreaming';
        console.error(`${label} failed:`, error);
        errors.set(input.executiveId, { executiveId: input.executiveId, scope: input.mode,
          error: kind === 'generalize' ? `${label} failed: ${error.message}` : error.message });
      },
      onSettled: () => {
        job.finishedAt = Date.now();
        recent.unshift({ ...job });
        recent.length = Math.min(recent.length, 20);
        jobs.delete(job);
        if (kind === 'dream') onSettled();
      },
    });
  }

  function dream(input) {
    return enqueueJob(input, 'dream', async job => {
      errors.delete(input.executiveId);
      // Re-read at run time: the sources may have changed while this job was queued.
      const snapshot = store.dreamingSnapshot(input);
      if (!snapshot.documents.length) return noSources(input);
      job.documents = snapshot.documents.length;
      job.lastBatchAt = job.startedAt;
      const findings = await dreamDocuments({ ...snapshot, ...ai, concurrency,
        onProgress: progress => {
          if (progress.completedBatches > job.completedBatches) job.lastBatchAt = Date.now();
          Object.assign(job, progress);
        } });
      job.phase = 'describing';
      job.phaseStartedAt = Date.now();
      const description = await describeSoul({ executive: snapshot.executive, findings: [...snapshot.traits, ...findings], ...ai });
      job.phase = 'saving';
      job.phaseStartedAt = Date.now();
      return store.saveDream(snapshot, findings, description);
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
    enqueueJob({ executiveId, mode: 'public' }, 'generalize', async job => {
      job.phase = 'extracting';
      job.documents = 1;
      const executive = store.context({ executiveId, profileId: source.profile_id, mode: 'public' });
      const knowledge = await generalizer({ executive, document: source, ...ai });
      if (knowledge && store.insertGeneralKnowledge(source.id, source.content, knowledge)) {
        queueDream({ executiveId, profileId: source.profile_id, mode: 'public' });
        return { status: 'generated', documents: 1 };
      }
      return { status: 'no-new-knowledge', documents: 1 };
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

  function status() {
    const positions = new Map();
    return { jobs: [...jobs].map(job => {
      const queuePosition = (positions.get(job.executiveId) || 0) + 1;
      positions.set(job.executiveId, queuePosition);
      return { ...job, queuePosition };
    }), errors: [...errors.values()], recent: [...recent] };
  }

  return { queue, jobs, errors, queueDream, dreamAbout, status };
}
