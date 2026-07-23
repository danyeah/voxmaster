import { z } from 'zod';

const ActionSchema = z.object({
  type: z.enum(['create_event', 'set_reminder']),
  title: z.string().min(1),
  start: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'unparseable ISO datetime'),
  end: z.string().refine((s) => !Number.isNaN(Date.parse(s))).nullable().default(null),
});

export type Action = z.infer<typeof ActionSchema>;

/** LLM output is untrusted: anything that doesn't validate becomes null (plain note). */
export function sanitizeAction(raw: unknown): Action | null {
  const parsed = ActionSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function nextActionStatus(action: Action | null): 'proposed' | 'none' {
  return action ? 'proposed' : 'none';
}
