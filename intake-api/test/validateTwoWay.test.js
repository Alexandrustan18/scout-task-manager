import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateTaskInput, validateBatchInput, validateChangeInput, validateListQuery, isRef, STATUSES,
} from "../src/validate.js";

const fieldsOf = (r) => r.errors.map((e) => e.field);

test("a task may carry the caller's own reference, a shop and a task type", () => {
  const r = validateTaskInput({ title: "Banner", external_id: "W-2580", shop: " Grandia ", task_type: "Landing Page" });
  assert.equal(r.ok, true);
  assert.equal(r.externalId, "W-2580");
  assert.deepEqual(r.value, {
    title: "Banner", description: "", links: [], deadline: null, priority: "Normal", shop: "Grandia", task_type: "Landing Page",
  });
});

test("without them the task value is unchanged and the reference is null", () => {
  const r = validateTaskInput({ title: "Banner" });
  assert.equal(r.externalId, null);
  assert.deepEqual(Object.keys(r.value), ["title", "description", "links", "deadline", "priority"]);
});

test("a task may carry subtasks: a list of short one-line texts", () => {
  const r = validateTaskInput({ title: "27 de produse", subtasks: ["Set 4 covorase - OZ", "  Fata de masa - RB  "] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.subtasks, ["Set 4 covorase - OZ", "Fata de masa - RB"]);
  assert.deepEqual(validateTaskInput({ title: "x", subtasks: [] }).value.subtasks, []);
  assert.equal(validateTaskInput({ title: "x", subtasks: Array.from({ length: 50 }, (_, i) => "punct " + i) }).ok, true);
  assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", subtasks: "un text" })), ["subtasks"]);
  assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", subtasks: Array.from({ length: 51 }, () => "p") })), ["subtasks"]);
  assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", subtasks: ["ok", "", 5, "x".repeat(201), "doua\nranduri", "bun"] })),
    ["subtasks[1]", "subtasks[2]", "subtasks[3]", "subtasks[4]"]);
  assert.deepEqual(fieldsOf(validateBatchInput({ tasks: [{ title: "a" }, { title: "b", subtasks: [""] }] })), ["tasks[1].subtasks[0]"]);
});

test("rejects a malformed reference, shop or task type", () => {
  for (const external_id of ["", "are spatii", "x".repeat(65), 5, "a/b", "ă"]) {
    assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", external_id })), ["external_id"], String(external_id));
  }
  for (const shop of ["", "  ", "x".repeat(101), 5, "doua\nlinii"]) {
    assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", shop })), ["shop"]);
    assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", task_type: shop })), ["task_type"]);
  }
});

test("batch: keeps each reference inside its task and refuses a reference used twice", () => {
  const ok = validateBatchInput({ tasks: [{ title: "a", external_id: "W-1" }, { title: "b" }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.value[0].external_id, "W-1");
  assert.equal("external_id" in ok.value[1], false);
  const twice = validateBatchInput({ tasks: [{ title: "a", external_id: "W-1" }, { title: "b", external_id: "W-1" }] });
  assert.deepEqual(fieldsOf(twice), ["tasks[1].external_id"]);
});

test("isRef accepts task ids and caller references only", () => {
  for (const ok of ["ext0123456789abcdef0123", "W-2580", "a.b:c_d"]) assert.equal(isRef(ok), true, ok);
  for (const bad of ["", "a b", "a/b", "x".repeat(65), "..%2f", null, undefined]) assert.equal(isRef(bad), false, String(bad));
});

test("update: deadline and priority; at least one field; fields outside the list are refused", () => {
  assert.deepEqual(validateChangeInput("update", { deadline: "2027-02-01", priority: "Urgent" }).value,
    { kind: "update", deadline: "2027-02-01", priority: "Urgent" });
  assert.deepEqual(validateChangeInput("update", { priority: "Low" }).value, { kind: "update", priority: "Low" });
  assert.deepEqual(fieldsOf(validateChangeInput("update", {})), ["body"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { deadline: "maine" })), ["deadline"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { priority: "Low", status: "Done", assignee: "admin" })).sort(), ["assignee", "status"]);
});

test("update: title, description, links, shop and task type follow the rules of a new task", () => {
  const all = validateChangeInput("update", {
    title: "  Banner nou  ", description: "Text nou\nrand 2", links: ["https://arona.ro/brief"], shop: " Grandia ", task_type: "Landing Page",
  });
  assert.deepEqual(all.value, {
    kind: "update", title: "Banner nou", description: "Text nou\nrand 2", links: ["https://arona.ro/brief"], shop: "Grandia", task_type: "Landing Page",
  });
  assert.deepEqual(validateChangeInput("update", { description: "", links: [] }).value, { kind: "update", description: "", links: [] });
  assert.deepEqual(validateChangeInput("update", { title: "Doar titlu" }).value, { kind: "update", title: "Doar titlu" });
  assert.deepEqual(fieldsOf(validateChangeInput("update", { title: "   " })), ["title"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { title: "doua\nranduri" })), ["title"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { title: "x".repeat(201) })), ["title"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { description: "x".repeat(5001) })), ["description"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { links: ["ftp://arona.ro/x"] })), ["links[0]"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { links: "https://arona.ro" })), ["links"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { shop: "", task_type: 7 })).sort(), ["shop", "task_type"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { title: "Ok", external_id: "W-1" })), ["external_id"]);
});

