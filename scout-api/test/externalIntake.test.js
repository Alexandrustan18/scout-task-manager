import { test } from "node:test";
import assert from "node:assert/strict";
import { buildExternalTask, processPendingRequests, createTicker } from "../src/externalIntake.js";

const NOW = new Date("2026-12-10T21:30:00.000Z"); // 23:30 in Bucharest, still 10 December

function request(overrides = {}) {
  return Object.assign({
    seq: 1,
    task_id: "ext0123456789abcdef0123",
    source: "arona",
    assignee: "mara",
    title_prefix: "Arona tasks: ",
    tag: "arona-tasks",
    payload: { title: "Banner nou", description: "Detalii", links: ["https://example.com/brief"], deadline: "2027-01-15", priority: "High" },
  }, overrides);
}

// In-memory stand-in for the database, with the same five operations.
function memoryStore({ pending = [], teamUsers = ["mara"], existingRows = [] } = {}) {
  const store = {
    pending: pending.slice(),
    rows: new Map(existingRows.map((id) => [id, { data: { existing: true }, version: 7 }])),
    done: [],
    rejected: [],
    failures: [],
    insertError: null,
    async fetchPending(limit) { return store.pending.slice(0, limit); },
    async teamHasUser(username) { return teamUsers.includes(username); },
    async insertTask({ rowId, data, updatedBy }) {
      if (store.insertError) throw store.insertError;
      if (store.rows.has(rowId)) return null;
      store.rows.set(rowId, { data, version: 1, updatedBy });
      return 1;
    },
    async markDone(seq) { store.done.push(seq); store.pending = store.pending.filter((r) => r.seq !== seq); },
    async markRejected(seq, reason) { store.rejected.push({ seq, reason }); store.pending = store.pending.filter((r) => r.seq !== seq); },
    async recordFailure(seq, message) { store.failures.push({ seq, message }); },
  };
  return store;
}

function run(store) {
  const events = [];
  return processPendingRequests({ store, broadcast: (e) => events.push(e), now: () => NOW, log: () => {} })
    .then((summary) => ({ summary, events }));
}

test("builds a complete task owned by the configured assignee", () => {
  const built = buildExternalTask({ request: request(), now: NOW });
  assert.equal(built.ok, true);
  assert.deepEqual(built.task, {
    id: "ext0123456789abcdef0123",
    title: "Arona tasks: Banner nou",
    description: "Detalii",
    assignee: "mara",
    status: "To Do",
    priority: "High",
    platform: "",
    taskType: "",
    department: "",
    shop: "",
    product: "",
    productName: "",
    deadline: "2027-01-15",
    links: ["https://example.com/brief"],
    subtasks: [],
    comments: [],
    dependsOn: [],
    campaignItems: [],
    assignees: [],
    tags: ["arona-tasks"],
    _pipelineNext: "",
    createdBy: "ext:arona",
    createdAt: "2026-12-10T21:30:00.000Z",
    updatedAt: "2026-12-10T21:30:00.000Z",
    _external: { source: "arona", links: ["https://example.com/brief"] },
  });
});

test("ignores every payload field outside the contract", () => {
  const payload = { title: "x", assignee: "admin", status: "Done", createdBy: "admin", _deleted: true, id: "hijack", tags: ["x"], comments: [{ text: "x" }] };
  const { task } = buildExternalTask({ request: request({ payload }), now: NOW });
  assert.equal(task.assignee, "mara");
  assert.equal(task.status, "To Do");
  assert.equal(task.createdBy, "ext:arona");
  assert.equal(task.id, "ext0123456789abcdef0123");
  assert.deepEqual(task.tags, ["arona-tasks"]);
  assert.deepEqual(task.comments, []);
  assert.equal("_deleted" in task, false);
});

test("uses today's date in Romania when no deadline is given", () => {
  const late = new Date("2026-12-10T22:30:00.000Z"); // 00:30 on 11 December in Bucharest
  const { task } = buildExternalTask({ request: request({ payload: { title: "x" } }), now: late });
  assert.equal(task.deadline, "2026-12-11");
  assert.equal(task.priority, "Normal");
  assert.equal(task.description, "");
  assert.deepEqual(task.links, []);
});

