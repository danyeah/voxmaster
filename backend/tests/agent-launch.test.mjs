import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Stub agent-router: started before the backend modules read their config.
const stub = { mode: 'ok', calls: [], onLaunch: null };
const router = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    stub.calls.push({ path: req.url, auth: req.headers.authorization, body });
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (stub.mode === 'fail') return send(502, { error: 'herdr-core failed: boom' });
    if (req.url === '/route') {
      if (stub.mode === 'bad-project') return send(200, { match: { project: 'NOT VALID', task: 'x' } });
      return send(200, { match: body.text.includes('enercoin') ? { project: 'enercoin', task: 'Check the claim' } : null });
    }
    if (req.url === '/launch') {
      return void Promise.resolve(stub.onLaunch?.()).then(() => send(201, { terminal: 't9', name: `${body.project}-abc123`, project: body.project }));
    }
    send(404, { error: 'not found' });
  });
});
await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-agent-test-'));
process.env.DATA_DIR = dataDir;
process.env.AGENT_ROUTER_URL = `http://127.0.0.1:${router.address().port}`;
process.env.AGENT_ROUTER_TOKEN = 'test-token-0123456789';
process.env.AGENT_ROUTER_TIMEOUT_MS = '2000';

const { routeTranscript, launchAgent, routerEnabled } = await import('../dist/routerClient.js');

