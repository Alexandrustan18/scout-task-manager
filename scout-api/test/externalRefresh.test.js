import { test } from "node:test";
import assert from "node:assert/strict";
import { withMissingFields, refreshCopies } from "../src/externalRefresh.js";

const NOW = new Date("2026-12-18T09:00:00.000Z");
// A copy as it was written before subtasks and delivered links were read: every older field, none of the new ones.
const OLD = {
  id: "ext0123456789abcdef0123", external_id: "W-1", title: "Arona tasks: Banner", status: "Done", assignee: "Mara vechi", deadline: "2026-12-15",
  priority: "High", shop: "Zafra", task_type: "Banner", links: ["https://a.example/brief"], comments: [], cancelled: false, approved: true, deleted: false,
  created_at: "2026-12-10T10:00:00.000Z", updated_at: "2026-12-12T15:00:00.000Z", picked_up_at: "2026-12-11T08:00:00.000Z", finished_at: "2026-12-12T15:00:00.000Z",
};

function memoryStore(copies) {
  const store = {
    copies, saved: [],
    async listCopies() { return store.copies; },
    async teamNames() { return { mara: "Mara" }; },
    async saveCopy(taskId, state, rowVersion) { store.saved.push({ taskId, state, rowVersion }); return true; },
  };
  return store;
}
const copy = (overrides = {}) => Object.assign({
  task_id: OLD.id, source: "arona", external_id: "W-1", display_name: "Arona", expose_comments: true, sent_links: ["https://a.example/brief"],
  row_version: 3, state: OLD,
  data: { id: OLD.id, title: "Arona tasks: Banner", status: "Done", assignee: "mara", links: ["https://a.example/brief", "https://drive.example/livrare"],
    subtasks: [{ id: "p1", text: "Poza 1", done: true }], updatedAt: "2026-12-12T15:00:00.000Z" },
}, overrides);

test("a copy gets only the fields it lacks; what it already holds stays as it was", () => {
  const fresh = { status: "In Progress", title: "Alt titlu", subtasks: [], delivered_links: ["https://x.example"], finished_at: null };
  assert.deepEqual(withMissingFields(OLD, fresh), Object.assign({}, OLD, { subtasks: [], delivered_links: ["https://x.example"] }));
  assert.equal(withMissingFields(Object.assign({}, OLD, { subtasks: [], delivered_links: [] }), fresh), null, "nothing missing: nothing to save");
});

test("refresh: fills the new fields from the task as it is now and keeps the work times", async () => {
  const store = memoryStore([copy()]);
  const summary = await refreshCopies({ store, now: () => NOW });
  assert.deepEqual(summary, { checked: 1, updated: 1, current: 0, skipped: 0 });
  assert.equal(store.saved[0].rowVersion, 3);
  assert.deepEqual(store.saved[0].state, Object.assign({}, OLD, {
    subtasks: [{ id: "p1", text: "Poza 1", done: true, shop: null, sku: [], cpa_max: null, target: null, target_unit: null }],
    delivered_links: ["https://drive.example/livrare"],
  }));
});

test("refresh: a copy that already has the fields is left alone, and a copy without its task gets empty lists", async () => {
  const done = copy({ task_id: "ext1", state: Object.assign({}, OLD, { subtasks: [], delivered_links: [] }) });
  const orphan = copy({ task_id: "ext2", data: null });
  const store = memoryStore([done, orphan]);
  const summary = await refreshCopies({ store, now: () => NOW });
  assert.deepEqual(summary, { checked: 2, updated: 1, current: 1, skipped: 0 });
  assert.deepEqual(store.saved.map((s) => s.taskId), ["ext2"]);
  assert.deepEqual(store.saved[0].state, Object.assign({}, OLD, { subtasks: [], delivered_links: [] }));
});

test("refresh: a copy that changed in the meantime is counted as skipped, not overwritten", async () => {
  const store = memoryStore([copy()]);
  store.saveCopy = async () => false;
  assert.deepEqual(await refreshCopies({ store, now: () => NOW }), { checked: 1, updated: 0, current: 0, skipped: 1 });
});
