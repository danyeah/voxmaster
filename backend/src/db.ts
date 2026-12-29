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
  `ALTER TABLE notes ADD COLUMN action_revision INTEGER NOT NULL DEFAULT 0`,
  // JSON {terminal, name, project, revision} of the herdr-core agent started from this note
  `ALTER TABLE notes ADD COLUMN agent_launch TEXT`,
  // action_revision of the set_reminder already pushed through ntfy (a new revision is pushed again)
  `ALTER TABLE notes ADD COLUMN reminder_pushed_revision INTEGER`,
]) {
  try { db.exec(ddl); } catch { /* column already exists */ }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS task_deliveries (
    id                INTEGER PRIMARY KEY,
    note_id           TEXT UNIQUE REFERENCES notes(id) ON DELETE SET NULL,
    action_revision   INTEGER NOT NULL,
    idempotency_key   TEXT NOT NULL UNIQUE,
    payload           TEXT NOT NULL,
    payload_hash      TEXT NOT NULL,
    state             TEXT NOT NULL,
    attempts          INTEGER NOT NULL DEFAULT 0,
    remote_uid        TEXT,
    remote_url        TEXT,
    bridge_status     TEXT,
    last_error        TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(note_id, action_revision)
  );
  CREATE INDEX IF NOT EXISTS idx_task_deliveries_pending
    ON task_deliveries(state, updated_at);
`);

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
  action_revision: number;
  agent_launch: string | null;
  reminder_pushed_revision: number | null;
}

export interface TaskDeliveryRow {
  id: number;
  note_id: string | null;
  action_revision: number;
  idempotency_key: string;
  payload: string;
  payload_hash: string;
  state: string;
  attempts: number;
  remote_uid: string | null;
  remote_url: string | null;
  bridge_status: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}
