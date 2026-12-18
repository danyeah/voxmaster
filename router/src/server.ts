import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { AgentStatus, LaunchResult } from './launch.js';
import {
  Candidate,
  ConflictError,
  InvalidInputError,
  Project,
  PublicProject,
  UnknownProjectError,
  publicProject,
} from './registry.js';
import { RouteMatch, TaskSchema } from './route.js';

export interface Deps {
  token: string;
  /** Read on every request so registry edits need no restart. Throws when the file is invalid. */
  loadProjects: () => Project[];
  route: (text: string, projects: Project[]) => Promise<RouteMatch | null>;
  /** Replaces one project's aliases in the registry file; throws InvalidInputError, UnknownProjectError or a registry error. */
  updateAliases: (id: string, aliases: string[]) => PublicProject;
  /** Root folder names and the folders under them that can still be added. Throws when the registry is invalid. */
  candidates: () => { roots: string[]; candidates: Candidate[] };
  /** Adds a project for a candidate folder; throws InvalidInputError, ConflictError or a registry error. */
  addProject: (cwd: string, name: string) => PublicProject;
  launcher: {
    launch(project: Project, task: string, key: string): Promise<{ result: LaunchResult; created: boolean }>;
    statuses(): Promise<Record<string, AgentStatus>>;
  };
}

const RouteBody = z.object({ text: z.string().min(1).max(4000) });
const LaunchBody = z.object({
  project: z.string().regex(/^[a-z0-9-]{1,32}$/),
  task: TaskSchema,
  key: z.string().min(1).max(200),
});

const ProjectId = z.string().regex(/^[a-z0-9-]{1,32}$/);
// strict: a body that tries to carry cwd, id or name is refused, not silently trimmed.
const AliasesBody = z.object({ aliases: z.array(z.string()) }).strict();
// cwd must still match a server-computed candidate exactly; the length cap only bounds the request.
const AddProjectBody = z.object({ cwd: z.string().max(4096), name: z.string().max(200) }).strict();

const digest = (value: string) => createHash('sha256').update(value).digest();

export function createApp(deps: Deps): express.Express {
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  const expected = digest(deps.token);

  app.get('/health', (_req, res) => {
    try {
      res.json({ ok: true, projects: deps.loadProjects().length });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e) });
    }
  });

  app.use((req, res, next) => {
    const header = req.header('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!timingSafeEqual(digest(presented), expected)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  });

  app.post('/route', async (req, res) => {
    const body = RouteBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'text must be 1-4000 characters' });
    let projects: Project[];
    try {
      projects = deps.loadProjects();
    } catch (e) {
      console.error('[route] registry invalid:', e);
      return res.status(500).json({ error: 'project registry is invalid' });
    }
    try {
      res.json({ match: await deps.route(body.data.text, projects) });
    } catch (e) {
      console.error('[route] llm failed:', e);
      res.status(502).json({ error: 'routing model unavailable' });
    }
  });

  app.post('/launch', async (req, res) => {
    const body = LaunchBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'invalid project, task or key' });
    let projects: Project[];
    try {
      projects = deps.loadProjects();
    } catch (e) {
      console.error('[launch] registry invalid:', e);
      return res.status(500).json({ error: 'project registry is invalid' });
    }
    const project = projects.find((p) => p.id === body.data.project);
    if (!project) return res.status(404).json({ error: 'unknown project' });
    try {
      const { result, created } = await deps.launcher.launch(project, body.data.task, body.data.key);
      res.status(created ? 201 : 200).json(result);
    } catch (e) {
      console.error('[launch] failed:', e);
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get('/agents/status', async (_req, res) => {
    try {
      res.json({ agents: await deps.launcher.statuses() });
    } catch (e) {
      console.error('[agents] status failed:', e);
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get('/projects', (_req, res) => {
    try {
      res.json({ projects: deps.loadProjects().map(publicProject) });
    } catch (e) {
      console.error('[projects] registry invalid:', e);
      res.status(500).json({ error: 'project registry is invalid' });
    }
  });

  app.put('/projects/:id/aliases', (req, res) => {
    const id = ProjectId.safeParse(req.params.id);
    const body = AliasesBody.safeParse(req.body);
    if (!id.success || !body.success) return res.status(400).json({ error: 'body must be { aliases: string[] }' });
    try {
      res.json({ project: deps.updateAliases(id.data, body.data.aliases) });
    } catch (e) {
      if (e instanceof UnknownProjectError) return res.status(404).json({ error: 'unknown project' });
      if (e instanceof InvalidInputError) return res.status(400).json({ error: e.message });
      console.error('[projects] alias update failed:', e);
      res.status(500).json({ error: 'project registry is invalid or not writable' });
    }
  });

  app.get('/projects/candidates', (_req, res) => {
    try {
      res.json(deps.candidates());
    } catch (e) {
      console.error('[projects] candidates failed:', e);
      res.status(500).json({ error: 'project registry is invalid' });
    }
  });

  app.post('/projects', (req, res) => {
    const body = AddProjectBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'body must be { cwd: string, name: string }' });
    try {
      res.status(201).json({ project: deps.addProject(body.data.cwd, body.data.name) });
    } catch (e) {
      if (e instanceof InvalidInputError) return res.status(400).json({ error: e.message });
      if (e instanceof ConflictError) return res.status(409).json({ error: e.message });
      console.error('[projects] add failed:', e);
      res.status(500).json({ error: 'project registry is invalid or not writable' });
    }
  });

  return app;
}
