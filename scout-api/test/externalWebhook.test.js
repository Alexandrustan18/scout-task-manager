import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { signBody, isPublicAddress, checkWebhookUrl, deliverPendingEvents, pinnedLookup } from "../src/externalWebhook.js";

const NOW = new Date("2026-12-11T09:00:00.000Z");

test("signature is the HMAC-SHA256 of 'timestamp.body', hex, with a sha256= prefix", () => {
  const body = '{"event":"task.status_changed"}';
  assert.equal(signBody("s3cret", "1796979600", body), "sha256=" + createHmac("sha256", "s3cret").update("1796979600." + body).digest("hex"));
  assert.notEqual(signBody("s3cret", "1796979601", body), signBody("s3cret", "1796979600", body), "another send time gives another signature");
});

test("only public addresses are allowed as webhook targets", () => {
  for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of [
    "127.0.0.1", "10.132.0.2", "172.18.0.4", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1",
    "::1", "fe80::1", "fc00::1", "fd12::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "not-an-ip", "",
  ]) assert.equal(isPublicAddress(ip), false, ip);
});

test("a webhook URL must be https, without credentials, and resolve only to public addresses", async () => {
  const resolve = async (host) => ({ "hooks.example.com": ["93.184.216.34"], "inside.example.com": ["93.184.216.34", "10.132.0.2"], "meta.example.com": ["169.254.169.254"] }[host] || []);
  assert.deepEqual(await checkWebhookUrl("https://hooks.example.com/heyads", resolve), { ok: true, address: "93.184.216.34" });
  assert.deepEqual(await checkWebhookUrl("https://8.8.8.8/x", resolve), { ok: true, address: "8.8.8.8" });
  for (const [url, reason] of [
    ["http://hooks.example.com/x", "not_https"],
    ["https://user:pw@hooks.example.com/x", "has_credentials"],
    ["https://inside.example.com/x", "private_address"],
    ["https://meta.example.com/x", "private_address"],
    ["https://10.132.0.2/x", "private_address"],
    ["https://unknown.example.com/x", "unresolved"],
    ["nu e url", "invalid_url"],
  ]) assert.deepEqual(await checkWebhookUrl(url, resolve), { ok: false, reason }, url);
});

// The reader's copy of the task, as GET /external/v1/tasks/{ref} returns it.
const STATE = { id: "ext0123456789abcdef0123", external_id: "W-2580", title: "Arona tasks: [W-2580] Banner", status: "In Progress", assignee: "Mara", links: ["https://example.com/livrare.zip"], comments: [] };

function event(overrides = {}) {
  return Object.assign({
    state: STATE,
    id: 11, task_id: "ext0123456789abcdef0123", external_id: "W-2580", from_status: "To Do", to_status: "In Progress",
    at: "2026-12-11T08:59:00.000Z", attempts: 0, webhook_url: "https://hooks.example.com/heyads", webhook_secret: "s3cret",
  }, overrides);
}
function memoryStore(events) {
  const store = {
    events, delivered: [], retries: [],
    async fetchUndelivered(limit) { return store.events.slice(0, limit); },
    async markDelivered(id) { store.delivered.push(id); },
    async markRetry(id, error, nextAt) { store.retries.push({ id, error, nextAt: nextAt.toISOString() }); },
  };
  return store;
}
const resolve = async () => ["93.184.216.34"];

test("delivers a status change as a signed JSON POST and marks it delivered", async () => {
  const store = memoryStore([event()]);
  const sent = [];
  const summary = await deliverPendingEvents({ store, resolve, now: () => NOW, send: async (req) => { sent.push(req); return { status: 204 }; } });
  assert.deepEqual(summary, { delivered: 1, failed: 0 });
  assert.equal(sent[0].url, "https://hooks.example.com/heyads");
  assert.equal(sent[0].address, "93.184.216.34", "the sender is told which checked address to connect to");
  assert.deepEqual(JSON.parse(sent[0].body), {
    event: "task.status_changed", event_id: 11, id: "ext0123456789abcdef0123", external_id: "W-2580",
    status: "In Progress", previous_status: "To Do", at: "2026-12-11T08:59:00.000Z",
    task: STATE,
  });
  assert.equal(sent[0].headers["Content-Type"], "application/json");
  const sentAt = String(Math.floor(NOW.getTime() / 1000));
  assert.equal(sent[0].headers["X-HeyAds-Timestamp"], sentAt, "send time in whole seconds");
  assert.equal(sent[0].headers["X-HeyAds-Signature"], signBody("s3cret", sentAt, sent[0].body));
  assert.deepEqual(store.delivered, [11]);
});

