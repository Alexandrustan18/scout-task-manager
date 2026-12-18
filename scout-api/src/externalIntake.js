// Turns requests left by the separate intake-api service (schema `intake`) into
// ordinary tasks. The intake service cannot touch app_data; this is the only
// place where an external request becomes a task, so every value is checked
// again here and the task is assembled from a fixed list of fields. Who gets the
// task, its title prefix and its tag come from intake.sources, never from the caller.

import { upsertWithVersion } from "./db.js";
import { createMirror, createMirrorStore } from "./externalMirror.js";
import { processPendingChanges, createChangeStore } from "./externalChanges.js";
import { deliverPendingEvents, createWebhookStore } from "./externalWebhook.js";
import { buildSubtasks } from "./externalSubtasks.js";

const PRIORITIES = ["Low", "Normal", "High", "Urgent"];
const TASK_ID = /^ext[0-9a-f]{20}$/;
const ANY_CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 5000;
const MAX_LINKS = 10;
const MAX_LINK_LENGTH = 2000;
const MAX_ATTEMPTS = 5;
const MAX_OPTION = 100;
const REF = /^[A-Za-z0-9._:-]{1,64}$/;

// A shop or task type: the database already checked it against the source's own list.
function option(value) {
  return typeof value === "string" && value.length <= MAX_OPTION && !ANY_CONTROL.test(value) ? value.trim() : "";
}

