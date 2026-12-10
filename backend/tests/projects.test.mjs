import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Stub agent-router, started before the backend modules read their config.
const stub = { mode: 'ok', calls: [] };
const router = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : undefined;
    stub.calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (stub.mode === 'broken') return send(500, { error: 'project registry is invalid' });
    if (req.method === 'GET' && req.url === '/projects') {
      return send(200, { projects: [{ id: 'enercoin', name: 'Enercoin', aliases: ['ener coin'] }] });
    }
    const m = req.url.match(/^\/projects\/([^/]+)\/aliases$/);
    if (req.method === 'PUT' && m) {
      if (m[1] !== 'enercoin') return send(404, { error: 'unknown project' });
      if (body.aliases.some((a) => a.length > 80)) return send(400, { error: 'an alias is longer than 80 characters' });
      return send(200, { project: { id: 'enercoin', name: 'Enercoin', aliases: body.aliases } });
    }
    send(404, { error: 'not found' });
  });
});
await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-projects-test-'));
process.env.DATA_DIR = dataDir;
process.env.AGENT_ROUTER_URL = `http://127.0.0.1:${router.address().port}`;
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
  router.close();
  rmSync(dataDir, { recursive: true, force: true });
});

// The Android client sends PATCH as POST + X-HTTP-Method-Override, like it does for notes.
const patchAliases = (id, body) => fetch(`${base}/projects/${id}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-HTTP-Method-Override': 'PATCH' },
  body: JSON.stringify(body),
});

test('GET /projects relays the router list with the bearer token', async () => {
  stub.calls.length = 0;
  const res = await fetch(`${base}/projects`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), [{ id: 'enercoin', name: 'Enercoin', aliases: ['ener coin'] }]);
  assert.deepEqual(stub.calls.map((c) => [c.method, c.path, c.auth]), [['GET', '/projects', 'Bearer test-token-0123456789']]);
});

test('PATCH /projects/:id forwards only the aliases and returns the updated project', async () => {
  stub.calls.length = 0;
  const res = await patchAliases('enercoin', { aliases: ['enercoyn'] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 'enercoin', name: 'Enercoin', aliases: ['enercoyn'] });
  assert.deepEqual(stub.calls.map((c) => [c.method, c.path, c.body]), [['PUT', '/projects/enercoin/aliases', { aliases: ['enercoyn'] }]]);
});

test('PATCH /projects/:id refuses anything but an aliases array before calling the router', async () => {
  stub.calls.length = 0;
  for (const body of [{}, { aliases: 'x' }, { aliases: [3] }, { aliases: [], cwd: '/tmp' }]) {
    assert.equal((await patchAliases('enercoin', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await patchAliases('..%2Fetc', { aliases: [] })).status, 400);
  assert.equal(stub.calls.length, 0);
});

test('router 400 and 404 pass through with their message', async () => {
  const missing = await patchAliases('acme', { aliases: [] });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'unknown project');
  const long = await patchAliases('enercoin', { aliases: ['a'.repeat(81)] });
  assert.equal(long.status, 400);
  assert.match((await long.json()).error, /80 characters/);
});

test('a router-side failure becomes 502 with the router message', async () => {
  stub.mode = 'broken';
  try {
    const res = await fetch(`${base}/projects`);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /project registry is invalid/);
    assert.equal((await patchAliases('enercoin', { aliases: [] })).status, 502);
  } finally {
    stub.mode = 'ok';
  }
});

test('an unreachable router becomes 502 "agent router unreachable"', async () => {
  await new Promise((resolve) => router.close(resolve));
  const res = await fetch(`${base}/projects`);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'agent router unreachable');
});
