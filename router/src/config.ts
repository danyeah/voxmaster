import { z } from 'zod';

const Env = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8031),
  ROUTER_TOKEN: z.string().min(16),
  PROJECTS_FILE: z.string().default('./projects.json'),
  LLM_URL: z.string().url().default('http://127.0.0.1:8020'),
  HC_BIN: z.string().regex(/^\//).default('/home/server/.local/bin/herdr-core'),
  /** Absolute: herdr-core does not resolve the user's nvm PATH. */
  AGENT_BIN: z.string().regex(/^\//, 'AGENT_BIN must be an absolute path'),
  STATE_FILE: z.string().default('./data/launches.json'),
  /** Comma-separated absolute folders whose direct subfolders may be added as projects. Empty: adding is off. */
  PROJECT_ROOTS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((root) => root.trim()).filter(Boolean))
    .refine((roots) => roots.every((root) => root.startsWith('/')), 'PROJECT_ROOTS entries must be absolute paths'),
  /** ntfy for push notifications. All three set: agents turning done or blocked are pushed; otherwise off. */
  NTFY_URL: z.string().url().optional(),
  NTFY_TOPIC: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  NTFY_TOKEN: z.string().min(8).optional(),
})
  .refine((c) => [c.NTFY_URL, c.NTFY_TOPIC, c.NTFY_TOKEN].every(Boolean) || ![c.NTFY_URL, c.NTFY_TOPIC, c.NTFY_TOKEN].some(Boolean), 'NTFY_URL, NTFY_TOPIC and NTFY_TOKEN go together');

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return Env.parse(env);
}