test("update: subtasks follow the rules of a new task; an empty list clears them", () => {
  assert.deepEqual(validateChangeInput("update", { subtasks: [" Poza 1 ", "Poza 2"] }).value, { kind: "update", subtasks: ["Poza 1", "Poza 2"] });
  assert.deepEqual(validateChangeInput("update", { subtasks: [] }).value, { kind: "update", subtasks: [] });
  assert.deepEqual(fieldsOf(validateChangeInput("update", { subtasks: ["ok", ""] })), ["subtasks[1]"]);
  assert.deepEqual(fieldsOf(validateChangeInput("update", { subtasks: "text" })), ["subtasks"]);
});

test("comment: required text of at most 2000 characters", () => {
  assert.deepEqual(validateChangeInput("comment", { text: "  Va rog varianta rosie.\nMultumesc " }).value,
    { kind: "comment", text: "Va rog varianta rosie.\nMultumesc" });
  for (const text of [undefined, "", "   ", 5, "x".repeat(2001), "a\u0000b"]) {
    assert.deepEqual(fieldsOf(validateChangeInput("comment", { text })), ["text"]);
  }
  assert.deepEqual(fieldsOf(validateChangeInput("comment", { text: "x", userId: "admin" })), ["userId"]);
});

test("cancel and approve: optional short text, empty body allowed", () => {
  assert.deepEqual(validateChangeInput("cancel", {}).value, { kind: "cancel", reason: "" });
  assert.deepEqual(validateChangeInput("cancel", { reason: " Nu mai e nevoie " }).value, { kind: "cancel", reason: "Nu mai e nevoie" });
  assert.deepEqual(fieldsOf(validateChangeInput("cancel", { reason: "x".repeat(501) })), ["reason"]);
  assert.deepEqual(validateChangeInput("approve", {}).value, { kind: "approve", comment: "" });
  assert.deepEqual(validateChangeInput("approve", { comment: "Perfect" }).value, { kind: "approve", comment: "Perfect" });
  assert.deepEqual(fieldsOf(validateChangeInput("approve", { comment: 5 })), ["comment"]);
  assert.deepEqual(fieldsOf(validateChangeInput("approve", { status: "Done" })), ["status"]);
  assert.equal(validateChangeInput("cancel", []).ok, false);
});

test("status: Done closes the task and the comment is optional", () => {
  assert.deepEqual(validateChangeInput("status", { status: "Done" }).value, { kind: "status", status: "Done", comment: "" });
  assert.deepEqual(validateChangeInput("status", { status: "Done", comment: " Am verificat, e rezolvat " }).value,
    { kind: "status", status: "Done", comment: "Am verificat, e rezolvat" });
  for (const status of [undefined, "", "done", "in progress", "Review", "To Do", "Asteapta Arona", "Anulat", 5, null]) {
    assert.deepEqual(fieldsOf(validateChangeInput("status", { status })), ["status"], String(status));
  }
  assert.deepEqual(fieldsOf(validateChangeInput("status", {})), ["status"]);
  assert.deepEqual(fieldsOf(validateChangeInput("status", { status: "Done", comment: "x".repeat(2001) })), ["comment"]);
  assert.deepEqual(fieldsOf(validateChangeInput("status", { status: "Done", assignee: "admin" })), ["assignee"]);
});

test("status: In Progress reopens the task and the comment is required", () => {
  assert.deepEqual(validateChangeInput("status", { status: "In Progress", comment: " Reclama nu ruleaza " }).value,
    { kind: "status", status: "In Progress", comment: "Reclama nu ruleaza" });
  for (const comment of [undefined, "", "   ", 5, "x".repeat(2001)]) {
    assert.deepEqual(fieldsOf(validateChangeInput("status", { status: "In Progress", comment })), ["comment"], String(comment).slice(0, 10));
  }
});

test("subtask: closing a point takes no fields", () => {
  assert.deepEqual(validateChangeInput("subtask", {}).value, { kind: "subtask", done: true });
  assert.deepEqual(fieldsOf(validateChangeInput("subtask", { done: false })), ["done"]);
  assert.deepEqual(fieldsOf(validateChangeInput("subtask", { text: "alt text" })), ["text"]);
  assert.equal(validateChangeInput("subtask", []).ok, false);
});

