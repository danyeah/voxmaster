import { z } from 'zod';

const TimedActionSchema = z.object({
  type: z.enum(['create_event', 'set_reminder']),
  title: z.string().min(1),
  start: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'unparseable ISO datetime'),
  end: z.string().refine((s) => !Number.isNaN(Date.parse(s))).nullable().default(null),
});

const DueSchema = z.string().regex(
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))?$/,
  'due must be YYYY-MM-DD or RFC3339 datetime'
);

const TaskActionSchema = z.object({
  type: z.literal('create_task'),
  title: z.string().min(1).max(240),
  due: DueSchema.nullable().default(null),
});

const ActionSchema = z.discriminatedUnion('type', [TimedActionSchema, TaskActionSchema]);

export type Action = z.infer<typeof ActionSchema>;
export type TaskAction = z.infer<typeof TaskActionSchema>;

/** LLM output is untrusted: anything that doesn't validate becomes null (plain note). */
export function sanitizeAction(raw: unknown): Action | null {
  const parsed = ActionSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function nextActionStatus(action: Action | null): 'proposed' | 'none' {
  return action ? 'proposed' : 'none';
}
