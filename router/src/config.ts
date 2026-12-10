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
});

export type Config = z.infer<typeof Env>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return Env.parse(env);
}
