// Entry point: wires every feature module, then loads the workspace.
import { app } from './state.js';
import { initCore, loadState, run, setBusy } from './core.js';
import { initDreaming, pollDreaming, renderDreamingIndicator } from './dreaming.js';
import { initSetup } from './setup.js';
import { initCompany } from './company.js';
import { initWorkspace } from './workspace.js';
import { initChat } from './chat.js';
import { initMemory } from './memory.js';
import { initUsers } from './users.js';
import { initUpload } from './upload.js';
import { initExecutives } from './executives.js';
import { initSpeakers } from './speakers.js';
import { initOrgChart } from './org-chart.js';

initCore();
initSetup();
initCompany();
initMemory();
initDreaming();
initWorkspace();
initUsers();
initUpload();
initExecutives();
initSpeakers();
initChat();
initOrgChart();
setBusy(true);
run(async () => {
  await loadState();
  setBusy(false);
  renderDreamingIndicator();
  if (app.state.dreaming?.status) {
    await pollDreaming();
  }
})();
