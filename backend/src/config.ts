import { z } from 'zod';

const Env = z.object({
  PORT: z.coerce.number().default(8030),
  DATA_DIR: z.string().default('./data'),
  WHISPER_URL: z.string().default('http://127.0.0.1:8022'),
  LLM_URL: z.string().default('http://127.0.0.1:8020'),
  OLLAMA_URL: z.string().default('http://127.0.0.1:11434'),
  EMBED_MODEL: z.string().default('bge-m3'),
  /** Cosine similarity above which a proposed topic snaps to an existing one. */
  TOPIC_MATCH_THRESHOLD: z.coerce.number().default(0.85),
  /** LLM confidence below which the note lands in "inbox" for manual review. */
  TOPIC_CONFIDENCE_THRESHOLD: z.coerce.number().default(0.6),
  /** Private Hermes kanban bridge. Both values must be configured before task confirmation is enabled. */
  TASK_BRIDGE_URL: z.string().url().optional(),
  TASK_BRIDGE_TOKEN: z.string().min(16).optional(),
  /** The bridge shells out to the Hermes CLI (~3s), so leave headroom above that. */
  TASK_BRIDGE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(15000),
  /** agent-router on the host. Both values must be configured before agent launches are proposed. */
  AGENT_ROUTER_URL: z.string().url().optional(),
  AGENT_ROUTER_TOKEN: z.string().min(16).optional(),
  AGENT_ROUTER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
  /** ntfy for push notifications (see push/ in the repo). All three set: due reminders are pushed; otherwise off. */
  NTFY_URL: z.string().url().optional(),
  NTFY_TOPIC: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  NTFY_TOKEN: z.string().min(8).optional(),
});

export const config = Env.parse(process.env);
