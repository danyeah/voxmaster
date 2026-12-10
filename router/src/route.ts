import { z } from 'zod';
import { Project } from './registry.js';

/** A task becomes one argv element of the agent: it must never look like a command-line flag. */
export const TaskSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((task) => !task.startsWith('-'), 'task must not start with "-"');

export interface RouteMatch {
  project: string;
  task: string;
}

const ReplySchema = z.object({
  project: z.string().nullable(),
  task: z.unknown(),
});

const LLM_TIMEOUT_MS = 12000;

export function buildRoutePrompt(text: string, projects: Project[]): string {
  const list = projects
    .map((p) => `- id: ${p.id} | name: ${p.name}${p.aliases.length ? ` | also heard as: ${p.aliases.join(', ')}` : ''}`)
    .join('\n');
  return `Below is the transcript of a voice note. Decide whether the speaker is asking for work to be done on one of the listed software projects.
Respond ONLY with a JSON object, no prose, no markdown:
{"project": "<id from the list>" or null, "task": "<the request as one imperative instruction for a coding agent, SAME language as the transcript>" or null}

Rules:
- "project" must be exactly one id from the list. The transcript comes from speech recognition, so a project name may be misspelled or split into words; match it only when it clearly refers to a listed project.
- Return {"project": null, "task": null} unless the transcript BOTH names a listed project AND asks for something to be checked, built, fixed or investigated in it. Merely mentioning a project is not a request.
- Keep the task faithful to what was said. Do not add steps the speaker did not ask for.

Projects:
${list}

Transcript:
${text}`;
}

/** Strips the (empty) <think> block and any prose around the JSON object. */
function extractJson(content: string): string {
  const body = content.includes('</think>') ? content.split('</think>').pop()! : content;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`No JSON in LLM response: ${content.slice(0, 200)}`);
  return body.slice(start, end + 1);
}

/** Model output is untrusted: anything that is not a registry id plus a valid task is "no match". */
export function parseRouteReply(content: string, projects: Project[]): RouteMatch | null {
  const reply = ReplySchema.safeParse(JSON.parse(extractJson(content)));
  if (!reply.success || reply.data.project === null) return null;
  const id = reply.data.project.trim().toLowerCase();
  if (!projects.some((p) => p.id === id)) return null;
  const task = TaskSchema.safeParse(reply.data.task);
  return task.success ? { project: id, task: task.data } : null;
}

export async function routeText(
  text: string,
  projects: Project[],
  llmUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RouteMatch | null> {
  // No response_format/json_schema: this llama-server build fails to init samplers with grammars.
  const res = await fetchImpl(new URL('/v1/chat/completions', llmUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: buildRoutePrompt(text, projects) }],
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`llm HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { choices: { message: { content: string } }[] };
  return parseRouteReply(body.choices[0].message.content, projects);
}
