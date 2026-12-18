import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-projects-off-'));
process.env.DATA_DIR = dataDir;
delete process.env.AGENT_ROUTER_URL;
delete process.env.AGENT_ROUTER_TOKEN;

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
  rmSync(dataDir, { recursive: true, force: true });
});

test('without router settings the project routes say so with 503', async () => {
  const list = await fetch(`${base}/projects`);
  assert.equal(list.status, 503);
  assert.equal((await list.json()).error, 'agent router is not configured');
  const patch = await fetch(`${base}/projects/enercoin`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aliases: [] }),
  });
  assert.equal(patch.status, 503);
  assert.equal((await fetch(`${base}/projects/candidates`)).status, 503);
  const add = await fetch(`${base}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd: '/x', name: 'x' }),
  });
  assert.equal(add.status, 503);
  assert.equal((await fetch(`${base}/agents/status`)).status, 503);
});
