import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Project } from './registry.js';

export interface LaunchResult {
  terminal: string;
  name: string;
  project: string;
}

/** herdr-core's agent states; `blocked` means it is waiting for an answer or a permission. */
const AGENT_STATUSES = ['working', 'idle', 'done', 'blocked', 'error'] as const;

/** `status` is what herdr-core detects of the agent inside a live terminal; null when it detects none. */
export interface AgentStatus {
  state: 'live' | 'finished';
  status: (typeof AGENT_STATUSES)[number] | null;
}

/** Runs herdr-core with an argument array and resolves with its stdout. */
export type HcRunner = (args: string[]) => Promise<string>;

/** `hc run --name` allows 1-32 of a-z 0-9 - _ : project id (max 25) + '-' + 6 hex. */
export function terminalName(projectId: string, key: string): string {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 6);
  return `${projectId.slice(0, 25)}-${hash}`;
}

export function buildHcArgs(p: {
  name: string;
  cwd: string;
  projectId: string;
  agentBin: string;
  task: string;
}): string[] {
  return [
    'run', '--bg', '--json', '--no-parent', '--keep',
    '--name', p.name, '--cwd', p.cwd,
    '--label', `project=${p.projectId}`, '--label', 'source=agent-router',
    '--', p.agentBin, p.task,
  ];
}

/** No shell: the task reaches the agent as a single argv element. */
export function execHc(hcBin: string): HcRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(hcBin, args, { timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const detail = (stdout || stderr || error.message).toString().trim().slice(0, 500);
          return reject(new Error(`herdr-core failed: ${detail}`));
        }
        resolve(stdout.toString());
      });
    });
}

function parseHcOutput(stdout: string): string {
  let parsed: { address?: unknown; error?: { message?: unknown } };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`unexpected hc output: ${stdout.slice(0, 200)}`);
  }
  if (parsed.error) throw new Error(`herdr-core failed: ${String(parsed.error.message ?? 'unknown error')}`);
  if (typeof parsed.address !== 'string' || !parsed.address) {
    throw new Error(`unexpected hc output: ${stdout.slice(0, 200)}`);
  }
  return parsed.address;
}

export class Launcher {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: { stateFile: string; agentBin: string; run: HcRunner }) {}

  /** Serialised in-process so concurrent requests with one key spawn a single terminal. */
  launch(project: Project, task: string, key: string): Promise<{ result: LaunchResult; created: boolean }> {
    const next = this.chain.then(() => this.launchOnce(project, task, key));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async launchOnce(project: Project, task: string, key: string) {
    const state = this.readState();
    const known = state.get(key);
    if (known) return { result: known, created: false };

    const name = terminalName(project.id, key);
    const stdout = await this.opts.run(
      buildHcArgs({ name, cwd: project.cwd, projectId: project.id, agentBin: this.opts.agentBin, task }),
    );
    const result: LaunchResult = { terminal: parseHcOutput(stdout), name, project: project.id };
    state.set(key, result);
    // If this write fails after a successful spawn, the key stays unrecorded. A retry then reuses the
    // same --name, which herdr-core refuses while that terminal is live: the caller gets an error, never
    // a duplicate agent.
    this.writeState(state);
    return { result, created: true };
  }

  /** Terminal name → the launch key and project it came from. */
  launches(): Map<string, { key: string; project: string }> {
    const out = new Map<string, { key: string; project: string }>();
    for (const [key, r] of this.readState()) out.set(r.name, { key, project: r.project });
    return out;
  }

  /** Live state of the terminals this router launched, keyed by terminal name. Other terminals never leave. */
  async statuses(): Promise<Record<string, AgentStatus>> {
    const names = new Set([...this.readState().values()].map((r) => r.name));
    if (names.size === 0) return {};
    const stdout = await this.opts.run(['ls', '--all', '--json']);
    let terminals: unknown;
    try {
      terminals = (JSON.parse(stdout) as { terminals?: unknown }).terminals;
    } catch {
      throw new Error(`unexpected hc output: ${stdout.slice(0, 200)}`);
    }
    if (!Array.isArray(terminals)) throw new Error(`unexpected hc output: ${stdout.slice(0, 200)}`);
    const out: Record<string, AgentStatus> = {};
    for (const t of terminals as Array<Record<string, unknown>>) {
      if (!t || typeof t.name !== 'string' || !names.has(t.name)) continue;
      if (t.state !== 'live' && t.state !== 'finished') continue;
      const status = AGENT_STATUSES.find((s) => s === t.status) ?? null;
      out[t.name] = { state: t.state, status: t.state === 'live' ? status : null };
    }
    return out;
  }

  /** Fails closed: a corrupt state file is never reset, overwritten or bypassed by spawning. */
  private readState(): Map<string, LaunchResult> {
    if (!existsSync(this.opts.stateFile)) return new Map();
    const corrupt = () => new Error(`launch state file is corrupt: ${this.opts.stateFile}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.opts.stateFile, 'utf8'));
    } catch {
      throw corrupt();
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw corrupt();
    return new Map(Object.entries(parsed as Record<string, LaunchResult>));
  }

  private writeState(state: Map<string, LaunchResult>): void {
    mkdirSync(dirname(this.opts.stateFile), { recursive: true });
    const tmp = `${this.opts.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(state), null, 2));
    renameSync(tmp, this.opts.stateFile);
  }
}
