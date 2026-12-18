// Brings the copies in intake.task_state up to the current list of fields.
//
// A copy is rewritten only when its task changes, so after a field is added to
// what a source reads, the copies made earlier do not have it. This fills in
// just the missing fields, built by the same code that makes a fresh copy, and
// leaves everything a copy already holds (status, work times) as it was. The
// copy's own time is not touched, so nothing shows up as changed to the source.
//
// Run once after an update that adds fields:  node src/externalRefresh.js

import { pathToFileURL } from "node:url";
import { buildTaskState } from "./externalMirror.js";

// Pure: `state` plus the fields of `fresh` it does not have, or null when it has them all.
export function withMissingFields(state, fresh) {
  const out = Object.assign({}, state);
  let added = false;
  for (const key of Object.keys(fresh)) {
    if (key in out) continue;
    out[key] = fresh[key];
    added = true;
  }
  return added ? out : null;
}

export async function refreshCopies({ store, now = () => new Date() }) {
  const summary = { checked: 0, updated: 0, current: 0, skipped: 0 };
  const teamNames = await store.teamNames();
  for (const row of await store.listCopies()) {
    summary.checked++;
    const { state, data, row_version: rowVersion, ...record } = row;
    // A copy whose task is gone still reads the same fields as every other one.
    const task = data && typeof data === "object" ? data : { links: state.links };
    const fresh = buildTaskState({ task, record, teamNames, previous: state, now: now() });
    const next = withMissingFields(state, fresh);
    if (next === null) {
      summary.current++;
      continue;
    }
    if (await store.saveCopy(row.task_id, next, rowVersion)) summary.updated++;
    else summary.skipped++;
  }
  return summary;
}

export function createRefreshStore(pool) {
  return {
    // Only copies that are up to date with their task; one that is behind is
    // rewritten whole by the mirror itself.
    async listCopies() {
      const res = await pool.query(
        `SELECT st.task_id, st.source, st.external_id, st.state, st.row_version, a.data,
                s.display_name, s.expose_comments,
                CASE WHEN jsonb_typeof(r.payload->'links') = 'array' THEN r.payload->'links' ELSE '[]'::jsonb END AS sent_links
           FROM intake.task_state st
           JOIN intake.sources s ON s.source = st.source
           LEFT JOIN intake.task_requests r ON r.task_id = st.task_id
           LEFT JOIN app_data a ON a.id = 'task_' || st.task_id
          WHERE a.id IS NULL OR a.version = st.row_version
          ORDER BY st.task_id`
      );
      return res.rows;
    },
    async teamNames() {
      const res = await pool.query(
        `SELECT coalesce(jsonb_object_agg(e.key, e.value->>'name'), '{}'::jsonb) AS names
           FROM app_data a, jsonb_each(a.data) e
          WHERE a.id = 'team' AND jsonb_typeof(e.value) = 'object'`
      );
      return (res.rows[0] && res.rows[0].names) || {};
    },
    // False when the mirror rewrote the copy in the meantime.
    async saveCopy(taskId, state, rowVersion) {
      const res = await pool.query(
        `UPDATE intake.task_state SET state = $2::jsonb WHERE task_id = $1 AND row_version = $3`,
        [taskId, JSON.stringify(state), rowVersion]
      );
      return res.rowCount === 1;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pool } = await import("./db.js");
  try {
    const summary = await refreshCopies({ store: createRefreshStore(pool) });
    console.log("[external-refresh] " + JSON.stringify(summary));
  } finally {
    await pool.end();
  }
}
