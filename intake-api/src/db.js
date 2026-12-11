import pg from "pg";

// The only database statements this service ever runs. Its login role can do
// nothing else: no table access, just EXECUTE on these functions, and each of
// them works only on the tasks of the source whose key is presented.
const SQL = {
  submit: "select intake.submit_task($1, $2::jsonb, $3, $4) as outcome",
  submitBatch: "select intake.submit_tasks($1, $2::jsonb, $3) as outcome",
  getTask: "select intake.get_task($1, $2) as outcome",
  listTasks: "select intake.list_tasks($1, $2, $3::timestamptz, $4, $5) as outcome",
  listOptions: "select intake.list_options($1) as outcome",
  submitChange: "select intake.submit_change($1, $2, $3::jsonb, $4) as outcome",
  changeOutcome: "select intake.change_outcome($1, $2) as outcome",
};

export function createDb({ connectionString }) {
  const pool = new pg.Pool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    query_timeout: 6_000,
  });
  pool.on("error", (err) => {
    console.error(JSON.stringify({ t: new Date().toISOString(), event: "db_pool_error", code: String((err && err.code) || "error") }));
  });
  const run = async (name, params) => (await pool.query(SQL[name], params)).rows[0].outcome;
  return {
    // externalId is the caller's own reference; a resend with it returns the first task.
    submit: ({ keySha256, payload, externalId, remoteIp }) =>
      run("submit", [keySha256, JSON.stringify(payload), externalId || null, remoteIp]),
    // All-or-nothing: the function queues every new task of the batch or none.
    submitBatch: ({ keySha256, payloads, remoteIp }) =>
      run("submitBatch", [keySha256, JSON.stringify(payloads), remoteIp]),
    getTask: ({ keySha256, ref }) => run("getTask", [keySha256, ref]),
    listTasks: ({ keySha256, status, updatedSince, cursor, limit }) =>
      run("listTasks", [keySha256, status, updatedSince, cursor, limit]),
    listOptions: ({ keySha256 }) => run("listOptions", [keySha256]),
    submitChange: ({ keySha256, ref, change, remoteIp }) =>
      run("submitChange", [keySha256, ref, JSON.stringify(change), remoteIp]),
    // What happened to a change this key queued: pending, done, rejected (with the reason) or failed.
    changeOutcome: ({ keySha256, changeId }) => run("changeOutcome", [keySha256, changeId]),
    close() {
      return pool.end();
    },
  };
}
