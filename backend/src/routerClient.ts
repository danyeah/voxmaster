import { z } from 'zod';
import { config } from './config.js';
import { LaunchAgentAction, sanitizeAction } from './actions.js';

const AgentLaunchSchema = z.object({
  terminal: z.string().min(1),
  name: z.string().min(1),
  project: z.string().min(1),
});
export type AgentLaunch = z.infer<typeof AgentLaunchSchema>;

const ROUTE_TEXT_MAX = 4000;

export function routerEnabled(): boolean {
  return Boolean(config.AGENT_ROUTER_URL && config.AGENT_ROUTER_TOKEN);
}

async function post(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(new URL(path, config.AGENT_ROUTER_URL), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.AGENT_ROUTER_TOKEN}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.AGENT_ROUTER_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`agent-router HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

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
