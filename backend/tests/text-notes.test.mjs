import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// One stub plays llama-server, Ollama and agent-router; started before the backend modules read their config.
const stub = { calls: [] };
const upstream = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    stub.calls.push({ path: req.url, body });
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/v1/chat/completions') {
      const analysis = { summary: 'Controllare il claim.', tags: ['enercoin'], intent: 'note_only', topic: { name: 'lavoro', matched_existing: false, confidence: 0.9 }, action: null };
      return send(200, { choices: [{ message: { content: JSON.stringify(analysis) } }] });
    }
    if (req.url === '/api/embed') return send(200, { embeddings: body.input.map(() => [1, 0, 0]) });
    if (req.url === '/route') {
      return send(200, { match: body.text.includes('enercoin') ? { project: 'enercoin', task: 'Check the claim' } : null });
    }
    send(404, { error: 'not found' });
  });
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-text-test-'));
process.env.DATA_DIR = dataDir;
process.env.LLM_URL = upstreamUrl;
process.env.OLLAMA_URL = upstreamUrl;
process.env.WHISPER_URL = `${upstreamUrl}/whisper-must-not-be-called`;
process.env.AGENT_ROUTER_URL = upstreamUrl;
process.env.AGENT_ROUTER_TOKEN = 'test-token-0123456789';
process.env.AGENT_ROUTER_TIMEOUT_MS = '2000';

const { app } = await import('../dist/api.js');

let server;
let base;
before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));
after(() => {
  server.close();
  upstream.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const postText = (body) => fetch(`${base}/notes/text`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('a typed note runs the analysis and routing without whisper and keeps no audio', async () => {
  stub.calls.length = 0;
  const res = await postText({ text: '  su enercoin controlla il claim  ' });
  assert.equal(res.status, 200);
  const note = await res.json();
  assert.equal(note.text, 'su enercoin controlla il claim');
  assert.equal(note.title, 'Controllare il claim.');
  assert.equal(note.topic, 'lavoro');
  assert.equal(note.duration, 'TXT');
  assert.deepEqual(note.action, { type: 'launch_agent', project: 'enercoin', task: 'Check the claim' });
  assert.equal(note.actionStatus, 'proposed');
  assert.ok(!stub.calls.some((c) => c.path.includes('whisper')));

  assert.equal((await fetch(`${base}/notes/${note.id}/audio`)).status, 404);
  const audioDir = join(dataDir, 'audio');
  assert.ok(!existsSync(audioDir) || readdirSync(audioDir).length === 0);

  const listed = (await (await fetch(`${base}/notes`)).json()).find((n) => n.id === note.id);
  assert.equal(listed.duration, 'TXT');
});

test('a typed note can be deleted without an audio file', async () => {
  const note = await (await postText({ text: 'compra il latte' })).json();
  assert.equal(note.action, null);
  const del = await fetch(`${base}/notes/${note.id}`, { method: 'DELETE' });
  assert.ok(del.ok);
});

test('empty, too long or extra-field bodies are refused before any model call', async () => {
  stub.calls.length = 0;
  for (const body of [{ text: '' }, { text: '   ' }, { text: 'a'.repeat(4001) }, { text: 'x', duration_sec: 5 }, {}]) {
    const res = await postText(body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal((await res.json()).error, 'body must be { text: 1-4000 characters }');
  }
  assert.equal(stub.calls.length, 0);
});
