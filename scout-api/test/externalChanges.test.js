import { test } from "node:test";
import assert from "node:assert/strict";
import { applyChange, processPendingChanges, stopTimer } from "../src/externalChanges.js";

const NOW = new Date("2026-12-11T09:00:00.000Z");
const SOURCE = { source: "arona", display_name: "Arona" };

function task(overrides = {}) {
  return Object.assign({
    id: "ext0123456789abcdef0123", title: "Arona tasks: Banner", assignee: "mara", status: "In Progress", priority: "Normal",
    deadline: "2027-01-15", comments: [{ id: "c1", userId: "mara", text: "Lucrez", time: "2026-12-10T11:00:00.000Z" }],
    tags: ["arona-tasks"], updatedAt: "2026-12-10T10:00:00.000Z", _pipelineNext: "dana",
  }, overrides);
}

test("update: changes only deadline and priority and stamps the time", () => {
  const r = applyChange({ task: task(), change: { kind: "update", deadline: "2027-02-01", priority: "Urgent" }, source: SOURCE, now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.task, task({ deadline: "2027-02-01", priority: "Urgent", updatedAt: NOW.toISOString() }));
});

test("update: values are checked again here; extra fields in the stored change are ignored", () => {
  assert.equal(applyChange({ task: task(), change: { kind: "update", deadline: "2027-02-30" }, source: SOURCE, now: NOW }).ok, false);
  assert.equal(applyChange({ task: task(), change: { kind: "update", priority: "Critical" }, source: SOURCE, now: NOW }).ok, false);
  assert.equal(applyChange({ task: task(), change: { kind: "update" }, source: SOURCE, now: NOW }).ok, false);
  const r = applyChange({ task: task(), change: { kind: "update", priority: "Low", status: "Done", assignee: "admin" }, source: SOURCE, now: NOW });
  assert.equal(r.task.status, "In Progress");
  assert.equal(r.task.assignee, "mara");
});

const EDIT_SOURCE = { source: "arona", display_name: "Arona", title_prefix: "Arona tasks: " };
function todo(overrides = {}) {
  return task(Object.assign({
    status: "To Do", title: "Arona tasks: [W-2580] Banner", description: "Text vechi", links: ["https://arona.ro/vechi"],
    shop: "Zafra", taskType: "Banner", _external: { source: "arona", ref: "W-2580" },
  }, overrides));
}

test("edit: in To Do the text, links, shop and task type are replaced and the title keeps its prefix and reference", () => {
  const change = { kind: "update", title: "Banner nou", description: "Text nou", links: ["https://arona.ro/nou"], shop: "Grandia", task_type: "Landing Page" };
  const r = applyChange({ task: todo(), change, source: EDIT_SOURCE, now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.movedTo, undefined);
  assert.equal(r.task.title, "Arona tasks: [W-2580] Banner nou");
  assert.equal(r.task.description, "Text nou");
  assert.deepEqual(r.task.links, ["https://arona.ro/nou"]);
  assert.equal(r.task.shop, "Grandia");
  assert.equal(r.task.taskType, "Landing Page");
  assert.equal(r.task.status, "To Do");
  assert.equal(r.task.assignee, "mara");
  assert.equal(r.task.updatedAt, NOW.toISOString());
});

test("edit: the team finds a note on the task that names what the client changed", () => {
  const r = applyChange({ task: todo(), change: { kind: "update", title: "Banner nou", description: "Text nou", priority: "Urgent" }, source: EDIT_SOURCE, now: NOW });
  assert.equal(r.task.comments.length, 2);
  assert.equal(r.task.comments[1].userId, "ext:arona");
  assert.equal(r.task.comments[1].text, "[Arona] Task modificat de client: titlu, descriere, prioritate.");
  assert.equal(r.task.priority, "Urgent");
});

test("edit: only the fields that were sent change; a task without a reference keeps just the prefix", () => {
  const r = applyChange({ task: todo(), change: { kind: "update", description: "" }, source: EDIT_SOURCE, now: NOW });
  assert.equal(r.task.title, "Arona tasks: [W-2580] Banner");
  assert.equal(r.task.description, "");
  assert.deepEqual(r.task.links, ["https://arona.ro/vechi"]);
  assert.equal(r.task.shop, "Zafra");
  const plain = applyChange({ task: todo({ title: "Arona tasks: Banner", _external: { source: "arona" } }), change: { kind: "update", title: "Banner nou" }, source: EDIT_SOURCE, now: NOW });
  assert.equal(plain.task.title, "Arona tasks: Banner nou");
});

test("edit: refused once the task left To Do, and nothing from that request is applied", () => {
  for (const status of ["In Progress", "Asteapta Arona", "Review", "Done", "Anulat"]) {
    const r = applyChange({ task: todo({ status }), change: { kind: "update", title: "Banner nou", deadline: "2027-02-01" }, source: EDIT_SOURCE, now: NOW });
    assert.deepEqual(r, { ok: false, reason: "task_not_editable" }, status);
  }
});

test("edit: deadline and priority still change at any status and add no note", () => {
  const r = applyChange({ task: todo({ status: "Review" }), change: { kind: "update", deadline: "2027-02-01" }, source: EDIT_SOURCE, now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.task.deadline, "2027-02-01");
  assert.equal(r.task.comments.length, 1);
});

test("edit: the new values are checked again here", () => {
  const bad = (change) => applyChange({ task: todo(), change: Object.assign({ kind: "update" }, change), source: EDIT_SOURCE, now: NOW });
  assert.deepEqual(bad({ title: "  " }), { ok: false, reason: "invalid_title" });
  assert.deepEqual(bad({ title: "doua\nranduri" }), { ok: false, reason: "invalid_title" });
  assert.deepEqual(bad({ title: "x".repeat(201) }), { ok: false, reason: "invalid_title" });
  assert.deepEqual(bad({ description: "x".repeat(5001) }), { ok: false, reason: "invalid_description" });
  assert.deepEqual(bad({ links: ["javascript:alert(1)"] }), { ok: false, reason: "invalid_links" });
  assert.deepEqual(bad({ links: "https://arona.ro" }), { ok: false, reason: "invalid_links" });
  assert.deepEqual(bad({ shop: "" }), { ok: false, reason: "invalid_shop" });
  assert.deepEqual(bad({ task_type: 7 }), { ok: false, reason: "invalid_task_type" });
});

test("comment: appended as the source, readable by the team, existing comments kept", () => {
  const r = applyChange({ task: task(), change: { kind: "comment", text: "Va rog rosu" }, source: SOURCE, now: NOW });
  assert.equal(r.task.comments.length, 2);
  assert.deepEqual(r.task.comments[0], task().comments[0]);
  const added = r.task.comments[1];
  assert.equal(added.userId, "ext:arona");
  assert.equal(added.text, "[Arona] Va rog rosu");
  assert.equal(added._text, "Va rog rosu");
  assert.equal(added.time, NOW.toISOString());
  assert.match(added.id, /^ext[a-z0-9]+$/);
  assert.equal(applyChange({ task: task(), change: { kind: "comment", text: "  " }, source: SOURCE, now: NOW }).ok, false);
});

test("cancel: moves the task to Anulat, marks it for the team and drops an earlier approval", () => {
  const r = applyChange({ task: task({ tags: ["arona-tasks", "aprobat-client"] }), change: { kind: "cancel", reason: "Nu mai e nevoie" }, source: SOURCE, now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.movedTo, "Anulat");
  assert.equal(r.task.status, "Anulat");
  assert.equal(r.task.statusAt, NOW.toISOString());
  assert.equal(r.task.title, "[ANULAT] Arona tasks: Banner");
  assert.deepEqual(r.task.tags, ["arona-tasks", "anulat-client"]);
  assert.equal(r.task.comments[1].text, "[Arona] Task anulat de client. Motiv: Nu mai e nevoie");
  const again = applyChange({ task: r.task, change: { kind: "cancel", reason: "" }, source: SOURCE, now: new Date(NOW.getTime() + 60000) });
  assert.equal(again.task.title, "[ANULAT] Arona tasks: Banner", "the marker is not added twice");
  assert.deepEqual(again.task.tags, ["arona-tasks", "anulat-client"]);
  assert.equal(again.movedTo, undefined, "already cancelled: no second status change");
  assert.equal(again.task.statusAt, NOW.toISOString());
});

test("cancel: finished work stays finished", () => {
  assert.deepEqual(applyChange({ task: task({ status: "Done" }), change: { kind: "cancel", reason: "x" }, source: SOURCE, now: NOW }), { ok: false, reason: "task_done" });
});

test("approve: refused on a cancelled task, by status or by marker", () => {
  const byStatus = applyChange({ task: task({ status: "Anulat" }), change: { kind: "approve" }, source: SOURCE, now: NOW });
  assert.deepEqual(byStatus, { ok: false, reason: "task_cancelled" });
  const byTag = applyChange({ task: task({ tags: ["arona-tasks", "anulat-client"] }), change: { kind: "approve" }, source: SOURCE, now: NOW });
  assert.deepEqual(byTag, { ok: false, reason: "task_cancelled" });
});

test("approve: marks the delivery as approved and leaves the status to the team", () => {
  const r = applyChange({ task: task({ status: "Done" }), change: { kind: "approve", comment: "Perfect" }, source: SOURCE, now: NOW });
  assert.equal(r.task.status, "Done");
  assert.deepEqual(r.task.tags, ["arona-tasks", "aprobat-client"]);
  assert.equal(r.task.comments[1].text, "[Arona] Livrare aprobata de client. Perfect");
});

test("status: the client closes its own task from any status the team works in", () => {
  for (const from of ["To Do", "In Progress", "Review", "Asteapta Arona"]) {
    const r = applyChange({ task: task({ status: from }), change: { kind: "status", status: "Done", comment: "Am verificat, e rezolvat" }, source: SOURCE, now: NOW });
    assert.equal(r.ok, true, from);
    assert.equal(r.movedTo, "Done", from);
    assert.equal(r.task.status, "Done");
    assert.equal(r.task.statusAt, NOW.toISOString());
    assert.equal(r.task.updatedAt, NOW.toISOString());
    assert.equal(r.task.assignee, "mara");
    assert.equal(r.task.title, "Arona tasks: Banner");
    assert.deepEqual(r.task.tags, ["arona-tasks"]);
    assert.equal(r.task.comments.length, 2);
    assert.equal(r.task.comments[1].userId, "ext:arona");
    assert.equal(r.task.comments[1].text, "[Arona] Task inchis de client. Am verificat, e rezolvat");
  }
  const bare = applyChange({ task: task(), change: { kind: "status", status: "Done" }, source: SOURCE, now: NOW });
  assert.equal(bare.task.comments[1].text, "[Arona] Task inchis de client.");
});

test("status: a task that is already Done is left exactly as it was", () => {
  const done = task({ status: "Done", statusAt: "2026-12-09T08:00:00.000Z" });
  const r = applyChange({ task: done, change: { kind: "status", status: "Done", comment: "inca o data" }, source: SOURCE, now: NOW });
  assert.deepEqual(r, { ok: true, unchanged: true });
});

test("status: refused on a cancelled task, by status or by marker", () => {
  const byStatus = applyChange({ task: task({ status: "Anulat" }), change: { kind: "status", status: "Done" }, source: SOURCE, now: NOW });
  assert.deepEqual(byStatus, { ok: false, reason: "task_cancelled" });
  const byTag = applyChange({ task: task({ tags: ["arona-tasks", "anulat-client"] }), change: { kind: "status", status: "Done" }, source: SOURCE, now: NOW });
  assert.deepEqual(byTag, { ok: false, reason: "task_cancelled" });
});

test("status: Done is the only status a client can set", () => {
  for (const status of ["In Progress", "Review", "To Do", "Anulat", "done", "", undefined, 5]) {
    assert.deepEqual(applyChange({ task: task(), change: { kind: "status", status }, source: SOURCE, now: NOW }), { ok: false, reason: "invalid_status" }, String(status));
  }
});

test("a deleted task and an unknown kind are refused", () => {
  assert.deepEqual(applyChange({ task: task({ _deleted: true }), change: { kind: "comment", text: "x" }, source: SOURCE, now: NOW }), { ok: false, reason: "task_deleted" });
  assert.deepEqual(applyChange({ task: task(), change: { kind: "delete" }, source: SOURCE, now: NOW }), { ok: false, reason: "unknown_kind" });
});

function memoryStore({ changes = [], row = { data: task(), version: 4 }, conflictOnce = false } = {}) {
  const store = {
    pending: changes.slice(), row, done: [], rejected: [], failures: [], writes: [],
    async fetchPendingChanges(limit) { return store.pending.slice(0, limit); },
    async getTaskRow() { return store.row ? { data: store.row.data, version: store.row.version } : null; },
    async updateTask({ rowId, data, expectedVersion, updatedBy }) {
      if (conflictOnce) { conflictOnce = false; store.row.version += 1; return null; }
      if (expectedVersion !== store.row.version) return null;
      store.row = { data, version: expectedVersion + 1 };
      store.writes.push({ rowId, updatedBy, version: store.row.version });
      return store.row.version;
    },
    blobs: {}, blobWrites: [],
    async getBlobRow(id) { return store.blobs[id] ? { data: store.blobs[id].data, version: store.blobs[id].version } : null; },
    async updateBlob({ id, data, expectedVersion, updatedBy }) {
      const current = store.blobs[id] ? store.blobs[id].version : 0;
      if (expectedVersion !== current) return null;
      store.blobs[id] = { data, version: current + 1 };
      store.blobWrites.push({ id, updatedBy, version: current + 1 });
      return current + 1;
    },
    async markChangeDone(seq) { store.done.push(seq); store.pending = store.pending.filter((c) => c.seq !== seq); },
    async markChangeRejected(seq, reason) { store.rejected.push({ seq, reason }); store.pending = store.pending.filter((c) => c.seq !== seq); },
    async recordChangeFailure(seq, message) { store.failures.push({ seq, message }); },
  };
  return store;
}
const change = (seq, body, overrides = {}) => Object.assign({ seq, task_id: "ext0123456789abcdef0123", source: "arona", display_name: "Arona", change: body }, overrides);

test("process: applies a change on top of the current version and announces it", async () => {
  const store = memoryStore({ changes: [change(1, { kind: "update", priority: "Urgent" })] });
  const events = [];
  const summary = await processPendingChanges({ store, broadcast: (e) => events.push(e), now: () => NOW });
  assert.deepEqual(summary, { applied: 1, rejected: 0, failed: 0 });
  assert.deepEqual(store.writes, [{ rowId: "task_ext0123456789abcdef0123", updatedBy: "ext:arona", version: 5 }]);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "task_change");
  assert.equal(events[0].version, 5);
  assert.equal(events[0].data.priority, "Urgent");
  assert.equal(events[0].by, "ext:arona");
  assert.deepEqual(store.done, [1]);
});

test("process: two changes to the same task both land, in order", async () => {
  const store = memoryStore({ changes: [change(1, { kind: "update", priority: "Urgent" }), change(2, { kind: "comment", text: "x" })] });
  await processPendingChanges({ store, broadcast: () => {}, now: () => NOW });
  assert.equal(store.row.version, 6);
  assert.equal(store.row.data.priority, "Urgent");
  assert.equal(store.row.data.comments.length, 2);
});

test("process: when someone else saved the task in between, the change stays queued for the next pass", async () => {
  const store = memoryStore({ changes: [change(1, { kind: "update", priority: "Urgent" })], conflictOnce: true });
  const summary = await processPendingChanges({ store, broadcast: () => {}, now: () => NOW });
  assert.deepEqual(summary, { applied: 0, rejected: 0, failed: 1 });
  assert.equal(store.failures.length, 1);
  assert.equal(store.done.length, 0);
  const second = await processPendingChanges({ store, broadcast: () => {}, now: () => NOW });
  assert.equal(second.applied, 1);
});

test("process: a missing task or an invalid change is rejected and never retried", async () => {
  const gone = memoryStore({ changes: [change(1, { kind: "comment", text: "x" })], row: null });
  await processPendingChanges({ store: gone, broadcast: () => {}, now: () => NOW });
  assert.deepEqual(gone.rejected, [{ seq: 1, reason: "task_not_found" }]);
  const bad = memoryStore({ changes: [change(2, { kind: "update", priority: "Critical" })] });
  await processPendingChanges({ store: bad, broadcast: () => {}, now: () => NOW });
  assert.deepEqual(bad.rejected, [{ seq: 2, reason: "invalid_priority" }]);
  assert.equal(bad.writes.length, 0);
});

test("process: an edit that arrives after pickup is refused and the task is left exactly as it was", async () => {
  const store = memoryStore({ changes: [change(1, { kind: "update", title: "Banner nou", description: "Text nou", deadline: "2027-02-01" })] });
  const events = [];
  const summary = await processPendingChanges({ store, broadcast: (e) => events.push(e), now: () => NOW });
  assert.deepEqual(summary, { applied: 0, rejected: 1, failed: 0 });
  assert.deepEqual(store.rejected, [{ seq: 1, reason: "task_not_editable" }]);
  assert.deepEqual(store.writes, []);
  assert.deepEqual(events, []);
  assert.deepEqual(store.row.data, task());
});

test("stopTimer: adds the running time, capped at 8 hours, and leaves stopped timers alone", () => {
  const id = "ext0123456789abcdef0123";
  const running = { [id]: { running: true, total: 100, startedAt: "2026-12-11T08:50:00.000Z" }, other: { running: true, total: 5, startedAt: "2026-12-11T08:00:00.000Z" } };
  assert.deepEqual(stopTimer(running, id, NOW), { [id]: { running: false, total: 700, startedAt: null }, other: running.other });
  const abandoned = { [id]: { running: true, total: 0, startedAt: "2026-12-01T08:00:00.000Z" } };
  assert.equal(stopTimer(abandoned, id, NOW)[id].total, 28800);
  assert.equal(stopTimer({ [id]: { running: false, total: 9, startedAt: null } }, id, NOW), null);
  assert.equal(stopTimer({}, id, NOW), null);
  assert.equal(stopTimer(null, id, NOW), null);
});

test("process: a cancel stops the task timer and records the status move, like a move made in the application", async () => {
  const id = "ext0123456789abcdef0123";
  const store = memoryStore({ changes: [change(1, { kind: "cancel", reason: "gata" })] });
  store.blobs.timers = { data: { [id]: { running: true, total: 10, startedAt: "2026-12-11T08:59:00.000Z" } }, version: 7 };
  store.blobs.statusHistory = { data: { [id]: [{ status: "In Progress", at: "2026-12-10T10:00:00.000Z" }] }, version: 3 };
  const events = [];
  const summary = await processPendingChanges({ store, broadcast: (e) => events.push(e), now: () => NOW });
  assert.deepEqual(summary, { applied: 1, rejected: 0, failed: 0 });
  assert.equal(store.row.data.status, "Anulat");
  assert.deepEqual(store.blobs.timers.data[id], { running: false, total: 70, startedAt: null });
  assert.deepEqual(store.blobs.statusHistory.data[id][1], { status: "Anulat", at: NOW.toISOString() });
  assert.deepEqual(events.map((e) => e.type + ":" + (e.type === "blob_change" ? e.id : e.data.status)), ["task_change:Anulat", "blob_change:timers", "blob_change:statusHistory"]);
  assert.deepEqual(events[1].version, 8);
  assert.deepEqual(store.done, [1]);
});

test("process: a client Done stops the task timer and records the status move, like a move made in the application", async () => {
  const id = "ext0123456789abcdef0123";
  const store = memoryStore({ changes: [change(1, { kind: "status", status: "Done", comment: "rezolvat" })] });
  store.blobs.timers = { data: { [id]: { running: true, total: 10, startedAt: "2026-12-11T08:59:00.000Z" } }, version: 7 };
  store.blobs.statusHistory = { data: { [id]: [{ status: "In Progress", at: "2026-12-10T10:00:00.000Z" }] }, version: 3 };
  const events = [];
  const summary = await processPendingChanges({ store, broadcast: (e) => events.push(e), now: () => NOW });
  assert.deepEqual(summary, { applied: 1, rejected: 0, failed: 0 });
  assert.equal(store.row.data.status, "Done");
  assert.deepEqual(store.writes, [{ rowId: "task_" + id, updatedBy: "ext:arona", version: 5 }]);
  assert.deepEqual(store.blobs.timers.data[id], { running: false, total: 70, startedAt: null });
  assert.deepEqual(store.blobs.statusHistory.data[id][1], { status: "Done", at: NOW.toISOString() });
  assert.deepEqual(events.map((e) => e.type + ":" + (e.type === "blob_change" ? e.id : e.data.status)), ["task_change:Done", "blob_change:timers", "blob_change:statusHistory"]);
  assert.deepEqual(store.done, [1]);
});

test("process: a client Done on a task that is already Done is answered as applied and writes nothing", async () => {
  const done = task({ status: "Done", updatedAt: "2026-12-09T08:00:00.000Z" });
  const store = memoryStore({ changes: [change(1, { kind: "status", status: "Done", comment: "inca o data" })], row: { data: done, version: 4 } });
  const events = [];
  const summary = await processPendingChanges({ store, broadcast: (e) => events.push(e), now: () => NOW });
  assert.deepEqual(summary, { applied: 1, rejected: 0, failed: 0 });
  assert.deepEqual(store.done, [1]);
  assert.deepEqual(store.writes, []);
  assert.deepEqual(store.blobWrites, []);
  assert.deepEqual(events, []);
  assert.deepEqual(store.row, { data: done, version: 4 }, "the day the task was finished stays the same in the reports");
});

test("process: a change that does not move the status leaves timers and history alone", async () => {
  const store = memoryStore({ changes: [change(1, { kind: "comment", text: "x" })] });
  store.blobs.timers = { data: { ext0123456789abcdef0123: { running: true, total: 10, startedAt: "2026-12-11T08:59:00.000Z" } }, version: 7 };
  await processPendingChanges({ store, broadcast: () => {}, now: () => NOW });
  assert.equal(store.blobWrites.length, 0);
});

test("process: a failure while stopping the timer does not undo or repeat the cancel", async () => {
  const store = memoryStore({ changes: [change(1, { kind: "cancel", reason: "" })] });
  store.getBlobRow = async () => { throw new Error("database down"); };
  const logged = [];
  const summary = await processPendingChanges({ store, broadcast: () => {}, now: () => NOW, log: (m) => logged.push(m) });
  assert.deepEqual(summary, { applied: 1, rejected: 0, failed: 0 });
  assert.deepEqual(store.done, [1]);
  assert.equal(logged.length, 1);
});
