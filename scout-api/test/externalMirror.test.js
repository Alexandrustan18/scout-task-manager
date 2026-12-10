import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTaskState, mirrorTask, createMirror } from "../src/externalMirror.js";

const NOW = new Date("2026-12-11T09:00:00.000Z");
const RECORD = { task_id: "ext0123456789abcdef0123", source: "arona", external_id: "W-2580", display_name: "Arona", expose_comments: false };

function task(overrides = {}) {
  return Object.assign({
    id: RECORD.task_id, title: "Arona tasks: [W-2580] Banner", description: "Detalii interne", assignee: "mara", status: "To Do",
    priority: "High", deadline: "2027-01-15", shop: "Grandia", taskType: "Landing Page", links: ["https://example.com/brief"],
    comments: [], tags: ["arona-tasks"], createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T10:00:00.000Z",
    createdBy: "ext:arona", _pipelineNext: "dana", subtasks: [{ id: "s1", text: "intern" }],
  }, overrides);
}

test("state holds a fixed list of fields and nothing internal", () => {
  const state = buildTaskState({ task: task(), record: RECORD, teamNames: { mara: "Mara P." }, previous: null, now: NOW });
  assert.deepEqual(state, {
    id: RECORD.task_id, external_id: "W-2580", title: "Arona tasks: [W-2580] Banner", status: "To Do", assignee: "Mara P.",
    deadline: "2027-01-15", priority: "High", shop: "Grandia", task_type: "Landing Page", links: ["https://example.com/brief"],
    comments: [], cancelled: false, approved: false, deleted: false,
    created_at: "2026-12-10T10:00:00.000Z", updated_at: "2026-12-10T10:00:00.000Z", picked_up_at: null, finished_at: null,
  });
  const text = JSON.stringify(state);
  for (const secret of ["Detalii interne", "dana", "intern", "mara\""]) assert.equal(text.includes(secret), false, secret);
});

test("work times: picked up at the first move out of To Do, finished when Done, cleared when reopened", () => {
  const started = buildTaskState({ task: task({ status: "In Progress" }), record: RECORD, teamNames: {}, previous: { status: "To Do", picked_up_at: null, finished_at: null }, now: NOW });
  assert.equal(started.picked_up_at, NOW.toISOString());
  assert.equal(started.finished_at, null);
  const later = new Date("2026-12-12T15:00:00.000Z");
  const done = buildTaskState({ task: task({ status: "Done" }), record: RECORD, teamNames: {}, previous: started, now: later });
  assert.equal(done.picked_up_at, NOW.toISOString(), "the first pick-up time is kept");
  assert.equal(done.finished_at, later.toISOString());
  const still = buildTaskState({ task: task({ status: "Done", priority: "Low" }), record: RECORD, teamNames: {}, previous: done, now: new Date("2026-12-13T00:00:00.000Z") });
  assert.equal(still.finished_at, later.toISOString(), "an edit while Done does not move the finish time");
  const reopened = buildTaskState({ task: task({ status: "In Progress" }), record: RECORD, teamNames: {}, previous: done, now: later });
  assert.equal(reopened.finished_at, null);
  const straight = buildTaskState({ task: task({ status: "Done" }), record: RECORD, teamNames: {}, previous: { status: "To Do", picked_up_at: null, finished_at: null }, now: NOW });
  assert.equal(straight.picked_up_at, NOW.toISOString(), "To Do straight to Done counts as picked up then");
});

test("comments: the caller's own are always shown, the team's only when the source allows it", () => {
  const comments = [
    { id: "c1", userId: "mara", text: "Lucrez la el", time: "2026-12-10T11:00:00.000Z" },
    { id: "c2", userId: "ext:arona", text: "[Arona] Va rog rosu", _text: "Va rog rosu", time: "2026-12-10T12:00:00.000Z" },
  ];
  const hidden = buildTaskState({ task: task({ comments }), record: RECORD, teamNames: { mara: "Mara P." }, previous: null, now: NOW });
  assert.deepEqual(hidden.comments, [{ author: "Arona", text: "Va rog rosu", at: "2026-12-10T12:00:00.000Z" }]);
  const shown = buildTaskState({ task: task({ comments }), record: Object.assign({}, RECORD, { expose_comments: true }), teamNames: { mara: "Mara P." }, previous: null, now: NOW });
  assert.deepEqual(shown.comments.map((c) => c.author + ": " + c.text), ["Mara P.: Lucrez la el", "Arona: Va rog rosu"]);
});

