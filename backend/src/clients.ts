import { z } from 'zod';
import { config } from './config.js';
import { Action, sanitizeAction } from './actions.js';

// ─── whisper-server ───

export async function transcribe(wav: Buffer, filename: string): Promise<string> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), filename);
  form.append('response_format', 'json');

  const res = await fetch(`${config.WHISPER_URL}/inference`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`whisper HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { text?: string };
  return (body.text ?? '').trim();
}

// ─── llama-server (Qwen) ───

export const AnalysisSchema = z.object({
  summary: z.string(),
  tags: z.array(z.string()).default([]),
  intent: z.enum(['note_only', 'create_event', 'create_task', 'send_email', 'set_reminder']).default('note_only'),
  topic: z.object({
    name: z.string().default(''),
    matched_existing: z.boolean().default(false),
    confidence: z.number().min(0).max(1).default(0),
  }),
  action: z.unknown().nullable().default(null),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

export type AnalysisResult = Omit<Analysis, 'action'> & { action: Action | null };

/** Wall-clock time in Europe/Rome with correct DST offset. */
export function nowRome(): { isoLocal: string; offset: string; weekday: string } {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Rome',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'long',
    timeZoneName: 'longOffset',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  // hourCycle h23 can emit "24" for midnight in some engines — normalize
  const hour = get('hour') === '24' ? '00' : get('hour');
  const isoLocal = `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}:${get('second')}`;
  // timeZoneName like "GMT+2" or "GMT+02:00" → "+02:00"
  const raw = get('timeZoneName').replace(/^GMT/i, '') || '+00:00';
  const m = raw.match(/^([+-])(\d{1,2})(?::?(\d{2}))?$/);
  const offset = m
    ? `${m[1]}${m[2].padStart(2, '0')}:${(m[3] ?? '00').padStart(2, '0')}`
    : '+00:00';
  return { isoLocal, offset, weekday: get('weekday') };
}

const ANALYSIS_PROMPT = (transcript: string, existingTopics: string[]) => {
  const { isoLocal, offset, weekday } = nowRome();
  return `Below is the transcript of a voice note. Analyze it and respond ONLY with a JSON object, no prose, no markdown:
{
  "summary": "1-2 sentences, SAME language as transcript",
  "tags": ["short keywords"],
  "intent": "note_only | create_event | create_task | send_email | set_reminder",
  "topic": {
    "name": "the single best topic for this note",
    "matched_existing": true if you picked from the existing topics list below,
    "confidence": 0.0-1.0 how sure you are about the topic
  },
  "action": null OR one of:
    {"type":"create_event | set_reminder", "title":"short imperative title", "start":"ISO 8601 with ${offset} offset", "end":"ISO 8601 or null"}
    {"type":"create_task", "title":"short imperative to-do title", "due":"YYYY-MM-DD or ISO 8601 with ${offset} offset, or null"}
}

Current datetime: ${isoLocal} (${weekday}), timezone Europe/Rome (${offset}).
Resolve relative expressions against it: "domani alle 15" -> tomorrow 15:00, "venerdì" -> the NEXT Friday, "tra due ore" -> now + 2h.
Use create_event for an appointment or calendar commitment. Use set_reminder only when a reminder time is explicit. Use create_task for a to-do/action item; it may have no due date. For tasks, resolve an unambiguous day to YYYY-MM-DD unless a precise time is stated. Never guess dates or times.

Existing topics (STRONGLY prefer one of these if it fits): ${existingTopics.length ? existingTopics.join(', ') : '(none yet)'}
Topic naming rules: lowercase, 1-3 words, the note's domain (e.g. "lavoro", "casa", "salute"), NOT a rephrasing of the content.

Transcript:
${transcript}`;
};

export async function analyze(transcript: string, existingTopics: string[]): Promise<AnalysisResult> {
  // NOTE: no response_format/json_schema — this llama-server build fails to init
  // samplers with grammar constraints (Qwen3.6 MTP). Prompt + extraction instead.
  const res = await fetch(`${config.LLM_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: ANALYSIS_PROMPT(transcript, existingTopics) }],
      temperature: 0.3,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!res.ok) throw new Error(`llm HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { choices: { message: { content: string } }[] };
  const content = body.choices[0].message.content;
  const parsed = AnalysisSchema.parse(JSON.parse(extractJson(content)));
  return { ...parsed, action: sanitizeAction(parsed.action) };
}

/** Strips the (empty) <think> block and any prose around the JSON object. */
function extractJson(content: string): string {
  const body = content.includes('</think>') ? content.split('</think>').pop()! : content;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`No JSON in LLM response: ${content.slice(0, 200)}`);
  return body.slice(start, end + 1);
}

/** Re-runs summary + action extraction for a hand-edited transcript (tags/topic untouched). */
export async function reanalyzeText(transcript: string): Promise<{ summary: string; intent: Analysis['intent']; action: Action | null }> {
  const { isoLocal, offset } = nowRome();
  const res = await fetch(`${config.LLM_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages: [{
        role: 'user',
        content: `Below is the transcript of a voice note. Respond ONLY with a JSON object, no prose, no markdown:
{"summary": "1-2 sentences, SAME language as transcript",
 "intent": "note_only | create_event | create_task | send_email | set_reminder",
 "action": null OR {"type":"create_event | set_reminder", "title":"...", "start":"ISO 8601 ${offset}", "end":"ISO 8601 or null"} OR {"type":"create_task", "title":"...", "due":"YYYY-MM-DD, ISO 8601 ${offset}, or null"}}
Current datetime: ${isoLocal}, timezone Europe/Rome (${offset}). Use create_task for a to-do, including one without a due date. Never guess unresolvable dates or times.

Transcript:
${transcript}`,
      }],
      temperature: 0.3,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!res.ok) throw new Error(`llm HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { choices: { message: { content: string } }[] };
  const parsed = AnalysisSchema.parse(JSON.parse(extractJson(body.choices[0].message.content)));
  return { summary: parsed.summary.trim(), intent: parsed.intent, action: sanitizeAction(parsed.action) };
}

// ─── Ollama embeddings (bge-m3) ───

export async function embed(texts: string[]): Promise<number[][]> {
  const res = await fetch(`${config.OLLAMA_URL}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.EMBED_MODEL, input: texts }),
  });
  if (!res.ok) throw new Error(`ollama HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { embeddings: number[][] };
  return body.embeddings;
}

/** Auto-pulls the embedding model if missing (same self-heal as mattermost-knowledge-bot). */
export async function ensureEmbedModelReady(): Promise<void> {
  const tags = await fetch(`${config.OLLAMA_URL}/api/tags`);
  if (tags.ok) {
    const body = (await tags.json()) as { models?: { name: string }[] };
    if (body.models?.some((m) => m.name.startsWith(config.EMBED_MODEL))) return;
  }
  console.log(`[ollama] pulling ${config.EMBED_MODEL}...`);
  const pull = await fetch(`${config.OLLAMA_URL}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.EMBED_MODEL, stream: false }),
  });
  if (!pull.ok) throw new Error(`ollama pull failed: HTTP ${pull.status}`);
  console.log(`[ollama] ${config.EMBED_MODEL} ready`);
}
