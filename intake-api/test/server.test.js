import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createApp } from "../src/server.js";

const KEY = "hat_" + "a1B2".repeat(10);
const KEY_SHA = createHash("sha256").update(KEY).digest("hex");
const PATH = "/external/v1/tasks";

// Starts the real HTTP server on a free port with an injected `submit`
// (the only thing replaced is the database call).
async function start(t, { submit, submitBatch, config } = {}) {
  const calls = [];
  const batchCalls = [];
  const logs = [];
  const app = createApp({
    submit: async (args) => {
      calls.push(args);
      return submit ? submit(args) : { result: "accepted", task_id: "ext0123456789abcdef0123", source: "arona" };
    },
    submitBatch: async (args) => {
      batchCalls.push(args);
      return submitBatch ? submitBatch(args) : { result: "accepted", task_ids: args.payloads.map((_, i) => "ext" + i), source: "arona" };
    },
    config,
    log: (entry) => logs.push(entry),
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { app.closeAllConnections(); app.close(resolve); }));
  const base = "http://127.0.0.1:" + app.address().port;
  const post = (body, { key = KEY, headers = {}, path = PATH, ip } = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: Object.assign(
        { "Content-Type": "application/json" },
        key ? { Authorization: "Bearer " + key } : {},
        ip ? { "X-Real-IP": ip } : {},
        headers
      ),
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { base, post, calls, batchCalls, logs };
}

test("creates a task request and answers 201 with only the id and status", async (t) => {
  const s = await start(t);
  const res = await s.post({ title: "Banner nou", links: ["https://example.com/brief"] }, { ip: "203.0.113.7" });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { id: "ext0123456789abcdef0123", status: "accepted" });
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.calls[0], {
    keySha256: KEY_SHA,
    payload: { title: "Banner nou", description: "", links: ["https://example.com/brief"], deadline: null, priority: "Normal" },
    externalId: null,
    remoteIp: "203.0.113.7",
  });
});

test("answers 401 without calling the database when the key is missing or malformed", async (t) => {
  const s = await start(t);
  for (const opts of [{ key: null }, { key: "short" }, { key: "hat_" + "a".repeat(200) }, { key: null, headers: { Authorization: "Basic abc" } }]) {
    const res = await s.post({ title: "x" }, opts);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized" });
    assert.equal(res.headers.get("www-authenticate"), "Bearer");
  }
  assert.equal(s.calls.length, 0);
});

test("answers 401 when the database does not know the key", async (t) => {
  const s = await start(t, { submit: () => ({ result: "invalid_key" }) });
  const res = await s.post({ title: "x" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "unauthorized" });
});

test("blocks an address after repeated failed keys, even when a valid key follows", async (t) => {
  const s = await start(t, {
    submit: ({ keySha256 }) => (keySha256 === KEY_SHA ? { result: "accepted", task_id: "ext1", source: "arona" } : { result: "invalid_key" }),
    config: { authFailLimit: 3, authFailWindowMs: 60_000 },
  });
  const wrong = "hat_" + "z".repeat(40);
  for (let i = 0; i < 3; i++) assert.equal((await s.post({ title: "x" }, { key: wrong, ip: "198.51.100.9" })).status, 401);
  const blocked = await s.post({ title: "x" }, { ip: "198.51.100.9" });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.deepEqual(await blocked.json(), { error: "too_many_requests" });
  assert.equal((await s.post({ title: "x" }, { ip: "198.51.100.10" })).status, 201, "another address is not affected");
});

test("limits requests per address", async (t) => {
  const s = await start(t, { config: { ipLimit: 2, ipWindowMs: 60_000 } });
  assert.equal((await s.post({ title: "x" })).status, 201);
  assert.equal((await s.post({ title: "x" })).status, 201);
  const res = await s.post({ title: "x" });
  assert.equal(res.status, 429);
  assert.equal(s.calls.length, 2);
});

test("answers 429 with Retry-After when the database reports the quota is used up", async (t) => {
  const s = await start(t, { submit: () => ({ result: "quota_exceeded", retry_after: 3600 }) });
  const res = await s.post({ title: "x" });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3600");
  assert.deepEqual(await res.json(), { error: "quota_exceeded" });
});

test("answers 415 when the body is not declared as JSON", async (t) => {
  const s = await start(t);
  const res = await s.post("title=x", { headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(res.status, 415);
  assert.equal(s.calls.length, 0);
});

test("answers 413 for a body over the size limit", async (t) => {
  const s = await start(t, { config: { maxBodyBytes: 1024 } });
  const res = await s.post({ title: "x", description: "y".repeat(2000) });
  assert.equal(res.status, 413);
  assert.equal(s.calls.length, 0);
});

test("answers 400 for a body that is not valid JSON", async (t) => {
  const s = await start(t);
  const res = await s.post("{not json");
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "invalid_json" });
});

test("answers 422 naming the invalid fields", async (t) => {
  const s = await start(t);
  const res = await s.post({ title: "x", links: ["javascript:alert(1)"], assignee: "admin" });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error, "validation_failed");
  assert.deepEqual(body.fields.map((f) => f.field).sort(), ["assignee", "links[0]"]);
  assert.equal(s.calls.length, 0);
});

test("answers 503 without leaking details when the database call fails", async (t) => {
  const s = await start(t, { submit: () => { throw new Error("connect ECONNREFUSED 172.18.0.4:5432 password=hunter2"); } });
  const res = await s.post({ title: "x" });
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: "unavailable" });
  assert.equal(text.includes("ECONNREFUSED"), false);
});

