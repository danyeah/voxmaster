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
});

export const config = Env.parse(process.env);
