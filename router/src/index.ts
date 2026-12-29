import { loadConfig } from './config.js';
import { Launcher, execHc } from './launch.js';
import { basename } from 'node:path';
import { addProject, listCandidates, loadRegistry, updateAliases } from './registry.js';
import { routeText } from './route.js';
import { createApp } from './server.js';
import { AgentWatcher, followAgentEvents, ntfyPublisher } from './push.js';

const config = loadConfig(process.env);

// Fail fast at start: a broken registry should stop the service, not surface on the first voice note.
const initial = loadRegistry(config.PROJECTS_FILE);

const launcher = new Launcher({
  stateFile: config.STATE_FILE,
  agentBin: config.AGENT_BIN,
  run: execHc(config.HC_BIN),
});

const app = createApp({
  token: config.ROUTER_TOKEN,
  loadProjects: () => loadRegistry(config.PROJECTS_FILE),
  route: (text, projects) => routeText(text, projects, config.LLM_URL),
  updateAliases: (id, aliases) => updateAliases(config.PROJECTS_FILE, id, aliases),
  candidates: () => ({
    roots: config.PROJECT_ROOTS.map((root) => basename(root)),
    candidates: listCandidates(config.PROJECT_ROOTS, loadRegistry(config.PROJECTS_FILE)),
  }),
  addProject: (cwd, name) => addProject(config.PROJECTS_FILE, config.PROJECT_ROOTS, cwd, name),
  launcher,
});

if (config.NTFY_URL && config.NTFY_TOPIC && config.NTFY_TOKEN) {
  const watcher = new AgentWatcher({
    statuses: () => launcher.statuses(),
    launches: () => launcher.launches(),
    publish: ntfyPublisher({ url: config.NTFY_URL, topic: config.NTFY_TOPIC, token: config.NTFY_TOKEN }),
  });
  void watcher.refresh();
  followAgentEvents(config.HC_BIN, () => void watcher.refresh());
}

app.listen(config.PORT, '127.0.0.1', () => {
  console.log(`agent-router listening on 127.0.0.1:${config.PORT}`);
  console.log(`  projects: ${initial.length} (${config.PROJECTS_FILE})`);
  console.log(`  llm:      ${config.LLM_URL}`);
  console.log(`  agent:    ${config.AGENT_BIN}`);
  console.log(`  push:     ${config.NTFY_URL ? `${config.NTFY_URL} topic ${config.NTFY_TOPIC}` : '(off)'}`);
  console.log(`  roots:    ${config.PROJECT_ROOTS.join(', ') || '(none: adding projects is off)'}`);
});
