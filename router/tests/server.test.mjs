import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../dist/server.js';

const TOKEN = 'test-token-0123456789';
const projects = [{ id: 'enercoin', name: 'Enercoin', cwd: '/srv/enercoin', aliases: [] }];
const state = { registryBroken: false, routeFails: false, launchFails: false, launched: new Map() };

const app = createApp({
  token: TOKEN,
  loadProjects: () => {
    if (state.registryBroken) throw new Error('duplicate project id: enercoin');
    return projects;
  },
  route: async (text) => {
    if (state.routeFails) throw new Error('llm HTTP 500');
    return text.includes('enercoin') ? { project: 'enercoin', task: 'Check the claim' } : null;
  },
  launcher: {
    launch: async (project, task, key) => {
      if (state.launchFails) throw new Error('herdr-core failed: no such program');
      if (state.launched.has(key)) return { result: state.launched.get(key), created: false };
      const result = { terminal: 't9', name: `${project.id}-abc123`, project: project.id };
      state.launched.set(key, result);
      return { result, created: true };
    },
  },
});

let server;
let base;
before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));
after(() => server.close());

const post = (path, body, token = TOKEN) => fetch(base + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

test('health needs no token and reports the project count', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, projects: 1 });
});

test('route and launch reject a missing or wrong token', async () => {
  assert.equal((await post('/route', { text: 'x' }, null)).status, 401);
  assert.equal((await post('/route', { text: 'x' }, 'wrong-token-0123456789')).status, 401);
  assert.equal((await post('/launch', { project: 'enercoin', task: 'x', key: 'k' }, null)).status, 401);
});

test('route returns the match or null and validates the body', async () => {
  const hit = await post('/route', { text: 'controlliamo su enercoin il claim' });
  assert.equal(hit.status, 200);
  assert.deepEqual(await hit.json(), { match: { project: 'enercoin', task: 'Check the claim' } });
  assert.deepEqual(await (await post('/route', { text: 'compra il latte' })).json(), { match: null });
  assert.equal((await post('/route', { text: '' })).status, 400);
  assert.equal((await post('/route', { text: 'a'.repeat(4001) })).status, 400);
  assert.equal((await post('/route', {})).status, 400);
});

test('route answers 502 when the LLM fails', async () => {
  state.routeFails = true;
  try {
    assert.equal((await post('/route', { text: 'enercoin' })).status, 502);
  } finally {
    state.routeFails = false;
  }
});

test('launch creates once, then replays the same result', async () => {
  const body = { project: 'enercoin', task: 'Check the claim', key: 'voxnotes:n1:1' };
  const first = await post('/launch', body);
  assert.equal(first.status, 201);
  const result = await first.json();
  assert.deepEqual(result, { terminal: 't9', name: 'enercoin-abc123', project: 'enercoin' });
  const again = await post('/launch', body);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), result);
});

test('launch rejects unknown projects, bad bodies and flag-like tasks', async () => {
  assert.equal((await post('/launch', { project: 'acme', task: 'x', key: 'k2' })).status, 404);
  assert.equal((await post('/launch', { project: 'enercoin', task: '', key: 'k3' })).status, 400);
  assert.equal((await post('/launch', { project: 'enercoin', task: '--help', key: 'k4' })).status, 400);
  assert.equal((await post('/launch', { project: 'enercoin', task: 'x' })).status, 400);
  assert.equal((await post('/launch', { project: '../etc', task: 'x', key: 'k5' })).status, 400);
});

test('launch answers 502 when herdr-core fails', async () => {
  state.launchFails = true;
  try {
    const res = await post('/launch', { project: 'enercoin', task: 'x', key: 'k6' });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /herdr-core failed/);
  } finally {
    state.launchFails = false;
  }
});

test('an invalid registry answers 500 on route and launch', async () => {
  state.registryBroken = true;
  try {
    assert.equal((await post('/route', { text: 'enercoin' })).status, 500);
    assert.equal((await post('/launch', { project: 'enercoin', task: 'x', key: 'k7' })).status, 500);
  } finally {
    state.registryBroken = false;
  }
});
