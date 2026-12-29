import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  const file = stateFile();
  const launcher = new Launcher({ stateFile: file, agentBin: '/bin/claude', run });
  await assert.rejects(launcher.launch(project, 'do it', 'k'), /hc exited 1/);
  assert.equal(existsSync(file), false);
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

for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
  test(`prototype-like key "${key}" launches once and is persisted`, async () => {
    const calls = [];
    const file = stateFile();
    const first = new Launcher({ stateFile: file, agentBin: '/bin/claude', run: okRunner(calls) });
    const a = await first.launch(project, 'do it', key);
    assert.equal(a.created, true);
    assert.match(a.result.terminal, /^t\d+$/);
    assert.deepEqual(a.result, { terminal: a.result.terminal, name: terminalName('enercoin', key), project: 'enercoin' });

    const second = new Launcher({ stateFile: file, agentBin: '/bin/claude', run: okRunner(calls) });
    const b = await second.launch(project, 'do it', key);
    assert.equal(b.created, false);
    assert.deepEqual(b.result, a.result);
    assert.equal(calls.length, 1);
  });
}

for (const [label, content] of [['truncated JSON', '{ not json'], ['null', 'null'], ['array', '[]']]) {
  test(`a corrupt state file (${label}) fails closed without spawning or rewriting it`, async () => {
    const calls = [];
    const file = stateFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    const launcher = new Launcher({ stateFile: file, agentBin: '/bin/claude', run: okRunner(calls) });
    await assert.rejects(launcher.launch(project, 'do it', 'k'), /launch state file is corrupt/);
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(file, 'utf8'), content);
  });
}

const lsOutput = JSON.stringify({
  hidden_finished: 0,
  terminals: [
    { address: 't1', agent: 'claude-code', name: 'enercoin-aaaaaa', state: 'live', status: 'working', turn: 3 },
    { address: 't2', agent: 'claude-code', name: 'enercoin-bbbbbb', state: 'live', status: 'done', turn: 4 },
    { address: 't3', agent: 'zsh', name: 'enercoin-cccccc', state: 'finished', exit_code: 1, reason: 'killed' },
    { address: 't4', agent: 'claude-code', name: 'private-work', state: 'live', status: 'idle' },
    { address: 't5', agent: 'zsh', state: 'live' },
  ],
});

function seededLauncher(run) {
  const file = stateFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    k1: { terminal: 't1', name: 'enercoin-aaaaaa', project: 'enercoin' },
    k2: { terminal: 't2', name: 'enercoin-bbbbbb', project: 'enercoin' },
    k3: { terminal: 't3', name: 'enercoin-cccccc', project: 'enercoin' },
    k4: { terminal: 't9', name: 'enercoin-dddddd', project: 'enercoin' },
  }));
  return new Launcher({ stateFile: file, agentBin: '/bin/claude', run });
}

test('statuses lists only terminals this router launched, with one hc call', async () => {
  const calls = [];
  const launcher = seededLauncher(async (args) => { calls.push(args); return lsOutput; });
  assert.deepEqual(await launcher.statuses(), {
    'enercoin-aaaaaa': { state: 'live', status: 'working' },
    'enercoin-bbbbbb': { state: 'live', status: 'done' },
    'enercoin-cccccc': { state: 'finished', status: null },
  });
  assert.deepEqual(calls, [['ls', '--all', '--json']]);
});

test('statuses without any launch does not call hc', async () => {
  const calls = [];
  const launcher = new Launcher({ stateFile: stateFile(), agentBin: '/bin/claude', run: async (a) => { calls.push(a); return lsOutput; } });
  assert.deepEqual(await launcher.statuses(), {});
  assert.equal(calls.length, 0);
});

test('statuses ignores unknown status values and rejects unexpected hc output', async () => {
  const odd = JSON.stringify({ terminals: [{ name: 'enercoin-aaaaaa', state: 'live', status: { app: 'x' } }, { name: 'enercoin-bbbbbb', state: 42 }] });
  assert.deepEqual(await seededLauncher(async () => odd).statuses(), {
    'enercoin-aaaaaa': { state: 'live', status: null },
  });
  await assert.rejects(seededLauncher(async () => 'nope').statuses(), /unexpected hc output/);
  await assert.rejects(seededLauncher(async () => '{}').statuses(), /unexpected hc output/);
});

test('statuses keeps blocked and error, and launches maps names back to their keys', async () => {
  const out = JSON.stringify({ terminals: [
    { name: 'enercoin-aaaaaa', state: 'live', status: 'blocked' },
    { name: 'enercoin-bbbbbb', state: 'live', status: 'error' },
  ] });
  const launcher = seededLauncher(async () => out);
  assert.deepEqual(await launcher.statuses(), {
    'enercoin-aaaaaa': { state: 'live', status: 'blocked' },
    'enercoin-bbbbbb': { state: 'live', status: 'error' },
  });
  assert.deepEqual(launcher.launches().get('enercoin-bbbbbb'), { key: 'k2', project: 'enercoin' });
  assert.equal(launcher.launches().size, 4);
});
