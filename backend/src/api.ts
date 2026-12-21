import express from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { db, INBOX_TOPIC_ID, NoteRow, TopicRow } from './db.js';
import { embed, reanalyzeText } from './clients.js';
import { nextActionStatus, sanitizeAction } from './actions.js';
import { cosine, processNote, processTextNote } from './pipeline.js';
import { deliverTask, queueTaskDelivery, taskDeliveryView } from './taskDelivery.js';
import { z } from 'zod';
import {
  RouterHttpError,
  addProject,
  launchAgent,
  listProjectCandidates,
  listProjects,
  routeTranscript,
  routerEnabled,
  listAgentStatuses,
  setProjectAliases,
} from './routerClient.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

export const app = express();

// Android's HttpURLConnection cannot send PATCH — accept POST + override header
app.use((req, _res, next) => {
  const override = req.header('x-http-method-override');
  if (override && req.method === 'POST') req.method = override.toUpperCase();
  next();
});
app.use(express.json());

const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** Shape a DB row into what the app's UI renders directly. */
function toApiNote(row: NoteRow, num: number): object {
  const d = new Date(row.created_at + 'Z');
  const topic = db.prepare(`SELECT name FROM topics WHERE id = ?`).get(row.topic_id) as { name: string };
  return {
    id: row.id,
    num: String(num).padStart(3, '0'),
    title: row.summary || 'Untitled recording',
    date: `${DAYS[d.getDay()]} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    // A typed note has no audio and no length.
    duration: row.audio_path
      ? `${String(Math.floor(row.duration_sec / 60)).padStart(2, '0')}:${String(row.duration_sec % 60).padStart(2, '0')}`
      : 'TXT',
    text: row.transcript,
    tags: JSON.parse(row.tags),
    topic: topic?.name ?? 'inbox',
    intent: row.intent,
    needsTopicReview: row.needs_topic_review === 1,
    createdAt: row.created_at,
    action: row.action ? JSON.parse(row.action) : null,
    actionStatus: row.action_status,
    actionRevision: row.action_revision,
    taskDelivery: taskDeliveryView(row.id, row.action_revision),
    agent: agentView(row),
  };
}

/** The agent started for the current action; a newer revision (edited transcript) hides an older launch. */
function agentView(row: NoteRow): { terminal: string; name: string; project: string } | null {
  if (!row.agent_launch) return null;
  try {
    const { terminal, name, project, revision } = JSON.parse(row.agent_launch);
    return revision === row.action_revision ? { terminal, name, project } : null;
  } catch {
    return null;
  }
}

function listNotes(rows: NoteRow[]): object[] {
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM notes`).get() as { c: number }).c;
  const rowids = db.prepare(`SELECT id, rowid FROM notes`).all() as { id: string; rowid: number }[];
  const numById = new Map(rowids.map((r) => [r.id, r.rowid]));
  return rows.map((r) => toApiNote(r, numById.get(r.id) ?? total));
}

app.get('/health', async (_req, res) => {
  try {
    const llm = await fetch(`${config.LLM_URL}/health`).then((r) => r.json()) as { status?: string };
    const whisperUp = await fetch(config.WHISPER_URL).then((r) => r.status > 0, () => false);
    const models = await fetch(`${config.LLM_URL}/v1/models`).then((r) => r.json()) as { data: { id: string }[] };
    res.json({
      status: llm.status === 'ok' && whisperUp ? 'ok' : 'degraded',
      model: models.data?.[0]?.id ?? 'unknown',
    });
  } catch (e) {
    res.status(503).json({ status: 'down', error: String(e) });
  }
});

app.post('/notes', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'missing file' });
    const durationSec = parseInt(req.body.duration_sec ?? '0', 10) || 0;
    const note = await processNote(req.file.buffer, durationSec, req.body.device_id ?? null);
    res.json(listNotes([note])[0]);
  } catch (e) {
    console.error('[POST /notes]', e);
    res.status(500).json({ error: String(e) });
  }
});

// strict: only the text; the router and the analysis see it exactly like a transcript.
const TextNoteBody = z.object({ text: z.string().trim().min(1).max(4000) }).strict();

app.post('/notes/text', async (req, res) => {
  const body = TextNoteBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'body must be { text: 1-4000 characters }' });
  try {
    res.json(listNotes([await processTextNote(body.data.text, null)])[0]);
  } catch (e) {
    console.error('[POST /notes/text]', e);
    res.status(500).json({ error: String(e) });
  }
});

