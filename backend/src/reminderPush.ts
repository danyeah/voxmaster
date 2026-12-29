import { db } from './db.js';
import { Publisher } from './push.js';

/** A reminder whose time passed longer ago than this (server down, first deploy) is not pushed late. */
const STALE_MS = 10 * 60 * 1000;

/**
 * Pushes executed reminders whose time has come, once per action revision. The phone's own alarm stays
 * the primary one; this is the copy for every device subscribed to ntfy. Returns how many were pushed.
 */
export async function pushDueReminders(now: Date, publish: Publisher): Promise<number> {
  const rows = db.prepare(
    `SELECT id, action, action_revision FROM notes
     WHERE action_status = 'executed'
       AND json_extract(action, '$.type') = 'set_reminder'
       AND (reminder_pushed_revision IS NULL OR reminder_pushed_revision != action_revision)`
  ).all() as { id: string; action: string; action_revision: number }[];
  let pushed = 0;
  for (const row of rows) {
    const action = JSON.parse(row.action) as { title?: string; start?: string };
    const start = Date.parse(action.start ?? '');
    if (Number.isNaN(start) || start > now.getTime() || now.getTime() - start > STALE_MS) continue;
    try {
      await publish({
        title: `⏰ ${action.title ?? 'Reminder'}`,
        message: `VoxMaster reminder · ${new Date(start).toLocaleTimeString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit' })}`,
        priority: 5,
        tags: ['alarm_clock'],
        click: `voxmaster://note/${row.id}`,
      });
    } catch (e) {
      console.error(`[push] reminder ${row.id} not delivered, retrying next tick:`, e);
      continue;
    }
    db.prepare(`UPDATE notes SET reminder_pushed_revision = ? WHERE id = ?`).run(row.action_revision, row.id);
    pushed++;
  }
  return pushed;
}

/** Checks every 30 seconds; ticks never overlap. */
export function startReminderPush(publish: Publisher, everyMs = 30000): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pushDueReminders(new Date(), publish);
    } catch (e) {
      console.error('[push] reminder check failed:', e);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, everyMs);
  void tick();
  return () => clearInterval(timer);
}
