import { z } from 'zod';
import { config } from './config.js';
import { LaunchAgentAction, sanitizeAction } from './actions.js';

const AgentLaunchSchema = z.object({
  terminal: z.string().min(1),
  name: z.string().min(1),
  project: z.string().min(1),
});
export type AgentLaunch = z.infer<typeof AgentLaunchSchema>;

const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  aliases: z.array(z.string()),
});
export type RouterProject = z.infer<typeof ProjectSchema>;

const ROUTE_TEXT_MAX = 4000;

export function routerEnabled(): boolean {
  return Boolean(config.AGENT_ROUTER_URL && config.AGENT_ROUTER_TOKEN);
}

/** The router answered with an HTTP error; the status and the router's `error` text are kept for callers that relay them. */
export class RouterHttpError extends Error {
  constructor(readonly status: number, readonly routerError: string, body: string) {
    super(`agent-router HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

async function call(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(new URL(path, config.AGENT_ROUTER_URL), {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${config.AGENT_ROUTER_TOKEN}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(config.AGENT_ROUTER_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    let routerError = `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === 'string') routerError = parsed.error;
    } catch {
      // Non-JSON error body: keep the status text.
    }
    throw new RouterHttpError(res.status, routerError, text);
  }
  return JSON.parse(text);
}

const post = (path: string, body: unknown) => call('POST', path, body);

/**
 * Asks the router whether the transcript is a request for work on a known project.
 * Never throws: a disabled, failing or slow router leaves the note exactly as the analysis made it.
 */
export async function routeTranscript(transcript: string): Promise<LaunchAgentAction | null> {
  if (!routerEnabled()) return null;
  try {
    const body = (await post('/route', { text: transcript.slice(0, ROUTE_TEXT_MAX) })) as {
      match?: { project?: unknown; task?: unknown } | null;
    };
    if (!body.match) return null;
    const action = sanitizeAction({ type: 'launch_agent', project: body.match.project, task: body.match.task });
    return action?.type === 'launch_agent' ? action : null;
  } catch (e) {
    console.error('[agent-router] route failed:', e);
    return null;
  }
}

/** Starts the agent. Throws on any failure; the same key is safe to retry. */
export async function launchAgent(project: string, task: string, key: string): Promise<AgentLaunch> {
  return AgentLaunchSchema.parse(await post('/launch', { project, task, key }));
}

/** Registry projects as the router exposes them (no working directory). Throws on any failure. */
export async function listProjects(): Promise<RouterProject[]> {
  return z.object({ projects: z.array(ProjectSchema) }).parse(await call('GET', '/projects')).projects;
}

const CandidatesSchema = z.object({
  roots: z.array(z.string()),
  candidates: z.array(z.object({ cwd: z.string(), root: z.string(), folder: z.string() })),
});
export type ProjectCandidates = z.infer<typeof CandidatesSchema>;

/** Folders under the router's PROJECT_ROOTS that are not projects yet. Throws on any failure. */
export async function listProjectCandidates(): Promise<ProjectCandidates> {
  return CandidatesSchema.parse(await call('GET', '/projects/candidates'));
}

/** Adds a project for a candidate folder; the router checks the folder and derives the id. Throws on any failure. */
export async function addProject(cwd: string, name: string): Promise<RouterProject> {
  return z.object({ project: ProjectSchema }).parse(await call('POST', '/projects', { cwd, name })).project;
}

/** Replaces one project's aliases; the router normalises and validates them. Throws on any failure. */
export async function setProjectAliases(id: string, aliases: string[]): Promise<RouterProject> {
  const body = await call('PUT', `/projects/${encodeURIComponent(id)}/aliases`, { aliases });
  return z.object({ project: ProjectSchema }).parse(body).project;
}

const AgentStatusSchema = z.object({
  state: z.enum(['live', 'finished']),
  status: z.enum(['working', 'idle', 'done', 'blocked', 'error']).nullable(),
});
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

/** State of the agents the router launched, keyed by terminal name. Throws on any failure. */
export async function listAgentStatuses(): Promise<Record<string, AgentStatus>> {
  return z.object({ agents: z.record(AgentStatusSchema) }).parse(await call('GET', '/agents/status')).agents;
}
