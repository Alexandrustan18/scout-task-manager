// What an external source may read about its own tasks.
//
// The intake-api service cannot read app_data. Instead, every time a task that
// came from an external source changes, a copy of a fixed list of its fields is
// written to intake.task_state, and a status change or a ticked point is recorded
// in intake.task_events (work times, webhook). Nothing that is not listed in
// buildTaskState ever leaves the application.

const TASK_ID = /^ext[0-9a-f]{20}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
import { readSubtask } from "./externalSubtasks.js";

const MAX_COMMENTS = 200;
const MAX_SUBTASKS = 200;
export const CANCELLED_TAG = "anulat-client";
export const APPROVED_TAG = "aprobat-client";
// The status of a task that will not be worked on any more (cancelled by the
// client through the API, or moved there by the team).
export const CANCELLED_STATUS = "Anulat";

function text(value, max = 500) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function isHttpUrl(value) {
  if (typeof value !== "string" || value.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !!url.hostname;
  } catch {
    return false;
  }
}

// record: { task_id, source, external_id, display_name, expose_comments }
// previous: the state saved last time, or null
export function buildTaskState({ task, record, teamNames, previous, now }) {
  const nowIso = now.toISOString();
  const status = text(task.status, 40);
  const prev = previous || {};
  const tags = Array.isArray(task.tags) ? task.tags : [];

  let pickedUpAt = prev.picked_up_at || null;
  if (!pickedUpAt && status && status !== "To Do" && status !== CANCELLED_STATUS) pickedUpAt = nowIso;
  let finishedAt = null;
  if (status === "Done") finishedAt = prev.status === "Done" && prev.finished_at ? prev.finished_at : nowIso;

  const comments = [];
  for (const c of Array.isArray(task.comments) ? task.comments.slice(-MAX_COMMENTS) : []) {
    if (!c || typeof c !== "object") continue;
    const own = typeof c.userId === "string" && c.userId === "ext:" + record.source;
    if (!own && !record.expose_comments) continue;
    comments.push({
      author: own ? text(record.display_name || record.source, 80) : text(teamNames[c.userId], 80) || "Echipa",
      text: text(own && typeof c._text === "string" ? c._text : c.text, 5000),
      at: text(c.time, 40) || null,
    });
  }

  // The points of the task, in the order the team sees them.
  const subtasks = [];
  for (const s of Array.isArray(task.subtasks) ? task.subtasks.slice(0, MAX_SUBTASKS) : []) {
    const point = readSubtask(s);
    if (point) subtasks.push(point);
  }

  // What the team delivered: the links on the task that the client did not send
  // itself. A task made before the client's links were remembered on it falls
  // back to the links of its first request.
  const links = (Array.isArray(task.links) ? task.links : []).filter(isHttpUrl).slice(0, 50);
  const own = task._external && Array.isArray(task._external.links) ? task._external.links
    : Array.isArray(record.sent_links) ? record.sent_links : [];

  return {
    id: record.task_id,
    external_id: record.external_id || null,
    title: text(task.title, 400),
    status,
    assignee: text(teamNames[task.assignee], 80),
    deadline: typeof task.deadline === "string" && DATE.test(task.deadline) ? task.deadline : null,
    priority: text(task.priority, 20),
    shop: text(task.shop, 100),
    task_type: text(task.taskType, 100),
    links,
    comments,
    subtasks,
    delivered_links: links.filter((link) => !own.includes(link)),
    cancelled: tags.includes(CANCELLED_TAG) || status === CANCELLED_STATUS,
    approved: tags.includes(APPROVED_TAG),
    deleted: task._deleted === true,
    created_at: text(task.createdAt, 40) || null,
    updated_at: text(task.updatedAt, 40) || null,
    picked_up_at: pickedUpAt,
    finished_at: finishedAt,
  };
}

// Copies one task. Returns "saved", "stale" (this version or a newer one was
// already copied) or "not_external".
export async function mirrorTask(store, { taskId, data, version, now }) {
  if (!TASK_ID.test(String(taskId || "")) || !data || typeof data !== "object") return "not_external";
  const record = await store.getRecord(taskId);
  if (!record) return "not_external";
  const previous = record.previous || null;
  if (previous && Number(previous.row_version) >= Number(version)) return "stale";

  const prevState = previous ? previous.state : null;
  const state = buildTaskState({ task: data, record, teamNames: await store.teamNames(), previous: prevState, now });
  const changed = prevState && prevState.status !== state.status;
  // A point ticked or unticked since the last copy. Points that are new, or
  // gone, are the client's own edit of the list and say nothing about work done.
  const subtaskEvents = [];
  if (record.subtask_events && prevState && Array.isArray(prevState.subtasks)) {
    const before = new Map(prevState.subtasks.filter((s) => s && s.id).map((s) => [s.id, !!s.done]));
    for (const point of state.subtasks) {
      if (point.id && before.has(point.id) && before.get(point.id) !== point.done) {
        subtaskEvents.push({ status: state.status, at: now.toISOString(), subtask: point });
      }
    }
  }
  await store.saveState({
    taskId,
    source: record.source,
    externalId: record.external_id || null,
    state,
    rowVersion: Number(version),
    event: changed ? { from: prevState.status || "", to: state.status, at: now.toISOString() } : null,
    subtaskEvents,
  });
  return "saved";
}

