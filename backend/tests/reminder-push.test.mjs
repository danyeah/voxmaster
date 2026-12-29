import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'voxnotes-reminder-push-'));
process.env.DATA_DIR = dataDir;

const { db } = await import('../dist/db.js');
const { pushDueReminders } = await import('../dist/reminderPush.js');

after(() => rmSync(dataDir, { recursive: true, force: true }));

const NOW = new Date('2026-12-29T18:00:00+01:00');
const at = (minutes) => new Date(NOW.getTime() + minutes * 60000).toISOString();
let n = 0;
function note({ type = 'set_reminder', status = 'executed', start = at(-1), revision = 1, title = 'Chiamare Marco' } = {}) {
  const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  db.prepare(
    `INSERT INTO notes (id, duration_sec, transcript, summary, intent, topic_id, needs_topic_review, tags, embedding,
                        action, action_status, action_revision)
     VALUES (?, 0, 't', 's', 'set_reminder', 'inbox', 0, '[]', '[]', ?, ?, ?)`
  ).run(id, JSON.stringify({ type, title, start, end: null }), status, revision);
  return id;
}

function collector(failFirst = false) {
  const sent = [];
  let fail = failFirst;
  return {
    sent,
    publish: async (m) => {
      if (fail) { fail = false; throw new Error('ntfy down'); }
      sent.push(m);
    },
  };
}

test('a due executed reminder is pushed once, urgent, with a link to its note', async () => {
  const id = note();
  const c = collector();
  assert.equal(await pushDueReminders(NOW, c.publish), 1);
  assert.equal(await pushDueReminders(NOW, c.publish), 0);
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0].title, '⏰ Chiamare Marco');
  assert.equal(c.sent[0].priority, 5);
  assert.equal(c.sent[0].click, `voxmaster://note/${id}`);
  assert.deepEqual(c.sent[0].tags, ['alarm_clock']);
  db.prepare('DELETE FROM notes').run();
});

test('future, dismissed, proposed, non-reminder and stale reminders are not pushed', async () => {
  note({ start: at(5) });
  note({ status: 'dismissed' });
  note({ status: 'proposed' });
  note({ type: 'create_event' });
  note({ start: at(-11) });
  const c = collector();
  assert.equal(await pushDueReminders(NOW, c.publish), 0);
  assert.equal(c.sent.length, 0);
  db.prepare('DELETE FROM notes').run();
});

test('a failed publish is retried on the next tick', async () => {
  note();
  const c = collector(true);
  assert.equal(await pushDueReminders(NOW, c.publish), 0);
  assert.equal(await pushDueReminders(NOW, c.publish), 1);
  assert.equal(c.sent.length, 1);
  db.prepare('DELETE FROM notes').run();
});

test('a reminder edited and executed again (new revision) is pushed again', async () => {
  const id = note();
  const c = collector();
  await pushDueReminders(NOW, c.publish);
  db.prepare(`UPDATE notes SET action_revision = 2 WHERE id = ?`).run(id);
  assert.equal(await pushDueReminders(NOW, c.publish), 1);
  assert.equal(c.sent.length, 2);
  db.prepare('DELETE FROM notes').run();
});
