import { InputError, text } from '../input.js';
import { recordingSegments, validateAssignments } from '../recordings.js';
import { validateFingerprints, expectedSpeakerCount } from '../voice-fingerprints.js';

export function createRecordingStore(ctx) {
  const { db, voiceIdentityThreshold, store, profile, executive, insertDocument, syncMemory, syncDreamSoul } = ctx;
  function splitVoiceData(segments) {
    const embeddings = {};
    const clean = segments.map(({ voiceFingerprint, ...segment }, index) => {
      if (voiceFingerprint && segment.end - segment.start >= 2 &&
          !segments.some((other, position) => position !== index && other.start < segment.end && segment.start < other.end)) {
        if (voiceFingerprint.model !== 'speechbrain/spkrec-ecapa-voxceleb') throw new InputError('Unsupported voice fingerprint model.');
        const vector = validateFingerprints([{ index, embedding: voiceFingerprint.embedding }], [index]).get(index);
        if (vector) embeddings[index] = { model: voiceFingerprint.model, embedding: vector };
      }
      return segment;
    });
    return { clean, embeddings };
  }
  // Confirmed voice samples are shared by all users, regardless of who uploaded the recording.
  function voiceSuggestions(segments, embeddings, { excludeDocumentId = '', diagnostics = false } = {}) {
    const references = new Map();
    for (const sample of db.prepare('SELECT * FROM voice_samples WHERE document_id != ? ORDER BY duration DESC, document_id, segment_index').all(excludeDocumentId)) {
      const key = `${sample.executive_id}:${sample.model}`;
      if (!references.has(key)) references.set(key, { id: sample.executive_id, model: sample.model, recordings: new Map() });
      const recordings = references.get(key).recordings;
      if (!recordings.has(sample.document_id)) recordings.set(sample.document_id, []);
      if (recordings.get(sample.document_id).length < 5) recordings.get(sample.document_id).push(JSON.parse(sample.embedding));
    }
    const matches = segments.map((segment, index) => {
      const sample = embeddings[index];
      if (!sample) return { status: 'no-fingerprint', executiveId: null };
      const scores = [...references.values()].filter(reference => reference.model === sample.model).map(reference => {
        const recordings = [...reference.recordings.values()].map(vectors => vectors.map(vector =>
          sample.embedding.reduce((sum, value, position) => sum + value * vector[position], 0)));
        return { id: reference.id, score: Math.max(...recordings.map(similarities => {
          const ordered = [...similarities].sort((first, second) => first - second);
          return ordered.length < 3 ? ordered[0] : ordered[Math.floor((ordered.length - 1) / 2)];
        })),
          strongest: Math.max(...recordings.flat()) };
      }).sort((a, b) => b.score - a.score);
      if (!scores.length) return { status: 'no-references', executiveId: null };
      const best = scores[0];
      const competitorScore = scores.length > 1 ? Math.max(...scores.slice(1).map(candidate => candidate.strongest)) : null;
      const status = best.score < voiceIdentityThreshold ? 'below-threshold'
        : competitorScore !== null && best.score - competitorScore < 0.1 ? 'ambiguous' : 'matched';
      return { status, executiveId: status === 'matched' ? best.id : null, candidateId: best.id,
        score: best.score, competitorScore, threshold: voiceIdentityThreshold, requiredMargin: 0.1 };
    });
    const groups = new Map();
    for (const [index, segment] of segments.entries()) {
      if (!segment.speakerId) continue;
      if (!groups.has(segment.speakerId)) groups.set(segment.speakerId, []);
      groups.get(segment.speakerId).push(index);
    }
    for (const indices of groups.values()) {
      const confident = indices.filter(index => matches[index].status === 'matched');
      const identities = new Set(confident.map(index => matches[index].executiveId));
      if (confident.length < 2 || identities.size !== 1) continue;
      const id = matches[confident[0]].executiveId;
      for (const index of indices) {
        const match = matches[index];
        if (match.status !== 'below-threshold' || match.candidateId !== id ||
            (match.competitorScore !== null && match.score - match.competitorScore < match.requiredMargin)) continue;
        const support = confident.map(other => embeddings[index].embedding.reduce((sum, value, position) =>
          sum + value * embeddings[other].embedding[position], 0));
        const groupScore = Math.min(...support);
        if (groupScore < voiceIdentityThreshold) continue;
        matches[index] = { ...match, status: 'group-supported', executiveId: id, groupScore };
      }
    }
    return diagnostics ? matches : matches.map(match => match.executiveId);
  }
  function storeAssignedVoices(review, assignments) {
    db.prepare('DELETE FROM voice_samples WHERE document_id = ?').run(review.id);
    const row = db.prepare('SELECT voice_embeddings FROM recording_reviews WHERE document_id = ?').get(review.id);
    const embeddings = JSON.parse(row?.voice_embeddings || '{}');
    const insert = db.prepare('INSERT INTO voice_samples VALUES (?, ?, ?, ?, ?, ?, ?)');
    const candidates = assignments.map((id, index) => ({ id, index }))
      .filter(item => item.id && embeddings[item.index])
      .sort((a, b) => review.segments[b.index].end - review.segments[b.index].start -
        (review.segments[a.index].end - review.segments[a.index].start));
    for (const id of new Set(candidates.map(candidate => candidate.id))) {
      const group = candidates.filter(candidate => candidate.id === id);
      const ranked = group.map(candidate => {
        const similarities = group.filter(other => other.index !== candidate.index).map(other =>
          embeddings[candidate.index].embedding.reduce((sum, value, position) =>
            sum + value * embeddings[other.index].embedding[position], 0)).sort((first, second) => first - second);
        return { ...candidate, consistency: similarities.length ? similarities[Math.floor((similarities.length - 1) / 2)] : 1 };
      }).filter(candidate => group.length < 3 || candidate.consistency >= 0.45)
        .sort((first, second) => second.consistency - first.consistency).slice(0, 5);
      for (const { index } of ranked) {
        const sample = embeddings[index];
        insert.run(review.id, index, review.profileId, id, sample.model, JSON.stringify(sample.embedding),
          Math.min(8, review.segments[index].end - review.segments[index].start));
      }
    }
  }
  return {
    insertRecording(input, segments, trackingError = '', warnings = []) {
      db.exec('BEGIN');
      try {
        const item = insertDocument(input);
        const { clean, embeddings } = splitVoiceData(segments);
        const suggestions = voiceSuggestions(clean, embeddings);
        db.prepare('DELETE FROM chunks WHERE document_id = ?').run(item.id);
        db.prepare(`INSERT INTO recording_reviews (document_id, segments, assignments, generated, tracking_error, analysis_warnings,
          voice_embeddings, voice_suggestions, assignments_reviewed, expected_speakers) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`).run(
          item.id, JSON.stringify(clean), JSON.stringify(suggestions), '[]', trackingError, JSON.stringify(warnings),
          JSON.stringify(embeddings), JSON.stringify(suggestions), expectedSpeakerCount(input.expectedSpeakers),
        );
        db.exec('COMMIT');
        return { ...item, needsSpeakerReview: true };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    recordingReview(id) {
      const document = db.prepare('SELECT * FROM documents WHERE id = ?').get(text(id, 'Document ID'));
      if (!document) throw new InputError('Document not found.', 404);
      let review = db.prepare('SELECT * FROM recording_reviews WHERE document_id = ?').get(document.id);
      if (!review) {
        const segments = recordingSegments(document.content);
        review = { segments: JSON.stringify(segments), assignments: JSON.stringify(segments.map(() => null)), generated: '[]' };
      }
      const original = db.prepare('SELECT filename FROM originals WHERE document_id = ?').get(document.id);
      return {
        id: document.id, title: document.title, scope: document.scope, profileId: document.profile_id,
        segments: JSON.parse(review.segments), assignments: JSON.parse(review.assignments),
        generated: JSON.parse(review.generated),
        trackingError: review.tracking_error || '',
        warnings: JSON.parse(review.analysis_warnings || '[]'),
        voiceSuggestions: JSON.parse(review.voice_suggestions || '[]'),
        voiceDiagnostics: voiceSuggestions(JSON.parse(review.segments),
          JSON.parse(review.voice_embeddings || '{}'), { excludeDocumentId: document.id, diagnostics: true }),
        hasVoiceFingerprints: Object.keys(JSON.parse(review.voice_embeddings || '{}')).length > 0,
        assignmentsReviewed: review.assignments_reviewed === 1,
        expectedSpeakers: review.expected_speakers ?? null,
        hasOriginal: Boolean(original), originalFilename: original?.filename,
      };
    },
    publishRecording(id, assignments) {
      const review = store.recordingReview(id);
      validateAssignments(assignments, review.segments);
      const targets = [...new Set(assignments.filter(Boolean))].map(executive);
      const original = db.prepare('SELECT * FROM originals WHERE document_id = ?').get(id);
      const generated = [];
      db.exec('BEGIN');
      try {
        for (const target of targets) {
          const existing = review.generated.find(item => item.executiveId === target.id);
          const content = [
            `Recording source: ${review.title}`,
            `Speech attributed to ${target.name} by the user (unverified). Only user-assigned segments are included.`,
            'Other speakers, unknown speech and visual observations are excluded. Verify machine transcription and speaker assignments against the original.',
            ...(review.segments.some(segment => segment.speakerId)
              ? ['Anonymous speaker groups were suggested by AI and mapped to executives by the user. Repeated-voice matches are unverified, not proof of identity.'] : []),
            ...review.segments.flatMap((segment, index) => assignments[index] === target.id
              ? [`[${segment.start.toFixed(2)}s - ${segment.end.toFixed(2)}s] Speaker: ${target.name} (user-labeled): ${segment.text}`] : []),
          ].join('\n');
          if (existing) db.prepare('DELETE FROM documents WHERE id = ?').run(existing.documentId);
          const item = insertDocument({
            executiveId: target.id, profileId: review.profileId,
            scope: target.owner_id === review.profileId ? 'twin' : 'enriched', title: `${review.title.slice(0, 110)} - ${target.name}`, content,
            ...(original ? { original: { storageName: original.storage_name, filename: original.filename, bytes: original.bytes } } : {}),
          }, existing?.documentId);
          generated.push({ executiveId: target.id, documentId: item.id });
        }
        for (const item of review.generated) {
          if (!targets.some(target => target.id === item.executiveId)) db.prepare('DELETE FROM documents WHERE id = ?').run(item.documentId);
        }
        db.prepare('DELETE FROM chunks WHERE document_id = ?').run(id);
        db.prepare(`INSERT INTO recording_reviews (document_id, segments, assignments, generated) VALUES (?, ?, ?, ?)
          ON CONFLICT(document_id) DO UPDATE SET assignments = excluded.assignments, generated = excluded.generated`).run(
          id, JSON.stringify(review.segments), JSON.stringify(assignments), JSON.stringify(generated),
        );
        storeAssignedVoices(review, assignments);
        db.prepare('UPDATE recording_reviews SET remember_voices = 1, assignments_reviewed = 1 WHERE document_id = ?').run(id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const target of new Set([...targets.map(item => item.id), ...review.generated.map(item => item.executiveId)])) {
        syncMemory(target);
        syncDreamSoul(target);
      }
      return { generated, assignedSegments: assignments.filter(Boolean).length };
    },
    saveRecordingReview(id, assignments) {
      const review = store.recordingReview(id);
      validateAssignments(assignments, review.segments, false);
      for (const target of new Set(assignments.filter(Boolean))) executive(target);
      db.exec('BEGIN');
      try {
      db.prepare(`INSERT INTO recording_reviews (document_id, segments, assignments, generated) VALUES (?, ?, ?, ?)
        ON CONFLICT(document_id) DO UPDATE SET assignments = excluded.assignments`).run(
        id, JSON.stringify(review.segments), JSON.stringify(assignments), JSON.stringify(review.generated),
      );
      storeAssignedVoices(review, assignments);
      db.prepare('UPDATE recording_reviews SET remember_voices = 1, assignments_reviewed = 1 WHERE document_id = ?').run(id);
      db.exec('COMMIT');
      return { saved: true };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    rememberRecordingVoices(id, segments, expectedReview) {
      const review = store.recordingReview(id);
      if (!review.assignmentsReviewed || !review.assignments.some(Boolean)) throw new InputError('Save or publish confirmed speaker assignments before building voice profiles.');
      if (JSON.stringify(review.segments) !== JSON.stringify(expectedReview.segments) ||
          JSON.stringify(review.assignments) !== JSON.stringify(expectedReview.assignments)) {
        throw new InputError('This recording changed during fingerprint extraction. Reopen its review and try again.', 409);
      }
      const { clean, embeddings } = splitVoiceData(segments);
      if (JSON.stringify(clean) !== JSON.stringify(review.segments)) throw new InputError('Fingerprint extraction must preserve the reviewed transcript and speaker groups.');
      if (!Object.keys(embeddings).some(index => review.assignments[index])) throw new InputError('No usable fingerprints were found for confirmed speakers.');
      const previous = JSON.parse(db.prepare('SELECT voice_embeddings FROM recording_reviews WHERE document_id = ?').get(id).voice_embeddings);
      const merged = { ...previous, ...embeddings };
      for (const [index, segment] of clean.entries()) {
        if (segment.speakerId && !embeddings[index]) delete merged[index];
      }
      const suggestions = voiceSuggestions(clean, merged, { excludeDocumentId: id });
      db.exec('BEGIN');
      try {
        db.prepare('UPDATE recording_reviews SET voice_embeddings = ?, voice_suggestions = ?, remember_voices = 1 WHERE document_id = ?')
          .run(JSON.stringify(merged), JSON.stringify(suggestions), id);
        storeAssignedVoices(review, review.assignments);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return store.recordingReview(id);
    },
    missingVoiceFingerprints(id) {
      const review = store.recordingReview(id);
      const row = db.prepare('SELECT voice_embeddings FROM recording_reviews WHERE document_id = ?').get(id);
      const embeddings = JSON.parse(row?.voice_embeddings || '{}');
      return review.segments.some((segment, index) => review.assignments[index] && segment.speakerId && !embeddings[index] &&
        segment.end - segment.start >= 2 &&
        !review.segments.some((other, position) => position !== index && other.start < segment.end && segment.start < other.end));
    },
    fingerprintInputs(id) {
      const review = store.recordingReview(id);
      const row = db.prepare('SELECT voice_embeddings FROM recording_reviews WHERE document_id = ?').get(id);
      const embeddings = JSON.parse(row?.voice_embeddings || '{}');
      const segments = review.segments.map((segment, index) => ({ ...segment,
        speakerId: segment.speakerId || (embeddings[index] || segment.speakerIssue?.startsWith('Voice fingerprint') ? 'voice-candidate' : null),
      }));
      const eligible = segments.map((segment, index) => ({ ...segment, index })).filter(segment => segment.speakerId &&
        segment.end - segment.start >= 2 && !segments.some((other, index) => index !== segment.index && other.start < segment.end && segment.start < other.end));
      const entries = eligible.filter(segment => embeddings[segment.index]).map(segment => ({ index: segment.index,
        embedding: embeddings[segment.index].embedding }));
      return { segments, entries, complete: entries.length === eligible.length };
    },
    saveSpeakerTracks(id, segments, expectedSegments, options = {}) {
      const review = store.recordingReview(id);
      if (JSON.stringify(review.segments) !== JSON.stringify(expectedSegments)) {
        throw new InputError('This recording changed during speaker analysis. Reopen its review and try again.', 409);
      }
      const trackingError = [...new Set(segments.map(segment => segment.speakerIssue).filter(Boolean))].join('\n');
      const { clean, embeddings } = splitVoiceData(segments);
      const suggestions = voiceSuggestions(clean, embeddings, { excludeDocumentId: id });
      const row = db.prepare('SELECT assignments_reviewed FROM recording_reviews WHERE document_id = ?').get(id);
      const assignments = row?.assignments_reviewed === 0 ? suggestions : review.assignments;
      db.exec('BEGIN');
      try {
      db.prepare(`INSERT INTO recording_reviews (document_id, segments, assignments, generated, tracking_error, voice_embeddings, voice_suggestions)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(document_id) DO UPDATE SET segments = excluded.segments,
        tracking_error = excluded.tracking_error, assignments = excluded.assignments,
        voice_embeddings = excluded.voice_embeddings, voice_suggestions = excluded.voice_suggestions, remember_voices = 0`).run(
        id, JSON.stringify(clean), JSON.stringify(assignments), JSON.stringify(review.generated), trackingError,
        JSON.stringify(embeddings), JSON.stringify(suggestions),
      );
      db.prepare('DELETE FROM voice_samples WHERE document_id = ?').run(id);
      if (options.expectedSpeakers !== undefined) {
        db.prepare('UPDATE recording_reviews SET expected_speakers = ? WHERE document_id = ?')
          .run(expectedSpeakerCount(options.expectedSpeakers), id);
      }
      db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return store.recordingReview(id);
    },
    voiceProfiles(profileId) {
      profile(profileId);
      return db.prepare(`SELECT executive_id AS executiveId, executives.name, count(*) AS samples FROM voice_samples
        JOIN executives ON executives.id = voice_samples.executive_id
        GROUP BY executive_id ORDER BY executives.name`).all();
    },
    forgetVoices(profileId) {
      profile(profileId);
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM voice_samples').run();
        for (const row of db.prepare('SELECT * FROM recording_reviews WHERE assignments_reviewed = 0').all()) {
          const suggestions = JSON.parse(row.voice_suggestions);
          const assignments = JSON.parse(row.assignments).map((id, index) => id === suggestions[index] ? null : id);
          db.prepare('UPDATE recording_reviews SET assignments = ? WHERE document_id = ?').run(JSON.stringify(assignments), row.document_id);
        }
        db.prepare(`UPDATE recording_reviews SET remember_voices = 0, voice_embeddings = '{}', voice_suggestions = '[]'`).run();
        db.exec('COMMIT');
        return { forgotten: true };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
