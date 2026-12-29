import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { AgentWatcher, ntfyPublisher } from '../dist/push.js';

const launches = new Map([
  ['enercoin-aaaaaa', { key: 'voxnotes:a1b2c3d4-0000-4000-8000-000000000001:2', project: 'enercoin' }],
  ['iotruck-bbbbbb', { key: 'manual-key', project: 'iotruck' }],
]);

function watcher(sequence) {
  const sent = [];
  let i = 0;
  const w = new AgentWatcher({
    statuses: async () => {
      const next = sequence[Math.min(i++, sequence.length - 1)];
      if (next instanceof Error) throw next;
      return next;
    },
    launches: () => launches,
    publish: async (m) => { sent.push(m); },
  });
  return { w, sent };
}

const live = (status) => ({ state: 'live', status });

test('the first reading only primes: agents already done at start are not announced', async () => {
  const { w, sent } = watcher([{ 'enercoin-aaaaaa': live('done') }]);
  await w.refresh();
  await w.refresh();
  assert.equal(sent.length, 0);
});

test('working → done and working → blocked are pushed once, with a link to the note', async () => {
  const { w, sent } = watcher([
    { 'enercoin-aaaaaa': live('working'), 'iotruck-bbbbbb': live('working') },
    { 'enercoin-aaaaaa': live('done'), 'iotruck-bbbbbb': live('blocked') },
    { 'enercoin-aaaaaa': live('done'), 'iotruck-bbbbbb': live('blocked') },
  ]);
  await w.refresh();
  await w.refresh();
  await w.refresh();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], {
    title: '🤖 enercoin-aaaaaa · DONE',
    message: 'enercoin: the agent has finished',
    priority: 4,
    tags: ['white_check_mark'],
    click: 'voxmaster://note/a1b2c3d4-0000-4000-8000-000000000001',
  });
  assert.equal(sent[1].title, '🤖 iotruck-bbbbbb · WAITING');
  assert.equal(sent[1].message, 'iotruck: the agent is waiting for your answer');
  assert.equal(sent[1].click, undefined, 'a key that is not a VoxMaster note gives no link');
});

test('idle, working, error and closed terminals are not pushed; done again after work is', async () => {
  const { w, sent } = watcher([
    { 'enercoin-aaaaaa': live('done') },
    { 'enercoin-aaaaaa': live('idle') },
    { 'enercoin-aaaaaa': live('working') },
    { 'enercoin-aaaaaa': live('error') },
    { 'enercoin-aaaaaa': { state: 'finished', status: null } },
    { 'enercoin-aaaaaa': live('working') },
    { 'enercoin-aaaaaa': live('done') },
  ]);
  for (let n = 0; n < 7; n++) await w.refresh();
  assert.deepEqual(sent.map((m) => m.title), ['🤖 enercoin-aaaaaa · DONE']);
});

test('an agent launched after start that is already done gets pushed', async () => {
  const { w, sent } = watcher([{}, { 'enercoin-aaaaaa': live('done') }]);
  await w.refresh();
  await w.refresh();
  assert.equal(sent.length, 1);
});

test('a failed reading keeps the last state, and a failed publish does not stop the watcher', async () => {
  const sent = [];
  let fail = true;
  const readings = [
    { 'enercoin-aaaaaa': live('working') },
    new Error('hc down'),
    { 'enercoin-aaaaaa': live('done') },
    { 'iotruck-bbbbbb': live('blocked'), 'enercoin-aaaaaa': live('done') },
  ];
  let i = 0;
  const w = new AgentWatcher({
    statuses: async () => {
      const r = readings[i++];
      if (r instanceof Error) throw r;
      return r;
    },
    launches: () => launches,
    publish: async (m) => {
      if (fail) { fail = false; throw new Error('ntfy down'); }
      sent.push(m);
    },
  });
  await w.refresh();
  await w.refresh();
  await w.refresh(); // done → publish fails, logged
  await w.refresh(); // blocked → published
  assert.deepEqual(sent.map((m) => m.title), ['🤖 iotruck-bbbbbb · WAITING']);
});

test('concurrent refreshes run one after the other', async () => {
  let running = 0;
  let overlap = false;
  const w = new AgentWatcher({
    statuses: async () => {
      running++;
      if (running > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return {};
    },
    launches: () => launches,
    publish: async () => {},
  });
  await Promise.all([w.refresh(), w.refresh(), w.refresh()]);
  assert.equal(overlap, false);
});

test('ntfyPublisher posts JSON to the server root with the bearer token', async () => {
  const got = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(got.length === 1 ? 200 : 403);
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const publish = ntfyPublisher({ url: `http://127.0.0.1:${server.address().port}`, topic: 'voxmaster', token: 'tk_test' });
    await publish({ title: 't', message: 'm', priority: 4, tags: ['x'], click: 'voxmaster://note/n' });
    assert.deepEqual(got[0], {
      method: 'POST', url: '/', auth: 'Bearer tk_test',
      body: { topic: 'voxmaster', title: 't', message: 'm', priority: 4, tags: ['x'], click: 'voxmaster://note/n' },
    });
    await assert.rejects(publish({ title: 't', message: 'm', priority: 3 }), /ntfy HTTP 403/);
  } finally {
    server.close();
  }
});
