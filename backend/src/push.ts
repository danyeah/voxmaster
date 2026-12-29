import { config } from './config.js';

export interface PushMessage {
  title: string;
  message: string;
  /** ntfy priority, 1 (min) to 5 (urgent). */
  priority: number;
  tags?: string[];
  /** Opened when the notification is tapped. */
  click?: string;
}

export type Publisher = (message: PushMessage) => Promise<void>;

export function pushEnabled(): boolean {
  return Boolean(config.NTFY_URL && config.NTFY_TOPIC && config.NTFY_TOKEN);
}

/** Publishes through ntfy's JSON API with a write-only token. Throws on any failure. */
export const ntfyPublish: Publisher = async (m) => {
  const res = await fetch(new URL('/', config.NTFY_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.NTFY_TOKEN}` },
    body: JSON.stringify({ topic: config.NTFY_TOPIC, ...m }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
};
