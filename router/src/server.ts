import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { LaunchResult } from './launch.js';
import { Project } from './registry.js';
import { RouteMatch, TaskSchema } from './route.js';

export interface Deps {
  token: string;
  /** Read on every request so registry edits need no restart. Throws when the file is invalid. */
  loadProjects: () => Project[];
  route: (text: string, projects: Project[]) => Promise<RouteMatch | null>;
  launcher: {
    launch(project: Project, task: string, key: string): Promise<{ result: LaunchResult; created: boolean }>;
  };
}

const RouteBody = z.object({ text: z.string().min(1).max(4000) });
const LaunchBody = z.object({
  project: z.string().regex(/^[a-z0-9-]{1,32}$/),
  task: TaskSchema,
  key: z.string().min(1).max(200),
});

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

  return app;
}
