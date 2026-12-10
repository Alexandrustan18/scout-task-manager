import pg from "pg";

// The only database statement this service ever runs. Its login role can do
// nothing else: no table access, just EXECUTE on this one function.
const SUBMIT_SQL = "select intake.submit_task($1, $2::jsonb, $3, $4) as outcome";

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
  return {
    async submit({ keySha256, payload, remoteIp }) {
      // Third argument is the function's optional caller reference; the API does not offer it.
      const res = await pool.query(SUBMIT_SQL, [keySha256, JSON.stringify(payload), null, remoteIp]);
      return res.rows[0].outcome;
    },
    close() {
      return pool.end();
    },
  };
}