app.get('/notes', async (req, res) => {
  try {
    const { topic, tag, q } = req.query as { topic?: string; tag?: string; q?: string };
    let sql = `SELECT n.* FROM notes n JOIN topics t ON t.id = n.topic_id WHERE 1=1`;
    const params: string[] = [];
    const pendingReminders = req.query.pending_reminders === '1';
    if (pendingReminders) {
      // Type/status in SQL; start compared in JS (ISO vs datetime() string-compare is wrong)
      sql += ` AND n.action_status = 'executed'
               AND json_extract(n.action, '$.type') = 'set_reminder'`;
    }
    if (topic) { sql += ` AND t.name = ? COLLATE NOCASE`; params.push(topic); }
    if (tag) {
      sql += ` AND EXISTS (SELECT 1 FROM json_each(n.tags) WHERE json_each.value = ? COLLATE NOCASE)`;
      params.push(tag);
    }
    let rows = db.prepare(sql + ` ORDER BY n.created_at DESC LIMIT 200`).all(...params) as NoteRow[];

    if (pendingReminders) {
      const now = Date.now();
      rows = rows.filter((r) => {
        if (!r.action) return false;
        try {
          const start = (JSON.parse(r.action) as { start?: string }).start;
          const ms = start ? Date.parse(start) : NaN;
          return !Number.isNaN(ms) && ms > now;
        } catch {
          return false;
        }
      });
    }

    if (q) {
      const [qEmbedding] = await embed([q]);
      rows = rows
        .map((r) => ({ r, score: cosine(qEmbedding, JSON.parse(r.embedding)) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 20)
        .map((x) => x.r);
    }
    res.json(listNotes(rows));
  } catch (e) {
    console.error('[GET /notes]', e);
    res.status(500).json({ error: String(e) });
  }
});

/** Finds a topic by name (case-insensitive) or creates it with its embedding. */
async function getOrCreateTopic(name: string): Promise<TopicRow> {
  const existing = db.prepare(`SELECT * FROM topics WHERE name = ? COLLATE NOCASE`).get(name) as
    | TopicRow | undefined;
  if (existing) return existing;
  const [embedding] = await embed([name]);
  const id = randomUUID();
  db.prepare(`INSERT INTO topics (id, name, embedding) VALUES (?, ?, ?)`)
    .run(id, name, JSON.stringify(embedding));
  return db.prepare(`SELECT * FROM topics WHERE id = ?`).get(id) as TopicRow;
}

app.patch('/notes/:id', async (req, res) => {
  try {
    const row = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(req.params.id) as NoteRow | undefined;
    if (!row) return res.status(404).json({ error: 'note not found' });

    const { summary, transcript, tags, topic } = req.body as {
      summary?: string; transcript?: string; tags?: string[]; topic?: string;
    };

    const newTranscript = typeof transcript === 'string' ? transcript.trim() : row.transcript;
    let newSummary = typeof summary === 'string' ? summary.trim() : row.summary;
    let newAction = row.action;
    let newActionStatus = row.action_status;
    let newActionRevision = row.action_revision;
    let newIntent = row.intent;
    let confirmTask = false;

    // Hand-edited transcript → regenerate summary AND action (spec: fresh confirmation)
    if (typeof summary !== 'string' && newTranscript !== row.transcript) {
      const re = await reanalyzeText(newTranscript);
      const reAction = (await routeTranscript(newTranscript)) ?? re.action;
      newSummary = re.summary;
      newAction = reAction ? JSON.stringify(reAction) : null;
      newActionStatus = nextActionStatus(reAction);
      newActionRevision += 1;
      newIntent = re.intent;
    }

    // Explicit status change from the app
    const { action_status } = req.body as { action_status?: string };
    if (action_status === 'executed' || action_status === 'dismissed') {
      if (!row.action) return res.status(400).json({ error: 'note has no action' });
      const currentType = sanitizeAction(JSON.parse(row.action))?.type;
      if (action_status === 'executed' && currentType !== 'create_task' && newTranscript !== row.transcript) {
        // Re-analysis may have replaced the action (e.g. with a launch); it needs a fresh confirmation.
        return res.status(409).json({ error: 'action changed; review it before confirming' });
      }
      if (action_status === 'executed' && currentType === 'launch_agent') {
        // An agent launch is only ever recorded by the launch route, after the router confirmed it.
        return res.status(400).json({ error: 'use POST /notes/:id/actions/launch to start an agent' });
      }
      if (action_status === 'executed' && currentType === 'create_task') {
        if (newTranscript !== row.transcript) {
          return res.status(409).json({ error: 'task action changed; review it before confirming' });
        }
        // Existing clients use this explicit status gesture as their action confirmation.
        // Tasks never become locally "executed" without a recorded bridge result.
        confirmTask = true;
      } else {
        newActionStatus = action_status;
      }
    }

    const newTags = Array.isArray(tags)
      ? JSON.stringify(tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))
      : row.tags;

    let topicId = row.topic_id;
    let needsReview = row.needs_topic_review;
    if (typeof topic === 'string' && topic.trim()) {
      topicId = (await getOrCreateTopic(topic.trim().toLowerCase())).id;
      needsReview = 0;
    }

    // Text changed → the semantic index must follow
    let embedding = row.embedding;
    if (newSummary !== row.summary || newTranscript !== row.transcript) {
      const [e] = await embed([`${newSummary}\n${newTranscript}`]);
      embedding = JSON.stringify(e);
    }

    db.prepare(
      `UPDATE notes SET summary = ?, transcript = ?, intent = ?, tags = ?, topic_id = ?,
                        needs_topic_review = ?, embedding = ?, action = ?, action_status = ?, action_revision = ?
       WHERE id = ?`
    ).run(newSummary, newTranscript, newIntent, newTags, topicId, needsReview, embedding, newAction, newActionStatus, newActionRevision, row.id);

    let updated = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(row.id) as NoteRow;
    if (confirmTask) {
      const queued = queueTaskDelivery(updated);
      if (queued.error) return res.status(409).json({ error: queued.error });
      await deliverTask(updated.id, updated.action_revision);
      updated = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(row.id) as NoteRow;
      const response = listNotes([updated])[0];
      const delivery = taskDeliveryView(updated.id, updated.action_revision);
      if (delivery?.state === 'created') return res.status(201).json(response);
      if (delivery?.state === 'failed') return res.status(502).json(response);
      return res.status(202).json(response);
    }
    res.json(listNotes([updated])[0]);
  } catch (e) {
    console.error('[PATCH /notes/:id]', e);
    res.status(500).json({ error: String(e) });
  }
});

/** Explicit user confirmation is the only path that can create a Hermes kanban task. */
app.post('/notes/:id/actions/confirm', async (req, res) => {
  try {
    const row = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(req.params.id) as NoteRow | undefined;
    if (!row) return res.status(404).json({ error: 'note not found' });
    const requestedRevision = req.body?.action_revision;
    if (requestedRevision !== undefined && requestedRevision !== row.action_revision) {
      return res.status(409).json({ error: 'action has changed; review the current proposal before confirming' });
    }
    const action = row.action ? sanitizeAction(JSON.parse(row.action)) : null;
    if (action?.type !== 'create_task') {
      return res.status(400).json({ error: 'note has no proposed task action' });
    }

    const queued = queueTaskDelivery(row);
    if (queued.error) return res.status(409).json({ error: queued.error });
    const delivery = await deliverTask(row.id, row.action_revision);
    const updated = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(row.id) as NoteRow;
    const response = listNotes([updated])[0];
    if (delivery?.state === 'created') return res.status(201).json(response);
    if (delivery?.state === 'failed') return res.status(502).json(response);
    return res.status(202).json(response);
  } catch (e) {
    console.error('[POST /notes/:id/actions/confirm]', e);
    res.status(500).json({ error: 'task confirmation failed' });
  }
});

/** Explicit user confirmation is the only path that can start an agent. */
app.post('/notes/:id/actions/launch', async (req, res) => {
  try {
    const row = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(req.params.id) as NoteRow | undefined;
    if (!row) return res.status(404).json({ error: 'note not found' });
    const requestedRevision = req.body?.action_revision;
    if (requestedRevision !== undefined && requestedRevision !== row.action_revision) {
      return res.status(409).json({ error: 'action has changed; review the current proposal before launching' });
    }
    const action = row.action ? sanitizeAction(JSON.parse(row.action)) : null;
    if (action?.type !== 'launch_agent') {
      return res.status(400).json({ error: 'note has no proposed agent launch' });
    }
    if (row.action_status !== 'proposed') {
      return res.status(409).json({ error: `agent launch is already ${row.action_status}` });
    }
    if (!routerEnabled()) return res.status(503).json({ error: 'agent router is not configured' });

    let agent;
    try {
      // Concurrent requests for the same note share one key: agent-router dedupes by key, so the agent starts once.
      agent = await launchAgent(action.project, action.task, `voxnotes:${row.id}:${row.action_revision}`);
    } catch (e) {
      console.error('[POST /notes/:id/actions/launch] launch failed:', e);
      return res.status(502).json({ error: 'agent launch failed', detail: e instanceof Error ? e.message : String(e) });
    }

    // Recorded even if the note changed meanwhile (the agent is running either way); agentView only shows it
    // for the matching revision. Never let an older launch overwrite a newer one.
    db.prepare(
      `UPDATE notes SET agent_launch = ?
       WHERE id = ? AND (agent_launch IS NULL OR json_extract(agent_launch, '$.revision') <= ?)`
    ).run(JSON.stringify({ ...agent, revision: row.action_revision }), row.id, row.action_revision);
    const result = db.prepare(`UPDATE notes SET action_status = 'executed' WHERE id = ? AND action_revision = ?`)
      .run(row.id, row.action_revision);
    if (result.changes === 0) {
      console.error(`[POST /notes/:id/actions/launch] agent ${agent.name} started for note ${row.id} revision ${row.action_revision}, but the note changed meanwhile`);
      return res.status(409).json({ error: 'note changed while the agent was starting; the agent is running', agent });
    }
    const updated = db.prepare(`SELECT * FROM notes WHERE id = ?`).get(row.id) as NoteRow;
    res.status(201).json({ ...listNotes([updated])[0], agent });
  } catch (e) {
    console.error('[POST /notes/:id/actions/launch]', e);
    res.status(500).json({ error: 'agent launch failed' });
  }
});

// ─── Project aliases (agent-router registry) ───
// The registry file lives on the host and only the router writes it; this API only relays.
// Router 400/404/409 keep their status and message; anything else from the router is a 502.

function routerFailure(res: express.Response, where: string, e: unknown) {
  if (e instanceof RouterHttpError) {
    if ([400, 404, 409].includes(e.status)) return res.status(e.status).json({ error: e.routerError });
    console.error(`[${where}] router error:`, e);
    return res.status(502).json({ error: `agent router error: ${e.routerError}` });
  }
  console.error(`[${where}] router unreachable:`, e);
  return res.status(502).json({ error: 'agent router unreachable' });
}

const ProjectIdParam = z.string().regex(/^[a-z0-9-]{1,32}$/);
const AliasesPatch = z.object({ aliases: z.array(z.string()) }).strict();
const NewProject = z.object({ cwd: z.string(), name: z.string() }).strict();

app.get('/projects/candidates', async (_req, res) => {
  if (!routerEnabled()) return res.status(503).json({ error: 'agent router is not configured' });
  try {
    res.json(await listProjectCandidates());
  } catch (e) {
    routerFailure(res, 'GET /projects/candidates', e);
  }
});

// The folder is only a choice among the router's candidates: the router rejects anything else.
app.post('/projects', async (req, res) => {
  const body = NewProject.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'body must be { cwd: string, name: string }' });
  if (!routerEnabled()) return res.status(503).json({ error: 'agent router is not configured' });
  try {
    res.status(201).json(await addProject(body.data.cwd, body.data.name));
  } catch (e) {
    routerFailure(res, 'POST /projects', e);
  }
});

