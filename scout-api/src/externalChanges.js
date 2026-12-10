// Applies the changes an external source asked for on its own tasks
// (queue intake.change_requests, filled by the separate intake-api service).
//
// Only four kinds exist and each touches a fixed list of fields. The assignee is
// never changed from outside, and the status only by "cancel", which moves the
// task to "Anulat" (finished work cannot be cancelled). "approve" marks the task
// (tag, comment) and the team acts on it in the application as usual.

import { upsertWithVersion } from "./db.js";
import { CANCELLED_TAG, APPROVED_TAG, CANCELLED_STATUS } from "./externalMirror.js";

const PRIORITIES = ["Low", "Normal", "High", "Urgent"];
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_ATTEMPTS = 20;
const CANCELLED_TITLE = "[ANULAT] ";
const MAX_TIMER_RUN_SECONDS = 28800; // same cap the application uses for an abandoned timer

function isCalendarDate(value) {
  const m = typeof value === "string" ? DATE.exec(value) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function clean(value, max) {
  return typeof value === "string" ? value.replace(CONTROL_EXCEPT_NEWLINE_TAB, "").trim().slice(0, max) : "";
}

let commentCounter = 0;
function commentId(now) {
  commentCounter = (commentCounter + 1) % 1296;
  return "ext" + now.getTime().toString(36) + commentCounter.toString(36);
}

// The team sees who wrote it in the text itself; `_text` keeps what was sent.
function withComment(task, source, body, now) {
  const label = source.display_name || source.source;
  const comment = { id: commentId(now), userId: "ext:" + source.source, text: "[" + label + "] " + body, _text: body, time: now.toISOString() };
  return (Array.isArray(task.comments) ? task.comments : []).concat([comment]);
}

function withTag(task, tag) {
  const tags = Array.isArray(task.tags) ? task.tags : [];
  return tags.includes(tag) ? tags : tags.concat([tag]);
}

// Pure: the timers list with this task's running timer stopped and its time
// added, or null when there is nothing to stop.
export function stopTimer(timers, taskId, now) {
  const timer = timers && typeof timers === "object" ? timers[taskId] : null;
  if (!timer || !timer.running) return null;
  const started = timer.startedAt ? new Date(timer.startedAt).getTime() : NaN;
  let elapsed = Number.isFinite(started) ? Math.floor((now.getTime() - started) / 1000) : 0;
  elapsed = Math.max(0, Math.min(MAX_TIMER_RUN_SECONDS, elapsed));
  return Object.assign({}, timers, { [taskId]: { running: false, total: (Number(timer.total) || 0) + elapsed, startedAt: null } });
}

function withStatusHistory(history, taskId, status, now) {
  const all = history && typeof history === "object" && !Array.isArray(history) ? history : {};
  const own = Array.isArray(all[taskId]) ? all[taskId] : [];
  return Object.assign({}, all, { [taskId]: own.concat([{ status, at: now.toISOString() }]) });
}

// Pure: returns { ok: true, task } with the changed copy (plus `movedTo` when the
// status changed), or { ok: false, reason }.
export function applyChange({ task, change, source, now }) {
  if (!task || typeof task !== "object" || task._deleted === true) return { ok: false, reason: "task_deleted" };
  const c = change && typeof change === "object" ? change : {};
  const next = Object.assign({}, task);
  let movedTo;

  if (c.kind === "update") {
    if (c.deadline === undefined && c.priority === undefined) return { ok: false, reason: "empty_update" };
    if (c.deadline !== undefined) {
      if (!isCalendarDate(c.deadline)) return { ok: false, reason: "invalid_deadline" };
      next.deadline = c.deadline;
    }
    if (c.priority !== undefined) {
      if (!PRIORITIES.includes(c.priority)) return { ok: false, reason: "invalid_priority" };
      next.priority = c.priority;
    }
  } else if (c.kind === "comment") {
    const body = clean(c.text, 2000);
    if (!body) return { ok: false, reason: "invalid_comment" };
    next.comments = withComment(task, source, body, now);
  } else if (c.kind === "cancel") {
    if (task.status === "Done") return { ok: false, reason: "task_done" };
    const reason = clean(c.reason, 500);
    const title = typeof task.title === "string" ? task.title : "";
    next.title = title.startsWith(CANCELLED_TITLE) ? title : CANCELLED_TITLE + title;
    next.tags = withTag(task, CANCELLED_TAG).filter((tag) => tag !== APPROVED_TAG);
    next.comments = withComment(task, source, "Task anulat de client." + (reason ? " Motiv: " + reason : ""), now);
    if (task.status !== CANCELLED_STATUS) {
      next.status = CANCELLED_STATUS;
      next.statusAt = now.toISOString();
      movedTo = CANCELLED_STATUS;
    }
  } else if (c.kind === "approve") {
    const tags = Array.isArray(task.tags) ? task.tags : [];
    if (task.status === CANCELLED_STATUS || tags.includes(CANCELLED_TAG)) return { ok: false, reason: "task_cancelled" };
    const note = clean(c.comment, 2000);
    next.tags = withTag(task, APPROVED_TAG);
    next.comments = withComment(task, source, "Livrare aprobata de client." + (note ? " " + note : ""), now);
  } else {
    return { ok: false, reason: "unknown_kind" };
  }

  next.updatedAt = now.toISOString();
  return movedTo ? { ok: true, task: next, movedTo } : { ok: true, task: next };
}

// Saves an edited copy of one shared list on top of the version just read and
// announces it, the way a save from the application does.
async function editBlob({ store, broadcast, id, by, change }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await store.getBlobRow(id);
    const data = change(row ? row.data : null);
    if (data == null) return;
    const version = await store.updateBlob({ id, data, expectedVersion: row ? row.version : 0, updatedBy: by });
    if (version != null) {
      broadcast({ type: "blob_change", id, data, version, by });
      return;
    }
  }
  throw new Error("version_conflict on " + id);
}