test("a task the team moved to Anulat reads as cancelled even without the client's marker", () => {
  const s = buildTaskState({ task: task({ status: "Anulat", tags: ["arona-tasks"] }), record: RECORD, teamNames: {}, previous: null, now: NOW });
  assert.equal(s.cancelled, true);
  assert.equal(s.status, "Anulat");
  assert.equal(s.finished_at, null);
  assert.equal(s.picked_up_at, null, "cancelled before anyone started: never picked up");
});

test("cancelled, approved and deleted come from the task's tags and delete marker", () => {
  const s = buildTaskState({ task: task({ tags: ["arona-tasks", "anulat-client", "aprobat-client"], _deleted: true }), record: RECORD, teamNames: {}, previous: null, now: NOW });
  assert.deepEqual([s.cancelled, s.approved, s.deleted], [true, true, true]);
});

test("unsafe links and odd values never reach the state", () => {
  const s = buildTaskState({ task: task({ links: ["javascript:alert(1)", "https://ok.example/a", 5], status: 7, deadline: null, shop: undefined }), record: RECORD, teamNames: {}, previous: null, now: NOW });
  assert.deepEqual(s.links, ["https://ok.example/a"]);
  assert.equal(s.status, "");
  assert.equal(s.deadline, null);
  assert.equal(s.shop, "");
  assert.equal(s.assignee, "");
});

function memoryStore({ record = RECORD, previous = null } = {}) {
  const store = {
    saved: [],
    async getRecord(taskId) { return taskId === RECORD.task_id && record ? Object.assign({}, record, { previous }) : null; },
    async teamNames() { return { mara: "Mara P." }; },
    async saveState(entry) { store.saved.push(entry); },
  };
  return store;
}

test("mirror: the first copy of a task records no status change", async () => {
  const store = memoryStore();
  const out = await mirrorTask(store, { taskId: RECORD.task_id, data: task(), version: 1, now: NOW });
  assert.equal(out, "saved");
  assert.equal(store.saved.length, 1);
  assert.equal(store.saved[0].event, null);
  assert.equal(store.saved[0].rowVersion, 1);
  assert.equal(store.saved[0].state.status, "To Do");
});

test("mirror: a status change is recorded as an event with both statuses", async () => {
  const store = memoryStore({ previous: { row_version: 1, state: { status: "To Do", picked_up_at: null, finished_at: null } } });
  await mirrorTask(store, { taskId: RECORD.task_id, data: task({ status: "In Progress" }), version: 2, now: NOW });
  assert.deepEqual(store.saved[0].event, { from: "To Do", to: "In Progress", at: NOW.toISOString() });
});

test("mirror: an edit without a status change saves the state and records no event", async () => {
  const store = memoryStore({ previous: { row_version: 1, state: { status: "To Do", picked_up_at: null, finished_at: null } } });
  await mirrorTask(store, { taskId: RECORD.task_id, data: task({ priority: "Low" }), version: 2, now: NOW });
  assert.equal(store.saved[0].event, null);
  assert.equal(store.saved[0].state.priority, "Low");
});

test("mirror: ignores tasks that are not external and versions it has already seen", async () => {
  const store = memoryStore({ previous: { row_version: 5, state: { status: "Done" } } });
  assert.equal(await mirrorTask(store, { taskId: "abc123", data: task({ id: "abc123" }), version: 1, now: NOW }), "not_external");
  assert.equal(await mirrorTask(store, { taskId: RECORD.task_id, data: task(), version: 5, now: NOW }), "stale");
  assert.equal(store.saved.length, 0);
  const unknown = memoryStore({ record: null });
  assert.equal(await mirrorTask(unknown, { taskId: RECORD.task_id, data: task(), version: 1, now: NOW }), "not_external");
});

test("createMirror: reacts only to task changes, one at a time, and never throws into the caller", async () => {
  const order = [];
  const store = memoryStore();
  store.saveState = async (entry) => { order.push("start " + entry.rowVersion); await new Promise((r) => setTimeout(r, entry.rowVersion === 1 ? 20 : 1)); order.push("end " + entry.rowVersion); };
  const errors = [];
  const mirror = createMirror({ store, log: (m) => errors.push(m), now: () => NOW });
  mirror.notify({ type: "blob_change", id: "team", data: {} });
  mirror.notify({ type: "task_change", id: RECORD.task_id, data: task(), version: 1 });
  mirror.notify({ type: "task_change", id: RECORD.task_id, data: task({ status: "Done" }), version: 2 });
  await mirror.idle();
  assert.deepEqual(order, ["start 1", "end 1", "start 2", "end 2"]);
  store.getRecord = async () => { throw new Error("db down"); };
  mirror.notify({ type: "task_change", id: RECORD.task_id, data: task(), version: 3 });
  await mirror.idle();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /db down/);
});