app.get('/agents/status', async (_req, res) => {
  if (!routerEnabled()) return res.status(503).json({ error: 'agent router is not configured' });
  try {
    res.json({ agents: await listAgentStatuses() });
  } catch (e) {
    routerFailure(res, 'GET /agents/status', e);
  }
});

app.get('/projects', async (_req, res) => {
  if (!routerEnabled()) return res.status(503).json({ error: 'agent router is not configured' });
  try {
    res.json(await listProjects());
  } catch (e) {
    routerFailure(res, 'GET /projects', e);
  }
});

app.patch('/projects/:id', async (req, res) => {
  const id = ProjectIdParam.safeParse(req.params.id);
  const body = AliasesPatch.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: 'body must be { aliases: string[] }' });
  if (!routerEnabled()) return res.status(503).json({ error: 'agent router is not configured' });
  try {
    res.json(await setProjectAliases(id.data, body.data.aliases));
  } catch (e) {
    routerFailure(res, 'PATCH /projects/:id', e);
  }
});

app.delete('/notes/:id', (req, res) => {
  const row = db.prepare(`SELECT audio_path FROM notes WHERE id = ?`).get(req.params.id) as
    | { audio_path: string | null } | undefined;
  if (!row) return res.status(404).json({ error: 'note not found' });

  db.prepare(`DELETE FROM notes WHERE id = ?`).run(req.params.id);
  if (row.audio_path) {
    const path = join(config.DATA_DIR, row.audio_path);
    if (existsSync(path)) unlinkSync(path);
  }
  res.json({ deleted: req.params.id });
});

app.get('/tags', (_req, res) => {
  const rows = db.prepare(
    `SELECT json_each.value AS tag, COUNT(*) AS count
     FROM notes, json_each(notes.tags)
     GROUP BY json_each.value COLLATE NOCASE
     ORDER BY count DESC, tag`
  ).all();
  res.json(rows);
});

app.get('/topics', (_req, res) => {
  const rows = db.prepare(
    `SELECT t.id, t.name, COUNT(n.id) AS count
     FROM topics t LEFT JOIN notes n ON n.topic_id = t.id
     GROUP BY t.id ORDER BY count DESC`
  ).all();
  res.json(rows);
});

app.get('/notes/:id/audio', (req, res) => {
  const row = db.prepare(`SELECT audio_path FROM notes WHERE id = ?`).get(req.params.id) as
    | { audio_path: string | null } | undefined;
  if (!row?.audio_path) return res.status(404).json({ error: 'not found' });
  res.sendFile(join(process.cwd(), config.DATA_DIR, row.audio_path));
});
