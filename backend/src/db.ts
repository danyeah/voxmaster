import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';

mkdirSync(config.DATA_DIR, { recursive: true });
mkdirSync(join(config.DATA_DIR, 'audio'), { recursive: true });

export const db = new Database(join(config.DATA_DIR, 'voxnotes.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS topics (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    embedding  TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS notes (
    id                 TEXT PRIMARY KEY,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    duration_sec       INTEGER NOT NULL DEFAULT 0,
    transcript         TEXT NOT NULL,
    summary            TEXT NOT NULL,
    intent             TEXT NOT NULL DEFAULT 'note_only',
    topic_id           TEXT NOT NULL REFERENCES topics(id),
    needs_topic_review INTEGER NOT NULL DEFAULT 0,
    tags               TEXT NOT NULL DEFAULT '[]',
    embedding          TEXT NOT NULL DEFAULT '[]',
    audio_path         TEXT,
    device_id          TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_notes_topic ON notes(topic_id);
  CREATE INDEX IF NOT EXISTS idx_notes_created ON notes(created_at DESC);
`);

// Additive migrations — ALTER TABLE fails harmlessly if the column exists
for (const ddl of [
  `ALTER TABLE notes ADD COLUMN action TEXT`,
  `ALTER TABLE notes ADD COLUMN action_status TEXT NOT NULL DEFAULT 'none'`,
]) {
  try { db.exec(ddl); } catch { /* column already exists */ }
}

/** The "inbox" topic holds notes whose topic could not be confidently detected. */
export const INBOX_TOPIC_ID = 'inbox';
db.prepare(
  `INSERT OR IGNORE INTO topics (id, name, embedding) VALUES (?, 'inbox', '[]')`
).run(INBOX_TOPIC_ID);

export interface TopicRow {
  id: string;
  name: string;
  embedding: string;
  created_at: string;
}

export interface NoteRow {
  id: string;
  created_at: string;
  duration_sec: number;
  transcript: string;
  summary: string;
  intent: string;
  topic_id: string;
  needs_topic_review: number;
  tags: string;
  embedding: string;
  audio_path: string | null;
  device_id: string | null;
  action: string | null;
  action_status: string;
}