test("answers 404 for any other path and 405 for other methods on the task path", async (t) => {
  const s = await start(t);
  assert.equal((await s.post({ title: "x" }, { path: "/external/v1/other" })).status, 404);
  assert.equal((await s.post({ title: "x" }, { path: "/api/bootstrap" })).status, 404);
  for (const method of ["PUT", "DELETE", "OPTIONS"]) {
    const res = await fetch(s.base + PATH, { method, headers: { Authorization: "Bearer " + KEY } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "GET, POST");
  }
  assert.equal(s.calls.length, 0);
});

test("health endpoint answers ok and nothing else", async (t) => {
  const s = await start(t);
  const res = await fetch(s.base + "/external/v1/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test("every answer forbids caching and sniffing and carries no CORS permission", async (t) => {
  const s = await start(t);
  for (const res of [await s.post({ title: "x" }), await s.post({ title: "" }), await s.post({ title: "x" }, { key: null })]) {
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.match(res.headers.get("content-type"), /^application\/json/);
  }
});

test("logs one line per request without the key or the task content", async (t) => {
  const s = await start(t);
  await s.post({ title: "Titlu secret", description: "Detalii secrete" }, { ip: "203.0.113.7" });
  assert.equal(s.logs.length, 1);
  const line = JSON.stringify(s.logs[0]);
  assert.equal(s.logs[0].status, 201);
  assert.equal(s.logs[0].ip, "203.0.113.7");
  assert.equal(s.logs[0].source, "arona");
  assert.equal(line.includes(KEY), false);
  assert.equal(line.includes("secret"), false);
});

// ---- batch: several tasks in one request

const BATCH_PATH = "/external/v1/tasks/batch";

test("batch: creates all tasks with one database call and answers 201 with their ids in order", async (t) => {
  const s = await start(t, { submitBatch: () => ({ result: "accepted", task_ids: ["ext1", "ext2"], source: "arona" }) });
  const res = await s.post({ tasks: [{ title: "Unu" }, { title: "Doi", priority: "High" }] }, { path: BATCH_PATH, ip: "203.0.113.7" });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ids: ["ext1", "ext2"], duplicates: 0, status: "accepted" });
  assert.equal(s.calls.length, 0, "the single-task call is not used");
  assert.deepEqual(s.batchCalls, [{
    keySha256: KEY_SHA,
    payloads: [
      { title: "Unu", description: "", links: [], deadline: null, priority: "Normal" },
      { title: "Doi", description: "", links: [], deadline: null, priority: "High" },
    ],
    remoteIp: "203.0.113.7",
  }]);
});

test("batch: one invalid task refuses everything, names its position, and nothing reaches the database", async (t) => {
  const s = await start(t);
  const res = await s.post({ tasks: [{ title: "bun" }, { title: "x", assignee: "admin" }] }, { path: BATCH_PATH });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error, "validation_failed");
  assert.deepEqual(body.fields.map((f) => f.field), ["tasks[1].assignee"]);
  assert.equal(s.batchCalls.length, 0);
});

test("batch: needs a valid key, like the single-task path", async (t) => {
  const s = await start(t, { submitBatch: () => ({ result: "invalid_key" }) });
  assert.equal((await s.post({ tasks: [{ title: "x" }] }, { path: BATCH_PATH, key: null })).status, 401);
  assert.equal(s.batchCalls.length, 0);
  assert.equal((await s.post({ tasks: [{ title: "x" }] }, { path: BATCH_PATH })).status, 401);
});

test("batch: answers 429 with Retry-After when the batch does not fit in the quota", async (t) => {
  const s = await start(t, { submitBatch: () => ({ result: "quota_exceeded", retry_after: 60 }) });
  const res = await s.post({ tasks: [{ title: "x" }] }, { path: BATCH_PATH });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  assert.deepEqual(await res.json(), { error: "quota_exceeded" });
});

test("batch: answers 422 with the allowed size when the batch is larger than the source may ever send", async (t) => {
  const s = await start(t, { submitBatch: () => ({ result: "batch_too_large", max: 20 }) });
  const res = await s.post({ tasks: [{ title: "x" }] }, { path: BATCH_PATH });
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: "batch_too_large", max: 20 });
});

test("batch: has its own, larger body limit; the single-task limit is unchanged", async (t) => {
  const s = await start(t, {
    submitBatch: () => ({ result: "accepted", task_ids: ["ext1"], source: "arona" }),
    config: { maxBodyBytes: 1024, maxBatchBodyBytes: 8192 },
  });
  const big = { title: "x", description: "y".repeat(2000) };
  assert.equal((await s.post(big)).status, 413);
  assert.equal((await s.post({ tasks: [big] }, { path: BATCH_PATH })).status, 201);
  assert.equal((await s.post({ tasks: [big, big, big, big, big] }, { path: BATCH_PATH })).status, 413);
});

test("batch: only POST is allowed and a database failure leaks nothing", async (t) => {
  const s = await start(t, { submitBatch: () => { throw new Error("connect ECONNREFUSED 172.18.0.4:5432"); } });
  const get = await fetch(s.base + BATCH_PATH, { headers: { Authorization: "Bearer " + KEY } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  const res = await s.post({ tasks: [{ title: "x" }] }, { path: BATCH_PATH });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "unavailable" });
});

test("batch: logs one line with the number of tasks and no task content", async (t) => {
  const s = await start(t, { submitBatch: () => ({ result: "accepted", task_ids: ["ext1", "ext2"], source: "arona" }) });
  await s.post({ tasks: [{ title: "Titlu secret" }, { title: "Alt secret" }] }, { path: BATCH_PATH });
  assert.equal(s.logs.length, 1);
  assert.equal(s.logs[0].status, 201);
  assert.equal(s.logs[0].count, 2);
  assert.equal(s.logs[0].source, "arona");
  assert.equal(JSON.stringify(s.logs[0]).includes("secret"), false);
});