test("a point may be a text or an object with its shop, SKUs, CPA limit and target", () => {
  const r = validateTaskInput({ title: "27 de produse", subtasks: [
    " Simplu ",
    { text: " Covorase ", shop: " Ofertele zilei ", sku: [" HA-0097 ", "HA-1177"], cpa_max: 45, target: 20, target_unit: " bucati pe zi " },
    { text: "Lampa", sku: "HA-0592", cpa_max: 60.5 },
    { text: "Doar text" },
  ] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.subtasks, [
    "Simplu",
    { text: "Covorase", shop: "Ofertele zilei", sku: ["HA-0097", "HA-1177"], cpa_max: 45, target: 20, target_unit: "bucati pe zi" },
    { text: "Lampa", sku: ["HA-0592"], cpa_max: 60.5 },
    { text: "Doar text" },
  ]);
  assert.deepEqual(validateChangeInput("update", { subtasks: [{ text: "Lampa", shop: "Zafra" }] }).value, { kind: "update", subtasks: [{ text: "Lampa", shop: "Zafra" }] });
});

test("a point with a field that breaks the rules is named by its position and field", () => {
  const cases = [
    [{ shop: "Zafra" }, "subtasks[0].text"], [{ text: "" }, "subtasks[0].text"], [{ text: "ok", shop: "" }, "subtasks[0].shop"], [{ text: "ok", shop: 5 }, "subtasks[0].shop"],
    [{ text: "ok", sku: [] }, "subtasks[0].sku"], [{ text: "ok", sku: ["doua\nranduri"] }, "subtasks[0].sku"], [{ text: "ok", sku: ["x".repeat(65)] }, "subtasks[0].sku"],
    [{ text: "ok", sku: Array.from({ length: 21 }, (_, i) => "S" + i) }, "subtasks[0].sku"], [{ text: "ok", sku: 7 }, "subtasks[0].sku"],
    [{ text: "ok", cpa_max: 0 }, "subtasks[0].cpa_max"], [{ text: "ok", cpa_max: "45" }, "subtasks[0].cpa_max"], [{ text: "ok", cpa_max: 1000001 }, "subtasks[0].cpa_max"],
    [{ text: "ok", target: 0 }, "subtasks[0].target"], [{ text: "ok", target: "20" }, "subtasks[0].target"],
    [{ text: "ok", target_unit: "bucati" }, "subtasks[0].target_unit"], [{ text: "ok", target: 5, target_unit: "" }, "subtasks[0].target_unit"],
    [{ text: "ok", altceva: 1 }, "subtasks[0].altceva"], [null, "subtasks[0]"], [5, "subtasks[0]"], [["x"], "subtasks[0]"],
  ];
  for (const [point, field] of cases) {
    assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", subtasks: [point] })), [field], JSON.stringify(point).slice(0, 50));
  }
  assert.deepEqual(fieldsOf(validateTaskInput({ title: "x", subtasks: ["bun", { text: "ok", shop: "", cpa_max: -1 }] })), ["subtasks[1].shop", "subtasks[1].cpa_max"]);
});

test("list query: optional status, updated_since, cursor and limit", () => {
  assert.deepEqual(validateListQuery(new URLSearchParams("")).value, { status: null, updatedSince: null, cursor: null, limit: 50 });
  const q = validateListQuery(new URLSearchParams("status=In+Progress&updated_since=2026-12-01T00:00:00Z&limit=10&cursor=20261210113028123456_ext0123456789abcdef0123"));
  assert.deepEqual(q.value, { status: "In Progress", updatedSince: "2026-12-01T00:00:00.000Z", cursor: "20261210113028123456_ext0123456789abcdef0123", limit: 10 });
  assert.deepEqual(fieldsOf(validateListQuery(new URLSearchParams("status=Gata"))), ["status"]);
  assert.deepEqual(fieldsOf(validateListQuery(new URLSearchParams("updated_since=ieri"))), ["updated_since"]);
  assert.deepEqual(fieldsOf(validateListQuery(new URLSearchParams("limit=0"))), ["limit"]);
  assert.deepEqual(fieldsOf(validateListQuery(new URLSearchParams("limit=101"))), ["limit"]);
  assert.deepEqual(fieldsOf(validateListQuery(new URLSearchParams("cursor=x"))), ["cursor"]);
  assert.deepEqual(fieldsOf(validateListQuery(new URLSearchParams("assignee=mara"))), ["assignee"]);
});

test("the waiting-for-client status is a known status and a valid list filter", () => {
  assert.equal(STATUSES.includes("Asteapta Arona"), true);
  const r = validateListQuery(new URLSearchParams({ status: "Asteapta Arona" }));
  assert.equal(r.ok, true);
  assert.equal(r.value.status, "Asteapta Arona");
});

test("Anulat is a status the client can read and filter by", () => {
  assert.deepEqual(STATUSES, ["To Do", "In Progress", "Asteapta Arona", "Review", "Done", "Anulat"]);
  assert.equal(validateListQuery(new URLSearchParams({ status: "Anulat" })).ok, true);
});