test("drops links that are not http or https even if they reach the database", () => {
  const payload = { title: "x", links: ["javascript:alert(1)", "https://ok.example/a", "data:text/html,x", 5, "https://u:p@evil.example/"] };
  const { task } = buildExternalTask({ request: request({ payload }), now: NOW });
  assert.deepEqual(task.links, ["https://ok.example/a"]);
});

test("falls back to safe values for a bad deadline or priority", () => {
  const { task } = buildExternalTask({ request: request({ payload: { title: "x", deadline: "soon", priority: "Critical" } }), now: NOW });
  assert.equal(task.deadline, "2026-12-10");
  assert.equal(task.priority, "Normal");
});

test("refuses a request without a usable title", () => {
  for (const title of [undefined, "", "   ", 5, "x".repeat(201), "a\nb"]) {
    const built = buildExternalTask({ request: request({ payload: { title } }), now: NOW });
    assert.deepEqual(built, { ok: false, reason: "invalid_title" });
  }
});

test("refuses a payload that is not an object, a bad description, or a malformed task id", () => {
  assert.deepEqual(buildExternalTask({ request: request({ payload: "x" }), now: NOW }), { ok: false, reason: "invalid_payload" });
  assert.deepEqual(buildExternalTask({ request: request({ payload: { title: "x", description: "y".repeat(5001) } }), now: NOW }), { ok: false, reason: "invalid_description" });
  assert.deepEqual(buildExternalTask({ request: request({ task_id: "abc" }), now: NOW }), { ok: false, reason: "invalid_task_id" });
});

test("creates the task row, announces it to open tabs and marks the request done", async () => {
  const store = memoryStore({ pending: [request()] });
  const { summary, events } = await run(store);
  assert.deepEqual(summary, { created: 1, rejected: 0, failed: 0 });
  const row = store.rows.get("task_ext0123456789abcdef0123");
  assert.equal(row.data.assignee, "mara");
  assert.equal(row.updatedBy, "ext:arona");
  assert.deepEqual(events, [{
    type: "task_change",
    rowId: "task_ext0123456789abcdef0123",
    id: "ext0123456789abcdef0123",
    data: row.data,
    version: 1,
    by: "ext:arona",
  }]);
  assert.deepEqual(store.done, [1]);
});

test("never overwrites an existing task row", async () => {
  const store = memoryStore({ pending: [request()], existingRows: ["task_ext0123456789abcdef0123"] });
  const { events } = await run(store);
  assert.deepEqual(store.rows.get("task_ext0123456789abcdef0123"), { data: { existing: true }, version: 7 });
  assert.deepEqual(events, [], "nothing is announced for a row that was already there");
  assert.deepEqual(store.done, [1], "the request is closed so it is not retried forever");
});

test("rejects a request whose assignee is not in the team", async () => {
  const store = memoryStore({ pending: [request()], teamUsers: ["someone_else"] });
  const { summary, events } = await run(store);
  assert.deepEqual(summary, { created: 0, rejected: 1, failed: 0 });
  assert.deepEqual(store.rejected, [{ seq: 1, reason: "assignee_not_found" }]);
  assert.equal(store.rows.size, 0);
  assert.deepEqual(events, []);
});

test("rejects an invalid request and still handles the next one", async () => {
  const bad = request({ seq: 1, task_id: "ext00000000000000000001", payload: { title: "" } });
  const good = request({ seq: 2, task_id: "ext00000000000000000002" });
  const store = memoryStore({ pending: [bad, good] });
  const { summary } = await run(store);
  assert.deepEqual(summary, { created: 1, rejected: 1, failed: 0 });
  assert.deepEqual(store.rejected, [{ seq: 1, reason: "invalid_title" }]);
  assert.deepEqual(store.done, [2]);
});

