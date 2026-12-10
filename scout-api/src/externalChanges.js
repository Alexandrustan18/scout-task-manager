// Applies the changes an external source asked for on its own tasks
// (queue intake.change_requests, filled by the separate intake-api service).
//
// Only four kinds exist and each touches a fixed list of fields. Status and
// assignee are never changed from outside: "cancel" and "approve" mark the task
// (tag, comment) and the team acts on it in the application as usual.

import { upsertWithVersion } from "./db.js";
import { CANCELLED_TAG, APPROVED_TAG } from "./externalMirror.js";

const PRIORITIES = ["Low", "Normal", "High", "Urgent"];
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const MAX_ATTEMPTS = 20;
const CANCELLED_TITLE = "[ANULAT] ";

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

// Pure: returns { ok: true, task } with the changed copy, or { ok: false, reason }.
export function applyChange({ task, change, source, now }) {
  if (!task || typeof task !== "object" || task._deleted === true) return { ok: false, reason: "task_deleted" };
  const c = change && typeof change === "object" ? change : {};
  const next = Object.assign({}, task);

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
    const reason = clean(c.reason, 500);
    const title = typeof task.title === "string" ? task.title : "";
    next.title = title.startsWith(CANCELLED_TITLE) ? title : CANCELLED_TITLE + title;
    next.tags = withTag(task, CANCELLED_TAG);
    next.comments = withComment(task, source, "Task anulat de client." + (reason ? " Motiv: " + reason : ""), now);
  } else if (c.kind === "approve") {
    const note = clean(c.comment, 2000);
    next.tags = withTag(task, APPROVED_TAG);
    next.comments = withComment(task, source, "Livrare aprobata de client." + (note ? " " + note : ""), now);
  } else {
    return { ok: false, reason: "unknown_kind" };
  }

  next.updatedAt = now.toISOString();
  return { ok: true, task: next };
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
      const result = applyChange({ task: row.data, change: request.change, source: request, now: now() });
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
