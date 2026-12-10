import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Stub agent-router: started before the backend modules read their config.
const stub = { mode: 'ok', calls: [] };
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
      return send(201, { terminal: 't9', name: `${body.project}-abc123`, project: body.project });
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