test("records a failure and leaves the request for a later attempt when the write throws", async () => {
  const store = memoryStore({ pending: [request()] });
  store.insertError = new Error("connection lost");
  const { summary, events } = await run(store);
  assert.deepEqual(summary, { created: 0, rejected: 0, failed: 1 });
  assert.deepEqual(store.failures, [{ seq: 1, message: "connection lost" }]);
  assert.deepEqual(store.done, []);
  assert.deepEqual(events, []);
});

test("ticker does not start a second run while one is still going", async () => {
  let running = 0;
  let maxRunning = 0;
  let runs = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ticker = createTicker({
    run: async () => { runs++; running++; maxRunning = Math.max(maxRunning, running); await gate; running--; },
    log: () => {},
  });
  const first = ticker.tick();
  const second = ticker.tick();
  release();
  await Promise.all([first, second]);
  assert.equal(runs, 1);
  assert.equal(maxRunning, 1);
  await ticker.tick();
  assert.equal(runs, 2, "runs again once the previous run finished");
});

test("ticker survives errors and reports the same error at most once a minute", async () => {
  let t = 0;
  const logged = [];
  const ticker = createTicker({ run: async () => { throw new Error("relation intake.task_requests does not exist"); }, log: (m) => logged.push(m), now: () => t });
  await ticker.tick();
  await ticker.tick();
  t = 30_000;
  await ticker.tick();
  assert.equal(logged.length, 1);
  t = 61_000;
  await ticker.tick();
  assert.equal(logged.length, 2);
});