after(() => {
  router.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('routing is enabled when URL and token are configured', () => {
  assert.equal(routerEnabled(), true);
});

test('routeTranscript turns a router match into a launch_agent action and sends the bearer token', async () => {
  stub.calls.length = 0;
  assert.deepEqual(await routeTranscript('controlliamo su enercoin il claim'), {
    type: 'launch_agent', project: 'enercoin', task: 'Check the claim',
  });
  assert.equal(stub.calls[0].path, '/route');
  assert.equal(stub.calls[0].auth, 'Bearer test-token-0123456789');
});

test('routeTranscript returns null for no match, an invalid match and a router failure', async () => {
  assert.equal(await routeTranscript('compra il latte'), null);
  stub.mode = 'bad-project';
  assert.equal(await routeTranscript('su enercoin fai x'), null);
  stub.mode = 'fail';
  assert.equal(await routeTranscript('su enercoin fai x'), null);
  stub.mode = 'ok';
});

test('routeTranscript sends at most 4000 characters', async () => {
  stub.calls.length = 0;
  await routeTranscript(`enercoin ${'a'.repeat(6000)}`);
  assert.equal(stub.calls[0].body.text.length, 4000);
});

test('launchAgent returns the terminal and throws on a router error', async () => {
  assert.deepEqual(await launchAgent('enercoin', 'Check the claim', 'voxnotes:n1:1'), {
    terminal: 't9', name: 'enercoin-abc123', project: 'enercoin',
  });
  stub.mode = 'fail';
  await assert.rejects(launchAgent('enercoin', 'x', 'k'), /agent-router HTTP 502/);
  stub.mode = 'ok';
});

const { app } = await import('../dist/api.js');
const { db } = await import('../dist/db.js');

const api = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
after(() => api.close());
const baseUrl = `http://127.0.0.1:${api.address().port}`;

function insertNote(id, action, status = 'proposed', revision = 1) {
  db.prepare(`INSERT INTO topics (id, name, embedding) VALUES (?, ?, ?)`).run(`topic-${id}`, `topic-${id}`, '[]');
  db.prepare(
    `INSERT INTO notes (id, transcript, summary, intent, topic_id, tags, embedding, action, action_status, action_revision)
     VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?)`
  ).run(id, 'test transcript', 'test summary', 'note_only', `topic-${id}`, JSON.stringify(action), status, revision);
}
const statusOf = (id) => db.prepare(`SELECT action_status FROM notes WHERE id = ?`).get(id).action_status;
const launch = (id, body = {}) => fetch(`${baseUrl}/notes/${id}/actions/launch`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const agentAction = { type: 'launch_agent', project: 'enercoin', task: 'Check the claim' };

test('launching a proposed launch_agent action starts the agent and marks it executed', async () => {
  insertNote('a1', agentAction, 'proposed', 3);
  stub.calls.length = 0;
  const res = await launch('a1', { action_revision: 3 });
  assert.equal(res.status, 201);
  const note = await res.json();
  assert.equal(note.actionStatus, 'executed');
  assert.deepEqual(note.agent, { terminal: 't9', name: 'enercoin-abc123', project: 'enercoin' });
  assert.deepEqual(stub.calls[0], {
    path: '/launch',
    auth: 'Bearer test-token-0123456789',
    body: { project: 'enercoin', task: 'Check the claim', key: 'voxnotes:a1:3' },
  });
});

test('a second launch of the same note is refused and does not call the router', async () => {
  stub.calls.length = 0;
  assert.equal((await launch('a1')).status, 409);
  assert.equal(stub.calls.length, 0);
});

test('launch refuses unknown notes, stale revisions and other action types', async () => {
  assert.equal((await launch('missing')).status, 404);
  insertNote('a2', agentAction, 'proposed', 2);
  assert.equal((await launch('a2', { action_revision: 1 })).status, 409);
  assert.equal(statusOf('a2'), 'proposed');
  insertNote('a3', { type: 'create_task', title: 'Book dentist', due: null });
  assert.equal((await launch('a3')).status, 400);
  insertNote('a4', agentAction, 'dismissed');
  assert.equal((await launch('a4')).status, 409);
});

test('a failed launch answers 502, stays proposed and can be retried with the same key', async () => {
  insertNote('a5', agentAction);
  stub.mode = 'fail';
  assert.equal((await launch('a5')).status, 502);
  assert.equal(statusOf('a5'), 'proposed');
  stub.mode = 'ok';
  stub.calls.length = 0;
  assert.equal((await launch('a5')).status, 201);
  assert.equal(stub.calls[0].body.key, 'voxnotes:a5:1');
  assert.equal(statusOf('a5'), 'executed');
});

test('PATCH action_status=executed cannot mark a launch_agent note executed without a launch', async () => {
  insertNote('a6', agentAction);
  stub.calls.length = 0;
  const res = await fetch(`${baseUrl}/notes/a6`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-HTTP-Method-Override': 'PATCH' },
    body: JSON.stringify({ action_status: 'executed' }),
  });
  assert.equal(res.status, 400);
  assert.equal(statusOf('a6'), 'proposed');
  assert.equal(stub.calls.length, 0);
});

test('PATCH action_status=dismissed still dismisses a launch_agent note', async () => {
  const res = await fetch(`${baseUrl}/notes/a6`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-HTTP-Method-Override': 'PATCH' },
    body: JSON.stringify({ action_status: 'dismissed' }),
  });
  assert.equal(res.status, 200);
  assert.equal(statusOf('a6'), 'dismissed');
});

test('a launch that races a note edit answers 409 with the agent and leaves the note proposed', async () => {
  insertNote('a7', agentAction, 'proposed', 1);
  stub.onLaunch = () => db.prepare(`UPDATE notes SET action_revision = action_revision + 1 WHERE id = 'a7'`).run();
  try {
    const res = await launch('a7');
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /note changed while the agent was starting/);
    assert.deepEqual(body.agent, { terminal: 't9', name: 'enercoin-abc123', project: 'enercoin' });
    assert.equal(statusOf('a7'), 'proposed');
  } finally {
    stub.onLaunch = null;
  }
});

const listedNote = async (id) => (await (await fetch(`${baseUrl}/notes`)).json()).find((n) => n.id === id);

test('a launched note keeps the agent name in the notes list', async () => {
  insertNote('a8', agentAction, 'proposed', 1);
  assert.equal((await listedNote('a8')).agent, null, 'nothing before the launch');
  assert.equal((await launch('a8')).status, 201);
  assert.deepEqual((await listedNote('a8')).agent, { terminal: 't9', name: 'enercoin-abc123', project: 'enercoin' });
});

test('the agent is no longer shown once the action has a newer revision', async () => {
  db.prepare(`UPDATE notes SET action_revision = action_revision + 1, action_status = 'proposed' WHERE id = 'a8'`).run();
  assert.equal((await listedNote('a8')).agent, null);
});

test('a launch that raced an edit records the agent for the old revision but does not show it', async () => {
  const stored = JSON.parse(db.prepare(`SELECT agent_launch FROM notes WHERE id = 'a7'`).get().agent_launch);
  assert.deepEqual(stored, { terminal: 't9', name: 'enercoin-abc123', project: 'enercoin', revision: 1 });
  assert.equal((await listedNote('a7')).agent, null);
});