// What the application does itself when someone moves a task out of work:
// the task timer stops and the move is added to the status history.
async function afterStatusMove({ store, broadcast, taskId, status, by, now }) {
  await editBlob({ store, broadcast, id: "timers", by, change: (timers) => stopTimer(timers, taskId, now) });
  await editBlob({ store, broadcast, id: "statusHistory", by, change: (history) => withStatusHistory(history, taskId, status, now) });
}

export async function processPendingChanges({ store, broadcast, now = () => new Date(), log = console.error }) {
  const summary = { applied: 0, rejected: 0, failed: 0 };
  for (const request of await store.fetchPendingChanges(20)) {
    try {
      const rowId = "task_" + request.task_id;
      const row = await store.getTaskRow(rowId);
      if (!row) {
        await store.markChangeRejected(request.seq, "task_not_found");
        summary.rejected++;
        continue;
      }
      const at = now();
      const result = applyChange({ task: row.data, change: request.change, source: request, now: at });
      if (!result.ok) {
        await store.markChangeRejected(request.seq, result.reason);
        summary.rejected++;
        continue;
      }
      const by = "ext:" + request.source;
      // Written only on top of the version just read; if someone saved the task
      // in between, nothing is overwritten and the change waits for the next pass.
      const version = await store.updateTask({ rowId, data: result.task, expectedVersion: row.version, updatedBy: by });
      if (version == null) {
        summary.failed++;
        await store.recordChangeFailure(request.seq, "version_conflict");
        continue;
      }
      broadcast({ type: "task_change", rowId, id: request.task_id, data: result.task, version, by });
      await store.markChangeDone(request.seq);
      summary.applied++;
      if (result.movedTo) {
        // The task itself is saved; a failure here is logged and never repeats the change.
        try {
          await afterStatusMove({ store, broadcast, taskId: request.task_id, status: result.movedTo, by, now: at });
        } catch (err) {
          log("[external-changes] change " + request.seq + " applied, follow-up failed: " + String((err && err.message) || err).slice(0, 300));
        }
      }
    } catch (err) {
      summary.failed++;
      const message = String((err && err.message) || err).slice(0, 300);
      log("[external-changes] change " + request.seq + " failed: " + message);
      try {
        await store.recordChangeFailure(request.seq, message);
      } catch {}
    }
  }
  return summary;
}

export function createChangeStore(pool) {
  return {
    async fetchPendingChanges(limit) {
      const res = await pool.query(
        `SELECT c.seq, c.task_id, c.source, c.change, s.display_name
           FROM intake.change_requests c
           JOIN intake.sources s ON s.source = c.source
           JOIN intake.task_requests r ON r.task_id = c.task_id AND r.source = c.source
          WHERE c.status = 'pending'
          ORDER BY c.seq
          LIMIT $1`,
        [limit]
      );
      return res.rows;
    },
    async getTaskRow(rowId) {
      const res = await pool.query(`SELECT data, version FROM app_data WHERE id = $1`, [rowId]);
      return res.rows[0] || null;
    },
    updateTask({ rowId, data, expectedVersion, updatedBy }) {
      return upsertWithVersion({ id: rowId, data, expectedVersion, updatedBy });
    },
    async getBlobRow(id) {
      const res = await pool.query(`SELECT data, version FROM app_data WHERE id = $1`, [id]);
      return res.rows[0] || null;
    },
    updateBlob({ id, data, expectedVersion, updatedBy }) {
      return upsertWithVersion({ id, data, expectedVersion, updatedBy });
    },
    async markChangeDone(seq) {
      await pool.query(`UPDATE intake.change_requests SET status = 'done', processed_at = now(), error = NULL WHERE seq = $1`, [seq]);
    },
    async markChangeRejected(seq, reason) {
      await pool.query(`UPDATE intake.change_requests SET status = 'rejected', processed_at = now(), error = $2 WHERE seq = $1`, [seq, reason]);
    },
    async recordChangeFailure(seq, message) {
      await pool.query(
        `UPDATE intake.change_requests
            SET attempts = attempts + 1,
                error = $2,
                status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END
          WHERE seq = $1`,
        [seq, message, MAX_ATTEMPTS]
      );
    },
  };
}
