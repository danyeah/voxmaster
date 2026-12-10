import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRegistry } from '../dist/registry.js';
import { loadConfig } from '../dist/config.js';

const yes = () => true;
const entry = (over = {}) => ({ id: 'enercoin', name: 'Enercoin', cwd: '/srv/enercoin', ...over });

test('a valid registry parses and aliases default to []', () => {
  assert.deepEqual(parseRegistry([entry()], yes), [
    { id: 'enercoin', name: 'Enercoin', cwd: '/srv/enercoin', aliases: [] },
  ]);
});

test('duplicate ids are rejected', () => {
  assert.throws(() => parseRegistry([entry(), entry({ name: 'Other' })], yes), /duplicate project id: enercoin/);
});

test('ids outside ^[a-z0-9-]{1,32}$ are rejected', () => {
  for (const id of ['Enercoin', 'ener coin', '', 'a'.repeat(33), '../x']) {
    assert.throws(() => parseRegistry([entry({ id })], yes), undefined, `id ${JSON.stringify(id)}`);
  }
});

test('relative or missing working directories are rejected', () => {
  assert.throws(() => parseRegistry([entry({ cwd: 'Scaling/Enercoin' })], yes));
  assert.throws(() => parseRegistry([entry()], () => false), /cwd is not a directory: \/srv\/enercoin/);
});

test('an empty registry is rejected', () => {
  assert.throws(() => parseRegistry([], yes));
});

test('config requires a token of at least 16 chars and an absolute AGENT_BIN', () => {
  const base = { ROUTER_TOKEN: 'x'.repeat(16), AGENT_BIN: '/usr/bin/claude' };
  assert.equal(loadConfig(base).PORT, 8031);
  assert.equal(loadConfig(base).LLM_URL, 'http://127.0.0.1:8020');
  assert.throws(() => loadConfig({ ...base, ROUTER_TOKEN: 'short' }));
  assert.throws(() => loadConfig({ ...base, AGENT_BIN: 'claude' }));
});
