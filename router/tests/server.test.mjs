import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../dist/server.js';
import { AliasError, ConflictError, InvalidInputError, UnknownProjectError } from '../dist/registry.js';

const TOKEN = 'test-token-0123456789';
const projects = [{ id: 'enercoin', name: 'Enercoin', cwd: '/srv/enercoin', aliases: [] }];
const state = { registryBroken: false, routeFails: false, launchFails: false, launched: new Map(), aliasCalls: [], addCalls: [] };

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
  updateAliases: (id, aliases) => {
    state.aliasCalls.push({ id, aliases });
    if (state.registryBroken) throw new Error('duplicate project id: enercoin');
    if (id !== 'enercoin') throw new UnknownProjectError(`unknown project: ${id}`);
    if (aliases.some((a) => a.length > 80)) throw new AliasError('an alias is longer than 80 characters');
    return { id, name: 'Enercoin', aliases };
  },
  candidates: () => {
    if (state.registryBroken) throw new Error('duplicate project id: enercoin');
    return { roots: ['Scaling'], candidates: [{ cwd: '/srv/Scaling/Fresh', root: 'Scaling', folder: 'Fresh' }] };
  },
  addProject: (cwd, name) => {
    state.addCalls.push({ cwd, name });
    if (state.registryBroken) throw new Error('duplicate project id: enercoin');
    if (cwd !== '/srv/Scaling/Fresh') throw new InvalidInputError('folder is not available to add');
    if (name.toLowerCase() === 'enercoin') throw new ConflictError('project id already exists: enercoin');
    return { id: 'fresh', name, aliases: [] };
  },
  launcher: {
    launch: async (project, task, key) => {
      if (state.launchFails) throw new Error('herdr-core failed: no such program');
      if (state.launched.has(key)) return { result: state.launched.get(key), created: false };
      const result = { terminal: 't9', name: `${project.id}-abc123`, project: project.id };
      state.launched.set(key, result);
      return { result, created: true };
    },
    statuses: async () => {
      if (state.launchFails) throw new Error('herdr-core failed: server not running');
      return { 'enercoin-abc123': { state: 'live', status: 'done' } };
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

const send = (method, path, body, token = TOKEN) => fetch(base + path, {
  method,
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('projects routes reject a missing token', async () => {
  assert.equal((await send('GET', '/projects', undefined, null)).status, 401);
  assert.equal((await send('PUT', '/projects/enercoin/aliases', { aliases: [] }, null)).status, 401);
});

test('GET /projects lists id, name and aliases but never the working directory', async () => {
  const res = await send('GET', '/projects');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { projects: [{ id: 'enercoin', name: 'Enercoin', aliases: [] }] });
});

test('PUT /projects/:id/aliases passes the aliases through and returns the updated project', async () => {
  state.aliasCalls = [];
  const res = await send('PUT', '/projects/enercoin/aliases', { aliases: ['ener coin', 'enercoyn'] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { project: { id: 'enercoin', name: 'Enercoin', aliases: ['ener coin', 'enercoyn'] } });
  assert.deepEqual(state.aliasCalls, [{ id: 'enercoin', aliases: ['ener coin', 'enercoyn'] }]);
});

test('PUT /projects/:id/aliases accepts nothing but an aliases array of strings', async () => {
  state.aliasCalls = [];
  for (const body of [
    {},
    { aliases: 'ener coin' },
    { aliases: [1] },
    { aliases: [], cwd: '/tmp' },
    { aliases: [], id: 'paseo' },
    { aliases: [], name: 'Other' },
  ]) {
    assert.equal((await send('PUT', '/projects/enercoin/aliases', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await send('PUT', '/projects/..%2Fetc/aliases', { aliases: [] })).status, 400);
  assert.deepEqual(state.aliasCalls, [], 'invalid requests never reach the registry');
});

test('PUT /projects/:id/aliases maps registry errors to 404, 400 and 500', async () => {
  assert.equal((await send('PUT', '/projects/acme/aliases', { aliases: [] })).status, 404);
  const long = await send('PUT', '/projects/enercoin/aliases', { aliases: ['a'.repeat(81)] });
  assert.equal(long.status, 400);
  assert.match((await long.json()).error, /80 characters/);
  state.registryBroken = true;
  try {
    assert.equal((await send('GET', '/projects')).status, 500);
    assert.equal((await send('PUT', '/projects/enercoin/aliases', { aliases: [] })).status, 500);
  } finally {
    state.registryBroken = false;
  }
});

test('candidate and add routes reject a missing token', async () => {
  assert.equal((await send('GET', '/projects/candidates', undefined, null)).status, 401);
  assert.equal((await send('POST', '/projects', { cwd: '/srv/Scaling/Fresh', name: 'Fresh' }, null)).status, 401);
});

test('GET /projects/candidates lists the roots and the folders that can be added', async () => {
  const res = await send('GET', '/projects/candidates');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    roots: ['Scaling'],
    candidates: [{ cwd: '/srv/Scaling/Fresh', root: 'Scaling', folder: 'Fresh' }],
  });
});

test('POST /projects adds a project from a candidate folder and answers 201', async () => {
  state.addCalls = [];
  const res = await send('POST', '/projects', { cwd: '/srv/Scaling/Fresh', name: 'Fresh' });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { project: { id: 'fresh', name: 'Fresh', aliases: [] } });
  assert.deepEqual(state.addCalls, [{ cwd: '/srv/Scaling/Fresh', name: 'Fresh' }]);
});

test('POST /projects accepts only { cwd, name } strings', async () => {
  state.addCalls = [];
  for (const body of [
    {},
    { cwd: '/srv/Scaling/Fresh' },
    { name: 'Fresh' },
    { cwd: 1, name: 'Fresh' },
    { cwd: '/srv/Scaling/Fresh', name: 'Fresh', id: 'root' },
    { cwd: '/srv/Scaling/Fresh', name: 'Fresh', aliases: [] },
  ]) {
    assert.equal((await send('POST', '/projects', body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(state.addCalls, [], 'invalid requests never reach the registry');
});

test('POST /projects maps registry errors to 400, 409 and 500', async () => {
  const outside = await send('POST', '/projects', { cwd: '/etc', name: 'Etc' });
  assert.equal(outside.status, 400);
  assert.match((await outside.json()).error, /not available/);
  const dup = await send('POST', '/projects', { cwd: '/srv/Scaling/Fresh', name: 'Enercoin' });
  assert.equal(dup.status, 409);
  assert.match((await dup.json()).error, /already exists/);
  state.registryBroken = true;
  try {
    assert.equal((await send('GET', '/projects/candidates')).status, 500);
    assert.equal((await send('POST', '/projects', { cwd: '/srv/Scaling/Fresh', name: 'Fresh' })).status, 500);
  } finally {
    state.registryBroken = false;
  }
});

test('agents/status needs the token and relays the launcher statuses', async () => {
  assert.equal((await fetch(`${base}/agents/status`)).status, 401);
  const auth = { headers: { Authorization: `Bearer ${TOKEN}` } };
  const ok = await fetch(`${base}/agents/status`, auth);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { agents: { 'enercoin-abc123': { state: 'live', status: 'done' } } });
  state.launchFails = true;
  try {
    const bad = await fetch(`${base}/agents/status`, auth);
    assert.equal(bad.status, 502);
    assert.match((await bad.json()).error, /server not running/);
  } finally {
    state.launchFails = false;
  }
});
