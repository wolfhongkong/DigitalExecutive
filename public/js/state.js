// Workspace state shared by the UI modules.
export const app = {
  // Latest /api/state snapshot from the server.
  state: undefined,
  memoryContext: undefined,
  memoryState: undefined,
  memoryDocuments: [],
  profileId: 'alex',
  executiveId: 'alex-executive',
  executiveEditId: undefined,
  mode: 'public',
  conversationId: undefined,
  projectId: undefined,
  knowledgeCategory: 'all',
  busy: false,
  speakerReview: undefined,
  speakerQueue: [],
  selectedFiles: [],
  dreamingJobs: [],
};
try {
  const saved = JSON.parse(localStorage.getItem('ue-workspace') || 'null');
  if (saved) {
    app.profileId = saved.profileId || app.profileId;
    app.executiveId = saved.executiveId || app.executiveId;
    app.mode = ['public', 'enriched', 'twin'].includes(saved.mode) ? saved.mode : app.mode;
    app.conversationId = saved.conversationId;
    app.projectId = saved.projectId;
  }
} catch {}