test("the caller's reference is shown in the title and kept on the task", () => {
  const r = buildExternalTask({ request: request({ client_ref: "W-2580" }), now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.task.title, "Arona tasks: [W-2580] Banner nou");
  assert.deepEqual(r.task._external, { source: "arona", ref: "W-2580", links: ["https://example.com/brief"] });
  const plain = buildExternalTask({ request: request(), now: NOW });
  assert.equal(plain.task.title, "Arona tasks: Banner nou");
  assert.deepEqual(plain.task._external, { source: "arona", links: ["https://example.com/brief"] });
  const odd = buildExternalTask({ request: request({ client_ref: "are spatii si <script>" }), now: NOW });
  assert.equal(odd.task.title, "Arona tasks: Banner nou", "a malformed reference is not used");
});

test("shop and task type are copied onto the task when they are plain short text", () => {
  const payload = Object.assign({}, request().payload, { shop: "Grandia", task_type: "Landing Page" });
  const r = buildExternalTask({ request: request({ payload }), now: NOW });
  assert.equal(r.task.shop, "Grandia");
  assert.equal(r.task.taskType, "Landing Page");
  const bad = buildExternalTask({ request: request({ payload: Object.assign({}, request().payload, { shop: { $ne: 1 }, task_type: "x".repeat(101) }) }), now: NOW });
  assert.equal(bad.task.shop, "");
  assert.equal(bad.task.taskType, "");
});

test("subtasks: each text sent becomes an unticked point on the task, in the order sent", () => {
  const payload = Object.assign({}, request().payload, { subtasks: ["Set 4 covorase - OZ", "  Fata de masa - RB  "] });
  const r = buildExternalTask({ request: request({ payload }), now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.task.subtasks.map((s) => [s.text, s.done]), [["Set 4 covorase - OZ", false], ["Fata de masa - RB", false]]);
  const ids = r.task.subtasks.map((s) => s.id);
  assert.equal(ids.every((id) => typeof id === "string" && id.length > 0), true);
  assert.equal(new Set(ids).size, 2, "every point has its own id");
  assert.deepEqual(r.task.subtasks.map((s) => Object.keys(s).sort()), [["done", "id", "text"], ["done", "id", "text"]]);
});

test("subtasks: a list that breaks the rules refuses the task", () => {
  const bad = [
    "un text", { a: 1 }, ["ok", 5], ["ok", ""], ["ok", "   "], ["x".repeat(201)], ["doua\nranduri"],
    Array.from({ length: 51 }, (_, i) => "punct " + i),
  ];
  for (const subtasks of bad) {
    const r = buildExternalTask({ request: request({ payload: Object.assign({}, request().payload, { subtasks }) }), now: NOW });
    assert.deepEqual(r, { ok: false, reason: "invalid_subtasks" }, JSON.stringify(subtasks).slice(0, 40));
  }
  const most = buildExternalTask({ request: request({ payload: Object.assign({}, request().payload, { subtasks: Array.from({ length: 50 }, (_, i) => "punct " + i) }) }), now: NOW });
  assert.equal(most.task.subtasks.length, 50);
});

test("the links the client sent are remembered on the task, so links added later can be told apart", () => {
  const payload = Object.assign({}, request().payload, { links: ["https://example.com/brief", "ftp://x", "https://example.com/logo.png"] });
  const r = buildExternalTask({ request: request({ payload }), now: NOW });
  assert.deepEqual(r.task.links, ["https://example.com/brief", "https://example.com/logo.png"]);
  assert.deepEqual(r.task._external.links, ["https://example.com/brief", "https://example.com/logo.png"]);
  const none = buildExternalTask({ request: request({ payload: { title: "Fara linkuri" } }), now: NOW });
  assert.deepEqual(none.task._external.links, []);
});

test("subtasks: a point may carry its shop, SKUs, CPA limit and target; the team reads them in the point's text", () => {
  const payload = Object.assign({}, request().payload, { subtasks: [
    { text: " Set 4 covorase de baie ", shop: "Ofertele zilei", sku: ["HA-0097", "HA-1177"], cpa_max: 45, target: 20, target_unit: "bucati pe zi" },
    { text: "Fata de masa", cpa_max: 60.5, sku: "HA-0592", target: 3 },
    "Simplu",
  ] });
  const r = buildExternalTask({ request: request({ payload }), now: NOW });
  assert.equal(r.ok, true);
  const [a, b, c] = r.task.subtasks;
  assert.equal(a.text, "Set 4 covorase de baie [Ofertele zilei | SKU HA-0097, HA-1177 | CPA max 45 lei | obiectiv 20 bucati pe zi]");
  assert.deepEqual(a._ext, { text: "Set 4 covorase de baie", shop: "Ofertele zilei", sku: ["HA-0097", "HA-1177"], cpa_max: 45, target: 20, target_unit: "bucati pe zi" });
  assert.equal(a.done, false);
  assert.equal(b.text, "Fata de masa [SKU HA-0592 | CPA max 60.5 lei | obiectiv 3]");
  assert.deepEqual(b._ext, { text: "Fata de masa", sku: ["HA-0592"], cpa_max: 60.5, target: 3 });
  assert.deepEqual(Object.keys(c).sort(), ["done", "id", "text"], "a plain text point holds nothing else");
  assert.equal(new Set(r.task.subtasks.map((s) => s.id)).size, 3);
});

test("subtasks: a point with a field that breaks the rules refuses the task", () => {
  const bad = [
    { shop: "Zafra" }, { text: "" }, { text: "ok", shop: "" }, { text: "ok", shop: 5 }, { text: "ok", shop: "x".repeat(101) },
    { text: "ok", sku: [] }, { text: "ok", sku: ["doua\nranduri"] }, { text: "ok", sku: [""] }, { text: "ok", sku: ["x".repeat(65)] },
    { text: "ok", sku: Array.from({ length: 21 }, (_, i) => "S" + i) }, { text: "ok", sku: 7 },
    { text: "ok", cpa_max: 0 }, { text: "ok", cpa_max: "45" }, { text: "ok", cpa_max: -1 }, { text: "ok", cpa_max: Infinity }, { text: "ok", cpa_max: 1000001 },
    { text: "ok", target: 0 }, { text: "ok", target: "20" }, { text: "ok", target_unit: "bucati" }, { text: "ok", target: 5, target_unit: "" },
    { text: "ok", target: 5, target_unit: "x".repeat(41) }, null, 5, ["x"],
  ];
  for (const point of bad) {
    const r = buildExternalTask({ request: request({ payload: Object.assign({}, request().payload, { subtasks: ["bun", point] }) }), now: NOW });
    assert.deepEqual(r, { ok: false, reason: "invalid_subtasks" }, JSON.stringify(point).slice(0, 50));
  }
});
