import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Launcher, buildHcArgs, terminalName } from '../dist/launch.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-router-launch-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const project = { id: 'enercoin', name: 'Enercoin', cwd: '/srv/enercoin', aliases: [] };
let n = 0;
const stateFile = () => join(dir, `state-${n++}`, 'launches.json');
const okRunner = (calls) => async (args) => {
  calls.push(args);
  return JSON.stringify({ address: `t${calls.length}`, name: args[args.indexOf('--name') + 1], state: 'live' });
};

test('terminal names are stable per key, differ across keys and fit hc limits', () => {
  const a = terminalName('enercoin', 'voxnotes:n1:1');
  assert.equal(a, terminalName('enercoin', 'voxnotes:n1:1'));
  assert.notEqual(a, terminalName('enercoin', 'voxnotes:n1:2'));
  assert.match(a, /^enercoin-[0-9a-f]{6}$/);
  const long = terminalName('a'.repeat(32), 'k');
  assert.ok(long.length <= 32);
  assert.match(long, /^[a-z0-9_-]{1,32}$/);
});

test('hc argv keeps the task as one trailing argument, whatever it contains', () => {
  const task = 'check "claim" $(rm -rf ~) `id`; echo hi\nsecond line';
  const args = buildHcArgs({ name: 'enercoin-abc123', cwd: '/srv/enercoin', projectId: 'enercoin', agentBin: '/bin/claude', task });
  assert.deepEqual(args, [
    'run', '--bg', '--json', '--no-parent', '--keep',
    '--name', 'enercoin-abc123', '--cwd', '/srv/enercoin',
    '--label', 'project=enercoin', '--label', 'source=agent-router',
    '--', '/bin/claude', task,
  ]);
});

test('the same key launches once, even from a new Launcher on the same state file', async () => {
  const calls = [];
  const file = stateFile();
  const first = new Launcher({ stateFile: file, agentBin: '/bin/claude', run: okRunner(calls) });
  const a = await first.launch(project, 'do it', 'voxnotes:n1:1');
  assert.equal(a.created, true);
  assert.deepEqual(a.result, { terminal: 't1', name: terminalName('enercoin', 'voxnotes:n1:1'), project: 'enercoin' });

  const b = await first.launch(project, 'do it', 'voxnotes:n1:1');
  assert.equal(b.created, false);
  assert.deepEqual(b.result, a.result);

  const second = new Launcher({ stateFile: file, agentBin: '/bin/claude', run: okRunner(calls) });
  const c = await second.launch(project, 'do it', 'voxnotes:n1:1');
  assert.equal(c.created, false);
  assert.equal(calls.length, 1);
});

test('concurrent launches with the same key spawn once', async () => {
  const calls = [];
  const launcher = new Launcher({ stateFile: stateFile(), agentBin: '/bin/claude', run: okRunner(calls) });
  const results = await Promise.all([
    launcher.launch(project, 'do it', 'k'),
    launcher.launch(project, 'do it', 'k'),
    launcher.launch(project, 'do it', 'k'),
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(results.map((r) => r.created).sort(), [false, false, true]);
});

test('a failed spawn is not recorded, so the same key can be retried', async () => {
  const calls = [];
  let fail = true;
  const run = async (args) => {
    if (fail) throw new Error('hc exited 1');
    return okRunner(calls)(args);
  };
  const launcher = new Launcher({ stateFile: stateFile(), agentBin: '/bin/claude', run });
  await assert.rejects(launcher.launch(project, 'do it', 'k'), /hc exited 1/);
  fail = false;
  assert.equal((await launcher.launch(project, 'do it', 'k')).created, true);
});

test('an hc error object or a reply without an address is a failure', async () => {
  const errRun = async () => JSON.stringify({ error: { kind: 'spawn_failed', message: 'cannot start "claude"' } });
  const launcher = new Launcher({ stateFile: stateFile(), agentBin: '/bin/claude', run: errRun });
  await assert.rejects(launcher.launch(project, 'do it', 'k1'), /cannot start "claude"/);
  const odd = new Launcher({ stateFile: stateFile(), agentBin: '/bin/claude', run: async () => '{}' });
  await assert.rejects(odd.launch(project, 'do it', 'k2'), /unexpected hc output/);
});
