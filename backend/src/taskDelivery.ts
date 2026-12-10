import { createHash } from 'node:crypto';
import { config } from './config.js';
import { Action, TaskAction } from './actions.js';
import { db, NoteRow, TaskDeliveryRow } from './db.js';

export interface BridgeTaskPayload {
  title: string;
  due: string | null;
  notes: string;
  project: 'VoxNotes';
  list: string;
}

interface BridgeResponse {
  ok?: boolean;
  idempotent?: boolean;
  uid?: string;
  caldav_url?: string;
  status?: string | number;
  error?: string;
}

export interface TaskDeliveryView {
  state: string;
  attempts: number;
  uid: string | null;
  url: string | null;
  bridgeStatus: string | null;
  lastError: string | null;
  updatedAt: string;
}

function taskAction(row: NoteRow): TaskAction | null {
  if (!row.action) return null;
  try {
    const action = JSON.parse(row.action) as Action;
    return action.type === 'create_task' ? action : null;
  } catch {
    return null;
  }
}

export function taskIdempotencyKey(noteId: string, revision: number): string {
  return `voxnotes:${noteId}:${revision}`;
}

export function buildTaskPayload(row: NoteRow, action: TaskAction): BridgeTaskPayload {
  // Keep the full transcript in VoxNotes; Nextcloud receives only useful source context.
  const source = `VoxNotes note ${row.id}\n${row.summary.trim()}`.slice(0, 5000);
  return {
    title: action.title.trim(),
    due: action.due,
    notes: source,
    project: 'VoxNotes',
    list: config.NEXTCLOUD_TASK_LIST,
  };
}

export function payloadHash(payload: BridgeTaskPayload): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function deliveryRow(noteId: string, revision: number): TaskDeliveryRow | undefined {
  return db.prepare(
    `SELECT * FROM task_deliveries WHERE note_id = ? AND action_revision = ?`
  ).get(noteId, revision) as TaskDeliveryRow | undefined;
}

export function taskDeliveryView(noteId: string, revision: number): TaskDeliveryView | null {
  const row = deliveryRow(noteId, revision);
  if (!row) return null;
  return {
    state: row.state,
    attempts: row.attempts,
    uid: row.remote_uid,
    url: row.remote_url,
    bridgeStatus: row.bridge_status,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

function bridgeConfigurationError(): string | null {
  if (!config.NEXTCLOUD_BRIDGE_URL || !config.NEXTCLOUD_BRIDGE_TOKEN) {
    return 'Nextcloud task delivery is not configured';
  }
  return null;
}

async function createBridgeTask(payload: BridgeTaskPayload, idempotencyKey: string): Promise<BridgeResponse> {
  const configurationError = bridgeConfigurationError();
  if (configurationError) throw new Error(configurationError);
  const signal = AbortSignal.timeout(config.NEXTCLOUD_BRIDGE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${config.NEXTCLOUD_BRIDGE_URL!.replace(/\/$/, '')}/tasks`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.NEXTCLOUD_BRIDGE_TOKEN}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch {
    throw new Error('Nextcloud bridge did not respond; retry is safe');
  }

  let body: BridgeResponse = {};
  try { body = await response.json() as BridgeResponse; } catch { /* response is invalid */ }
  if (!response.ok || !body.ok || !body.uid) {
    throw new Error(body.error || `Nextcloud bridge rejected task delivery (HTTP ${response.status})`);
  }
  return body;
}

/** Creates a durable, user-confirmed task delivery. Calling it again retries the same request. */
export function queueTaskDelivery(row: NoteRow): { queued: boolean; error?: string } {
  const action = taskAction(row);
  if (!action) return { queued: false, error: 'note has no task action' };
  if (row.action_status === 'dismissed') return { queued: false, error: 'task action was dismissed' };

  const payload = buildTaskPayload(row, action);
  const serialized = JSON.stringify(payload);
  const revision = row.action_revision;
  const existing = deliveryRow(row.id, revision);
  if (existing?.state === 'created') return { queued: false };

  const transaction = db.transaction(() => {
    if (existing) {
      db.prepare(
        `UPDATE task_deliveries
         SET state = 'queued', last_error = NULL, updated_at = datetime('now')
         WHERE id = ?`
      ).run(existing.id);
    } else {
      db.prepare(
        `INSERT INTO task_deliveries
          (note_id, action_revision, idempotency_key, payload, payload_hash, state)
         VALUES (?, ?, ?, ?, ?, 'queued')`
      ).run(row.id, revision, taskIdempotencyKey(row.id, revision), serialized, payloadHash(payload));
    }
    db.prepare(
      `UPDATE notes SET action_status = 'queued' WHERE id = ? AND action_revision = ?`
    ).run(row.id, revision);
  });
  transaction();
  return { queued: true };
}

/** Delivers one queued record. Any error remains durable and can be explicitly retried. */
export async function deliverTask(noteId: string, revision: number): Promise<TaskDeliveryView | null> {
  const delivery = deliveryRow(noteId, revision);
  if (!delivery || delivery.state === 'created') return taskDeliveryView(noteId, revision);

  db.prepare(
    `UPDATE task_deliveries
     SET state = 'creating', attempts = attempts + 1, last_error = NULL, updated_at = datetime('now')
     WHERE id = ?`
  ).run(delivery.id);

  try {
    const payload = JSON.parse(delivery.payload) as BridgeTaskPayload;
    const result = await createBridgeTask(payload, delivery.idempotency_key);
    db.transaction(() => {
      db.prepare(
        `UPDATE task_deliveries
         SET state = 'created', remote_uid = ?, remote_url = ?, bridge_status = ?,
             last_error = NULL, updated_at = datetime('now')
         WHERE id = ?`
      ).run(result.uid, result.caldav_url ?? null, String(result.status ?? ''), delivery.id);
      db.prepare(
        `UPDATE notes SET action_status = 'created'
         WHERE id = ? AND action_revision = ?`
      ).run(noteId, revision);
    })();
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : 'task delivery failed';
    db.transaction(() => {
      db.prepare(
        `UPDATE task_deliveries
         SET state = 'failed', last_error = ?, updated_at = datetime('now')
         WHERE id = ?`
      ).run(message, delivery.id);
      db.prepare(
        `UPDATE notes SET action_status = 'failed'
         WHERE id = ? AND action_revision = ?`
      ).run(noteId, revision);
    })();
  }
  return taskDeliveryView(noteId, revision);
}

/** Replays work that was explicitly confirmed before a process restart. */
export async function recoverPendingTaskDeliveries(): Promise<void> {
  const rows = db.prepare(
    `SELECT note_id, action_revision FROM task_deliveries
     WHERE note_id IS NOT NULL AND state IN ('queued', 'creating')
     ORDER BY id`
  ).all() as { note_id: string; action_revision: number }[];
  for (const row of rows) await deliverTask(row.note_id, row.action_revision);
}
