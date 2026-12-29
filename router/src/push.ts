import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { AgentStatus } from './launch.js';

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

/** Publishes through ntfy's JSON API with a write-only token. Throws on any failure. */
export function ntfyPublisher(opts: { url: string; topic: string; token: string }): Publisher {
  return async (m) => {
    const res = await fetch(new URL('/', opts.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.token}` },
      body: JSON.stringify({ topic: opts.topic, ...m }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  };
}

const PUSHED: Partial<Record<NonNullable<AgentStatus['status']>, { label: string; text: string; tag: string }>> = {
  done: { label: 'DONE', text: 'the agent has finished', tag: 'white_check_mark' },
  blocked: { label: 'WAITING', text: 'the agent is waiting for your answer', tag: 'question' },
};

/** The note a launch came from: the backend's launch keys are `voxnotes:<note id>:<revision>`. */
function noteLink(key: string): string | undefined {
  const m = /^voxnotes:([0-9a-f-]{1,64}):\d+$/i.exec(key);
  return m ? `voxmaster://note/${m[1]}` : undefined;
}

/**
 * Compares successive readings of the launched agents and pushes when one turns done or blocked.
 * The first reading only primes, so a restart never replays old states.
 */
export class AgentWatcher {
  private last: Record<string, AgentStatus> | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      statuses: () => Promise<Record<string, AgentStatus>>;
      launches: () => Map<string, { key: string; project: string }>;
      publish: Publisher;
    },
  ) {}

  refresh(): Promise<void> {
    // Never rejects: callers fire and forget, and one failure must not break the chain.
    this.chain = this.chain
      .then(() => this.refreshOnce())
      .catch((e) => console.error('[push] refresh failed:', e));
    return this.chain;
  }

  private async refreshOnce(): Promise<void> {
    let now: Record<string, AgentStatus>;
    try {
      now = await this.opts.statuses();
    } catch (e) {
      console.error('[push] reading agent states failed:', e);
      return;
    }
    const before = this.last;
    this.last = now;
    if (!before) return;
    const launches = this.opts.launches();
    for (const [name, s] of Object.entries(now)) {
      const look = s.state === 'live' && s.status ? PUSHED[s.status] : undefined;
      if (!look || before[name]?.status === s.status) continue;
      const launch = launches.get(name);
      const project = launch?.project ?? name;
      const click = launch ? noteLink(launch.key) : undefined;
      try {
        await this.opts.publish({
          title: `🤖 ${name} · ${look.label}`,
          message: `${project}: ${look.text}`,
          priority: 4,
          tags: [look.tag],
          ...(click ? { click } : {}),
        });
      } catch (e) {
        console.error(`[push] ${name} ${look.label} not delivered:`, e);
      }
    }
  }
}

/**
 * Follows `hc events` for the router's terminals and calls onChange (debounced) on every event, plus a
 * slow poll as a safety net. Events are only a trigger: the state is always re-read with `hc ls`.
 */
export function followAgentEvents(hcBin: string, onChange: () => void, pollMs = 60000): () => void {
  let stopped = false;
  let backoff = 2000;
  let timer: NodeJS.Timeout | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  const trigger = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; onChange(); }, 500);
  };
  const start = () => {
    if (stopped) return;
    child = spawn(hcBin, ['events', '--json', '--label', 'source=agent-router'], { stdio: ['ignore', 'pipe', 'pipe'] });
    createInterface({ input: child.stdout! }).on('line', () => { backoff = 2000; trigger(); });
    child.stderr!.on('data', (d) => console.error('[push] hc events:', String(d).trim().slice(0, 300)));
    child.on('error', (e) => console.error('[push] hc events failed to start:', e));
    child.on('close', (code) => {
      if (stopped) return;
      console.error(`[push] hc events ended (${code}); retrying in ${backoff / 1000}s`);
      setTimeout(start, backoff);
      backoff = Math.min(backoff * 2, 60000);
    });
  };
  start();
  const poll = setInterval(onChange, pollMs);
  return () => {
    stopped = true;
    clearInterval(poll);
    if (timer) clearTimeout(timer);
    child?.kill();
  };
}
