import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOKEN = 'test-token-0123456789abcdef';
const requests = [];

// Fake Hermes kanban bridge: dedupes on Idempotency-Key like the real one.
const bridge = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests.push({ headers: req.headers, body: JSON.parse(body) });
    const ok = req.headers.authorization === `Bearer ${TOKEN}`;
    res.writeHead(ok ? 201 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { ok: true, uid: 't_card1', status: 'ready' } : { error: 'unauthorized' }));
  });
});
await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-hermes-test-'));
process.env.DATA_DIR = dataDir;
process.env.TASK_BRIDGE_URL = `http://127.0.0.1:${bridge.address().port}`;
process.env.TASK_BRIDGE_TOKEN = TOKEN;

const { app } = await import('../dist/api.js');
const { db } = await import('../dist/db.js');

let server;
let baseUrl;

before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));

after(() => {
  server.close();
  bridge.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('a confirmed task becomes a Hermes card and a repeat confirmation does not resend it', async () => {
  db.prepare(`INSERT INTO topics (id, name, embedding) VALUES ('t-h', 't-h', '[]')`).run();
  db.prepare(
    `INSERT INTO notes (id, transcript, summary, intent, topic_id, tags, embedding, action, action_status, action_revision)
     VALUES ('hermes-note', 'devo prenotare il dentista', 'Prenotare il dentista.', 'create_task', 't-h', '[]', '[]', ?, 'proposed', 1)`
  ).run(JSON.stringify({ type: 'create_task', title: 'Prenotare il dentista', due: '2026-12-12' }));

  const confirm = () => fetch(`${baseUrl}/notes/hermes-note/actions/confirm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action_revision":1}',
  });

  const first = await confirm();
  assert.equal(first.status, 201);
  const note = await first.json();
  assert.equal(note.actionStatus, 'created');
  assert.equal(note.taskDelivery.uid, 't_card1');

  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['idempotency-key'], 'voxnotes:hermes-note:1');
  assert.deepEqual(requests[0].body, {
    title: 'Prenotare il dentista',
    due: '2026-12-12',
    notes: 'VoxNotes note hermes-note\nPrenotare il dentista.',
  });

  const second = await confirm();
  assert.equal(second.status, 201);
  assert.equal(requests.length, 1);
});