// notify() is called with every event the API announces. It never throws and
// never delays the caller; copies run one after another so they stay in order.
export function createMirror({ store, log = console.error, now = () => new Date() }) {
  let chain = Promise.resolve();
  const run = (job) => {
    chain = chain.then(job).catch((err) => log("[external-mirror] " + String((err && err.message) || err)));
    return chain;
  };
  return {
    notify(payload) {
      if (!payload || payload.type !== "task_change" || !TASK_ID.test(String(payload.id || ""))) return;
      run(() => mirrorTask(store, { taskId: payload.id, data: payload.data, version: payload.version, now: now() }));
    },
    // Catches up on anything notify() did not see (a restart, a failed copy).
    reconcile() {
      return run(async () => {
        for (const row of await store.listOutdated(200)) {
          await mirrorTask(store, { taskId: row.task_id, data: row.data, version: row.version, now: now() });
        }
      });
    },
    idle() {
      return chain;
    },
  };
}

export function createMirrorStore(pool) {
  return {
    async getRecord(taskId) {
      const res = await pool.query(
        `SELECT r.task_id, r.source, r.client_ref AS external_id, s.display_name, s.expose_comments, s.subtask_events,
                CASE WHEN jsonb_typeof(r.payload->'links') = 'array' THEN r.payload->'links' ELSE '[]'::jsonb END AS sent_links,
                st.row_version, st.state
           FROM intake.task_requests r
           JOIN intake.sources s ON s.source = r.source
           LEFT JOIN intake.task_state st ON st.task_id = r.task_id
          WHERE r.task_id = $1`,
        [taskId]
      );
      const row = res.rows[0];
      if (!row) return null;
      const { row_version, state, ...record } = row;
      return Object.assign(record, { previous: state ? { row_version, state } : null });
    },
    async teamNames() {
      const res = await pool.query(
        `SELECT coalesce(jsonb_object_agg(e.key, e.value->>'name'), '{}'::jsonb) AS names
           FROM app_data a, jsonb_each(a.data) e
          WHERE a.id = 'team' AND jsonb_typeof(e.value) = 'object'`
      );
      return (res.rows[0] && res.rows[0].names) || {};
    },
    async saveState({ taskId, source, externalId, state, rowVersion, event, subtaskEvents = [] }) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO intake.task_state (task_id, source, external_id, status, state, row_version, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, clock_timestamp())
           ON CONFLICT (task_id) DO UPDATE
             SET status = excluded.status, state = excluded.state, row_version = excluded.row_version,
                 external_id = excluded.external_id, updated_at = excluded.updated_at
           WHERE intake.task_state.row_version < excluded.row_version`,
          [taskId, source, externalId, state.status, JSON.stringify(state), rowVersion]
        );
        if (event) {
          await client.query(
            `INSERT INTO intake.task_events (task_id, source, from_status, to_status, at) VALUES ($1, $2, $3, $4, $5)`,
            [taskId, source, event.from, event.to, event.at]
          );
        }
        for (const e of subtaskEvents) {
          await client.query(
            `INSERT INTO intake.task_events (task_id, source, kind, from_status, to_status, at, detail)
             VALUES ($1, $2, 'subtask', '', $3, $4, $5::jsonb)`,
            [taskId, source, e.status, e.at, JSON.stringify({ subtask: e.subtask })]
          );
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async listOutdated(limit) {
      const res = await pool.query(
        `SELECT r.task_id, a.data, a.version
           FROM intake.task_requests r
           JOIN app_data a ON a.id = 'task_' || r.task_id
           LEFT JOIN intake.task_state st ON st.task_id = r.task_id
          WHERE r.status = 'done' AND (st.task_id IS NULL OR st.row_version < a.version)
          ORDER BY r.seq
          LIMIT $1`,
        [limit]
      );
      return res.rows;
    },
  };
}
