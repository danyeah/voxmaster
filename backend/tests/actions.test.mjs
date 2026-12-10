import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeAction, nextActionStatus } from '../dist/actions.js';

test('valid create_event passes through', () => {
  const a = sanitizeAction({ type: 'create_event', title: 'Call Marco',
    start: '2026-07-25T15:00:00+02:00', end: '2026-07-25T16:00:00+02:00' });
  assert.equal(a.type, 'create_event');
  assert.equal(a.end, '2026-07-25T16:00:00+02:00');
});

test('set_reminder without end gets end=null', () => {
  const a = sanitizeAction({ type: 'set_reminder', title: 'Latte', start: '2026-07-24T08:00:00+02:00' });
  assert.equal(a.end, null);
});

test('create_task accepts an optional date-only due date', () => {
  const a = sanitizeAction({ type: 'create_task', title: 'Book dentist', due: '2026-08-20' });
  assert.equal(a.type, 'create_task');
  assert.equal(a.due, '2026-08-20');
});

test('malformed action returns null, never throws', () => {
  assert.equal(sanitizeAction({ type: 'launch_missiles', title: 'x', start: 'boom' }), null);
  assert.equal(sanitizeAction('garbage'), null);
  assert.equal(sanitizeAction(null), null);
  assert.equal(sanitizeAction({ type: 'create_event', title: 'no date' }), null);
});

test('unparseable ISO start returns null', () => {
  assert.equal(sanitizeAction({ type: 'create_event', title: 'x', start: 'domani' }), null);
});

test('status: action -> proposed, null -> none', () => {
  assert.equal(nextActionStatus({ type: 'set_reminder', title: 'x', start: '2026-07-24T08:00:00+02:00', end: null }), 'proposed');
  assert.equal(nextActionStatus(null), 'none');
});

test('launch_agent passes with a registry-shaped project and a task', () => {
  assert.deepEqual(
    sanitizeAction({ type: 'launch_agent', project: 'enercoin', task: '  Controlla il claim  ' }),
    { type: 'launch_agent', project: 'enercoin', task: 'Controlla il claim' },
  );
});

test('launch_agent with a bad project or task returns null', () => {
  for (const bad of [
    { project: 'Enercoin', task: 'x' },
    { project: '../etc', task: 'x' },
    { project: 'enercoin', task: '' },
    { project: 'enercoin', task: '--dangerously-skip-permissions x' },
    { project: 'enercoin', task: 'a'.repeat(2001) },
    { project: 'enercoin' },
  ]) {
    assert.equal(sanitizeAction({ type: 'launch_agent', ...bad }), null, JSON.stringify(bad));
  }
});
