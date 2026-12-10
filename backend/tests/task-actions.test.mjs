import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-task-test-'));
process.env.DATA_DIR = dataDir;

const { sanitizeAction } = await import('../dist/actions.js');
const { app } = await import('../dist/api.js');
const { db } = await import('../dist/db.js');

let server;
let baseUrl;

function insertNote(id, action, status = 'proposed', revision = 1) {
  db.prepare(`INSERT INTO topics (id, name, embedding) VALUES (?, ?, ?)`)
    .run(`topic-${id}`, `topic-${id}`, '[]');
  db.prepare(
    `INSERT INTO notes (id, transcript, summary, intent, topic_id, tags, embedding, action, action_status, action_revision)
     VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?)`
  ).run(id, 'test transcript', 'test summary', action.type, `topic-${id}`, JSON.stringify(action), status, revision);
}

before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));

after(() => {
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('create_task is parsed without a due date and invalid task due dates are rejected', () => {
  assert.deepEqual(sanitizeAction({ type: 'create_task', title: 'Book dentist', due: null }), {
    type: 'create_task', title: 'Book dentist', due: null,
  });
  assert.equal(sanitizeAction({ type: 'create_task', title: 'Book dentist', due: 'tomorrow' }), null);
});

test('only a create_task action can pass the task confirmation gate', async () => {
  insertNote('event-note', {
    type: 'create_event', title: 'Call', start: '2026-08-16T10:00:00+02:00', end: null,
  });
  const response = await fetch(`${baseUrl}/notes/event-note/actions/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 400);
});

test('a failed delivery is visible and confirmation retries with the same idempotency key', async () => {
  insertNote('task-note', { type: 'create_task', title: 'Book dentist', due: null });
  const call = () => fetch(`${baseUrl}/notes/task-note/actions/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action_revision":1}',
  });
  const first = await call();
  assert.equal(first.status, 502);
  let delivery = db.prepare('SELECT * FROM task_deliveries WHERE note_id = ?').get('task-note');
  assert.equal(delivery.state, 'failed');
  const key = delivery.idempotency_key;

  const second = await call();
  assert.equal(second.status, 502);
  delivery = db.prepare('SELECT * FROM task_deliveries WHERE note_id = ?').get('task-note');
  assert.equal(delivery.idempotency_key, key);
  assert.equal(delivery.attempts, 2);
  assert.equal(db.prepare('SELECT action_status FROM notes WHERE id = ?').get('task-note').action_status, 'failed');
});

test('the existing executed-status confirmation gesture delivers task actions instead of only changing local state', async () => {
  insertNote('task-patch-note', { type: 'create_task', title: 'Call dentist', due: null });
  const response = await fetch(`${baseUrl}/notes/task-patch-note`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: '{"action_status":"executed"}',
  });
  assert.equal(response.status, 502);
  const delivery = db.prepare('SELECT state FROM task_deliveries WHERE note_id = ?').get('task-patch-note');
  assert.equal(delivery.state, 'failed');
  assert.equal(db.prepare('SELECT action_status FROM notes WHERE id = ?').get('task-patch-note').action_status, 'failed');
});