function isHttpUrl(value) {
  if (typeof value !== "string" || value.length > MAX_LINK_LENGTH) return false;
  if (WHITESPACE_OR_CONTROL.test(value)) return false;
  if (!/^https?:\/\//i.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (url.protocol === "http:" || url.protocol === "https:") && !!url.hostname && !url.username && !url.password;
}

function isCalendarDate(value) {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

// The team works on Romanian time; "today" for a task without a deadline is their today.
function todayInRomania(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function buildExternalTask({ request, now }) {
  const p = request.payload;
  if (!TASK_ID.test(String(request.task_id || ""))) return { ok: false, reason: "invalid_task_id" };
  if (p === null || typeof p !== "object" || Array.isArray(p)) return { ok: false, reason: "invalid_payload" };

  const title = typeof p.title === "string" ? p.title.trim() : "";
  if (title.length < 1 || title.length > MAX_TITLE || ANY_CONTROL.test(title)) return { ok: false, reason: "invalid_title" };

  let description = "";
  if (p.description !== undefined && p.description !== null) {
    if (typeof p.description !== "string" || p.description.length > MAX_DESCRIPTION) return { ok: false, reason: "invalid_description" };
    description = p.description.replace(CONTROL_EXCEPT_NEWLINE_TAB, "");
  }

  const links = Array.isArray(p.links) ? p.links.filter(isHttpUrl).slice(0, MAX_LINKS) : [];
  const subtasks = p.subtasks === undefined || p.subtasks === null ? [] : buildSubtasks(p.subtasks, [], now);
  if (subtasks === null) return { ok: false, reason: "invalid_subtasks" };
  const nowIso = now.toISOString();
  const source = String(request.source);
  // The caller's own reference (for example W-2580), shown to the team in the title.
  const ref = typeof request.client_ref === "string" && REF.test(request.client_ref) ? request.client_ref : null;

  return {
    ok: true,
    task: {
      id: request.task_id,
      title: String(request.title_prefix || "") + (ref ? "[" + ref + "] " : "") + title,
      description,
      assignee: request.assignee,
      status: "To Do",
      priority: PRIORITIES.includes(p.priority) ? p.priority : "Normal",
      platform: "",
      taskType: option(p.task_type),
      department: "",
      shop: option(p.shop),
      product: "",
      productName: "",
      deadline: isCalendarDate(p.deadline) ? p.deadline : todayInRomania(now),
      links,
      subtasks,
      comments: [],
      dependsOn: [],
      campaignItems: [],
      assignees: [],
      tags: request.tag ? [String(request.tag)] : [],
      _pipelineNext: "",
      // "ext:" keeps an external source from ever matching a real username.
      createdBy: "ext:" + source,
      createdAt: nowIso,
      updatedAt: nowIso,
      // `links` are the ones the client sent itself; what the team adds later is the delivery.
      _external: ref ? { source, ref, links } : { source, links },
    },
  };
}

export async function processPendingRequests({ store, broadcast, now = () => new Date(), log = console.error }) {
  const summary = { created: 0, rejected: 0, failed: 0 };
  const pending = await store.fetchPending(20);
  for (const request of pending) {
    try {
      if (!(await store.teamHasUser(request.assignee))) {
        await store.markRejected(request.seq, "assignee_not_found");
        summary.rejected++;
        continue;
      }
      const built = buildExternalTask({ request, now: now() });
      if (!built.ok) {
        await store.markRejected(request.seq, built.reason);
        summary.rejected++;
        continue;
      }
      const task = built.task;
      const rowId = "task_" + task.id;
      const by = "ext:" + request.source;
      // expectedVersion 0 = insert only; an existing row is left untouched.
      const version = await store.insertTask({ rowId, data: task, updatedBy: by });
      if (version != null) {
        broadcast({ type: "task_change", rowId, id: task.id, data: task, version, by });
        summary.created++;
      }
      await store.markDone(request.seq);
    } catch (err) {
      summary.failed++;
      const message = String((err && err.message) || err).slice(0, 300);
      log("[external-intake] request " + request.seq + " failed: " + message);
      try {
        await store.recordFailure(request.seq, message);
      } catch {}
    }
  }
  return summary;
}

// Runs `run` on demand, never two at once, and keeps a repeating error from
// flooding the log (for example when the intake schema is not installed yet).
export function createTicker({ run, log = console.error, now = Date.now }) {
  let active = null;
  let lastErrorText = null;
  let lastErrorAt = 0;
  return {
    tick() {
      if (active) return active;
      active = (async () => {
        try {
          await run();
        } catch (err) {
          const text = String((err && err.message) || err);
          if (text !== lastErrorText || now() - lastErrorAt >= 60_000) {
            lastErrorText = text;
            lastErrorAt = now();
            log("[external-intake] " + text);
          }
        } finally {
          active = null;
        }
      })();
      return active;
    },
  };
}

export function createPgStore(pool) {
  return {
    async fetchPending(limit) {
      const res = await pool.query(
        `SELECT r.seq, r.task_id, r.source, r.client_ref, r.payload, s.assignee, s.title_prefix, s.tag
           FROM intake.task_requests r
           JOIN intake.sources s ON s.source = r.source
          WHERE r.status = 'pending'
          ORDER BY r.seq
          LIMIT $1`,
        [limit]
      );
      return res.rows;
    },
    async teamHasUser(username) {
      const res = await pool.query(`SELECT jsonb_exists(data, $1) AS ok FROM app_data WHERE id = 'team'`, [username]);
      return !!(res.rows[0] && res.rows[0].ok);
    },
    insertTask({ rowId, data, updatedBy }) {
      return upsertWithVersion({ id: rowId, data, expectedVersion: 0, updatedBy });
    },
    async markDone(seq) {
      await pool.query(`UPDATE intake.task_requests SET status = 'done', processed_at = now(), error = NULL WHERE seq = $1`, [seq]);
    },
    async markRejected(seq, reason) {
      await pool.query(`UPDATE intake.task_requests SET status = 'rejected', processed_at = now(), error = $2 WHERE seq = $1`, [seq, reason]);
    },
    async recordFailure(seq, message) {
      await pool.query(
        `UPDATE intake.task_requests
            SET attempts = attempts + 1,
                error = $2,
                status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END
          WHERE seq = $1`,
        [seq, message, MAX_ATTEMPTS]
      );
    },
  };
}

// One loop for everything external: new tasks, changes asked by a source, and
// webhook calls. Returns `announce`, which the API must use instead of
// `broadcast` so that every task change is also copied for the external reader.
export function startExternalIntake({ pool, broadcast, intervalMs = 3000, reconcileEveryMs = 5 * 60_000 }) {
  const mirror = createMirror({ store: createMirrorStore(pool) });
  const announce = (payload) => {
    broadcast(payload);
    mirror.notify(payload);
  };
  const store = createPgStore(pool);
  const changeStore = createChangeStore(pool);
  const webhookStore = createWebhookStore(pool);
  const ticker = createTicker({
    run: async () => {
      await processPendingRequests({ store, broadcast: announce });
      await processPendingChanges({ store: changeStore, broadcast: announce });
      await mirror.idle();
      await deliverPendingEvents({ store: webhookStore });
    },
  });
  const timer = setInterval(() => { ticker.tick(); }, intervalMs);
  timer.unref();
  mirror.reconcile();
  const reconcileTimer = setInterval(() => { mirror.reconcile(); }, reconcileEveryMs);
  reconcileTimer.unref();
  return { announce, stop: () => { clearInterval(timer); clearInterval(reconcileTimer); } };
}