test("a failed delivery is retried later, with a growing delay and a short reason", async () => {
  const store = memoryStore([event({ id: 1 }), event({ id: 2, attempts: 3 }), event({ id: 3 })]);
  const answers = [{ status: 500 }, new Error("connect ECONNREFUSED 93.184.216.34:443"), { status: 302 }];
  const summary = await deliverPendingEvents({ store, resolve, now: () => NOW, send: async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; } });
  assert.deepEqual(summary, { delivered: 0, failed: 3 });
  assert.deepEqual(store.retries.map((r) => r.error), ["http_500", "send_error", "http_302"]);
  const delay = (r) => (new Date(r.nextAt) - NOW) / 60000;
  assert.equal(delay(store.retries[0]), 1);
  assert.ok(delay(store.retries[1]) > delay(store.retries[0]));
  assert.equal(store.delivered.length, 0);
});

test("an unsafe webhook URL is never called", async () => {
  const store = memoryStore([event({ webhook_url: "https://10.132.0.2/x" }), event({ id: 12, webhook_url: "http://hooks.example.com/x" })]);
  let called = 0;
  await deliverPendingEvents({ store, resolve, now: () => NOW, send: async () => { called++; return { status: 200 }; } });
  assert.equal(called, 0);
  assert.deepEqual(store.retries.map((r) => r.error), ["private_address", "not_https"]);
});

test("without a secret the event is not sent", async () => {
  const store = memoryStore([event({ webhook_secret: null })]);
  let called = 0;
  await deliverPendingEvents({ store, resolve, now: () => NOW, send: async () => { called++; return { status: 200 }; } });
  assert.equal(called, 0);
  assert.deepEqual(store.retries.map((r) => r.error), ["no_secret"]);
});

test("the connection goes to the address that was checked, whatever the name resolves to later", async () => {
  const lookup = pinnedLookup("93.184.216.34");
  const one = await new Promise((done) => lookup("hooks.example.com", {}, (err, address, family) => done({ err, address, family })));
  assert.deepEqual(one, { err: null, address: "93.184.216.34", family: 4 });
  const all = await new Promise((done) => lookup("anything.else", { all: true }, (err, list) => done({ err, list })));
  assert.deepEqual(all, { err: null, list: [{ address: "93.184.216.34", family: 4 }] });
  const six = await new Promise((done) => pinnedLookup("2606:4700:4700::1111")("x", (err, address, family) => done({ address, family })));
  assert.deepEqual(six, { address: "2606:4700:4700::1111", family: 6 });
});

test("a retry is signed with its own send time, not the time of the status change", async () => {
  const store = memoryStore([event({ attempts: 3, at: "2026-12-10T08:00:00.000Z" })]);
  const sent = [];
  await deliverPendingEvents({ store, resolve, now: () => NOW, send: async (req) => { sent.push(req); return { status: 200 }; } });
  assert.equal(sent[0].headers["X-HeyAds-Timestamp"], String(Math.floor(NOW.getTime() / 1000)));
});

test("the message carries the task as the read route returns it, or null when there is no copy yet", async () => {
  const store = memoryStore([event({ id: 21 }), event({ id: 22, state: null })]);
  const sent = [];
  await deliverPendingEvents({ store, resolve, now: () => NOW, send: async (req) => { sent.push(JSON.parse(req.body)); return { status: 200 }; } });
  assert.deepEqual(sent[0].task, STATE);
  assert.equal(sent[1].task, null);
  assert.equal(Object.keys(sent[0]).pop(), "task", "added after the fields the receiver already knows");
});

test("a ticked point is sent as its own kind of message, with the point and the task", async () => {
  const subtask = { id: "p1", text: "Covorase", done: true, shop: "Ofertele zilei", sku: ["HA-0097"], cpa_max: 45, target: null, target_unit: null };
  const store = memoryStore([event({ id: 12, kind: "subtask", from_status: "", to_status: "In Progress", detail: { subtask } })]);
  const sent = [];
  const summary = await deliverPendingEvents({ store, resolve, now: () => NOW, send: async (req) => { sent.push(req); return { status: 200 }; } });
  assert.deepEqual(summary, { delivered: 1, failed: 0 });
  assert.deepEqual(JSON.parse(sent[0].body), {
    event: "task.subtask_changed", event_id: 12, id: "ext0123456789abcdef0123", external_id: "W-2580",
    status: "In Progress", at: "2026-12-11T08:59:00.000Z", subtask,
    task: STATE,
  });
  const sentAt = String(Math.floor(NOW.getTime() / 1000));
  assert.equal(sent[0].headers["X-HeyAds-Signature"], signBody("s3cret", sentAt, sent[0].body));
  assert.deepEqual(store.delivered, [12]);
});
