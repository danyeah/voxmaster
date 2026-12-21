import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { db, INBOX_TOPIC_ID, NoteRow, TopicRow } from './db.js';
import { analyze, embed, transcribe } from './clients.js';
import { nextActionStatus } from './actions.js';
import { routeTranscript } from './routerClient.js';

export function cosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/**
 * Resolves the LLM-proposed topic to a topic row:
 * exact name match → embedding match (> threshold) → create new.
 * Low LLM confidence → inbox + needs_review, for manual augmentation in the app.
 */
async function resolveTopic(
  proposed: { name: string; confidence: number }
): Promise<{ topicId: string; needsReview: boolean }> {
  const name = proposed.name.trim().toLowerCase();
  if (!name || proposed.confidence < config.TOPIC_CONFIDENCE_THRESHOLD) {
    return { topicId: INBOX_TOPIC_ID, needsReview: true };
  }

  const exact = db
    .prepare(`SELECT id FROM topics WHERE name = ? COLLATE NOCASE`)
    .get(name) as { id: string } | undefined;
  if (exact) return { topicId: exact.id, needsReview: false };

  const [nameEmbedding] = await embed([name]);
  const topics = db
    .prepare(`SELECT * FROM topics WHERE id != ?`)
    .all(INBOX_TOPIC_ID) as TopicRow[];

  let best: { id: string; score: number } | null = null;
  for (const t of topics) {
    const score = cosine(nameEmbedding, JSON.parse(t.embedding));
    if (!best || score > best.score) best = { id: t.id, score };
  }
  if (best && best.score >= config.TOPIC_MATCH_THRESHOLD) {
    return { topicId: best.id, needsReview: false };
  }

  const id = randomUUID();
  db.prepare(`INSERT INTO topics (id, name, embedding) VALUES (?, ?, ?)`)
    .run(id, name, JSON.stringify(nameEmbedding));
  return { topicId: id, needsReview: false };
}

export async function processNote(
  wav: Buffer,
  durationSec: number,
  deviceId: string | null
): Promise<NoteRow> {
  const transcript = await transcribe(wav, 'note.wav');
  if (!transcript) throw new Error('Empty transcript from whisper');
  return storeNote(transcript, { wav, durationSec }, deviceId);
}

/** A typed note: the same analysis, routing and storage as a recording, with no audio. */
export async function processTextNote(text: string, deviceId: string | null): Promise<NoteRow> {
  return storeNote(text, null, deviceId);
}

async function storeNote(
  transcript: string,
  audio: { wav: Buffer; durationSec: number } | null,
  deviceId: string | null
): Promise<NoteRow> {
  const existingTopics = (
    db.prepare(`SELECT name FROM topics WHERE id != ?`).all(INBOX_TOPIC_ID) as { name: string }[]
  ).map((t) => t.name);

  const analysis = await analyze(transcript, existingTopics);
  // A request for work on a known project outranks whatever the generic analysis proposed.
  const action = (await routeTranscript(transcript)) ?? analysis.action;
  const { topicId, needsReview } = await resolveTopic(analysis.topic);
  const [noteEmbedding] = await embed([`${analysis.summary}\n${transcript}`]);

  const id = randomUUID();
  const audioPath = audio ? join('audio', `${id}.wav`) : null;
  if (audio && audioPath) writeFileSync(join(config.DATA_DIR, audioPath), audio.wav);

  db.prepare(
    `INSERT INTO notes (id, duration_sec, transcript, summary, intent, topic_id,
                        needs_topic_review, tags, embedding, audio_path, device_id,
                        action, action_status, action_revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id, audio?.durationSec ?? 0, transcript, analysis.summary, analysis.intent, topicId,
    needsReview ? 1 : 0, JSON.stringify(analysis.tags), JSON.stringify(noteEmbedding),
    audioPath, deviceId,
    action ? JSON.stringify(action) : null,
    nextActionStatus(action), action ? 1 : 0
  );

  return db.prepare(`SELECT * FROM notes WHERE id = ?`).get(id) as NoteRow;
}
