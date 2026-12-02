// SSE event stream: ring retention and reconnect replay.
// Run with: npm test   (needs --expose-gc for the memory test)
process.env.JWT_SECRET = "test-secret";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import Fastify from "fastify";

const { registerEventsRoutes, broadcast, sseStats } = await import("../src/events.js");
const { signToken } = await import("../src/auth.js");

const RING_SIZE = 5000;

// Stand-in for app_data: rowId -> { data, version }
const db = new Map();
let fetchDelayMs = 0;
let fetchFails = false;
async function fetchRows(ids) {
  if (fetchDelayMs) await new Promise((r) => setTimeout(r, fetchDelayMs));
  if (fetchFails) throw new Error("db down");
  const out = new Map();
  for (const id of ids) if (db.has(id)) out.set(id, db.get(id));
  return out;
}

let app, port, token;

before(async () => {
  app = Fastify();
  registerEventsRoutes(app, { fetchRows });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = app.server.address().port;
  token = await signToken({ username: "tester", role: "admin" });
});

after(async () => {
  await app.close();
});

function parseFrames(text) {
  const frames = [];
  // Only complete frames: a chunk can end in the middle of one.
  const complete = text.slice(0, text.lastIndexOf("\n\n") + 2);
  for (const block of complete.split("\n\n")) {
    const frame = {};
    for (const line of block.split("\n")) {
      if (line.startsWith("id: ")) frame.id = Number(line.slice(4));
      else if (line.startsWith("event: ")) frame.event = line.slice(7);
      else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
    }
    if (frame.event) frames.push(frame);
  }
  return frames;
}

// Opens the stream and resolves with the frames received once `count` frames have
// arrived, the server ends the stream, or the timeout passes.
function openStream({ lastEventId, tab = "tab-test", count = Infinity, timeoutMs = 400, onOpen } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (lastEventId !== undefined) headers["Last-Event-ID"] = String(lastEventId);
    let text = "";
    let scanned = 0;
    let received = 0;
    let done = false;
    const finish = (endedByServer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve({ frames: parseFrames(text), endedByServer });
    };
    // The server sends its headers with the first frame, so an idle stream never
    // reaches the response callback: the timer has to start with the request.
    const timer = setTimeout(() => finish(false), timeoutMs);
    const req = http.get(
      { host: "127.0.0.1", port, path: `/api/events?tab=${tab}&token=${token}`, headers },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
          for (let i; (i = text.indexOf("\n\n", scanned)) !== -1; scanned = i + 2) received += 1;
          if (received >= count) finish(false);
        });
        res.on("end", () => finish(true));
        res.on("error", () => finish(true));
      }
    );
    req.on("error", (err) => { if (!done) reject(err); });
    if (onOpen) onOpen();
  });
}

// The server notices a closed stream one event-loop turn later; until then it
// would still write (and buffer) broadcasts for it.
async function waitForNoClients() {
  for (let i = 0; i < 100 && sseStats().clients > 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sseStats().clients, 0);
}

function blobChange(key, data, version, tabId = "tab-other") {
  db.set(key, { data, version });
  broadcast({ type: "blob_change", id: key, data, version, by: "someone", tabId });
}

function taskChange(taskId, data, version) {
  const rowId = "task_" + taskId;
  db.set(rowId, { data, version });
  broadcast({ type: "task_change", rowId, id: taskId, data, version, by: "someone", tabId: "tab-other" });
}

test("a fresh connection gets hello, then live events with full data", async () => {
  const result = await openStream({
    count: 2,
    onOpen: () => setTimeout(() => blobChange("timers", { t1: { running: true } }, 1), 30),
  });
  assert.equal(result.frames[0].event, "hello");
  assert.equal(result.frames[1].event, "blob_change");
  assert.deepEqual(result.frames[1].data.data, { t1: { running: true } });
  assert.equal(result.frames[1].data.id, "timers");
  assert.equal(result.frames[1].data.version, 1);
  assert.equal(result.frames[1].data.eventId, result.frames[1].id);
});

test("the ring does not keep blob payloads in memory", async () => {
  assert.ok(global.gc, "run with --expose-gc");
  await waitForNoClients();
  global.gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 1; i <= 300; i++) {
    // ~1 MB per event, like a statusHistory write
    blobChange("statusHistory", { filler: String(i).padStart(8, "0").repeat(125000) }, i);
  }
  global.gc();
  const grownMb = (process.memoryUsage().heapUsed - before) / 1048576;
  assert.ok(grownMb < 30, `heap grew ${grownMb.toFixed(0)} MB after 300 blob events of 1 MB`);
});

test("reconnect replays each changed blob once, with its current data", async () => {
  const startId = sseStats().lastEventId;
  blobChange("statusHistory", { n: "a" }, 301);
  blobChange("statusHistory", { n: "b" }, 302);
  taskChange("t1", { id: "t1", title: "one" }, 1);
  blobChange("timers", { n: "x" }, 2);
  blobChange("statusHistory", { n: "c" }, 303, "tab-writer");
  taskChange("t2", { id: "t2", title: "two" }, 1);
  blobChange("timers", { n: "y" }, 3);

  const { frames } = await openStream({ lastEventId: startId, count: 4 });
  assert.deepEqual(frames.map((f) => [f.event, f.id - startId]), [
    ["task_change", 3],
    ["blob_change", 5],
    ["task_change", 6],
    ["blob_change", 7],
  ]);
  assert.deepEqual(frames[0].data.data, { id: "t1", title: "one" });
  assert.equal(frames[1].data.id, "statusHistory");
  assert.deepEqual(frames[1].data.data, { n: "c" });
  assert.equal(frames[1].data.version, 303);
  assert.equal(frames[1].data.tabId, "tab-writer");
  assert.equal(frames[1].data.eventId, frames[1].id);
  assert.equal(frames[3].data.id, "timers");
  assert.deepEqual(frames[3].data.data, { n: "y" });
  assert.equal(frames[3].data.version, 3);
});

test("a large task event is not kept either and replays from the database", async () => {
  const startId = sseStats().lastEventId;
  taskChange("big", { id: "big", notes: "old ".repeat(20000) }, 1);
  db.set("task_big", { data: { id: "big", notes: "current" }, version: 2 });

  const { frames } = await openStream({ lastEventId: startId, count: 1 });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, "task_change");
  assert.equal(frames[0].data.rowId, "task_big");
  assert.deepEqual(frames[0].data.data, { id: "big", notes: "current" });
  assert.equal(frames[0].data.version, 2);
  assert.ok(sseStats().ringKb < 1024, `ring holds ${sseStats().ringKb} KB`);
});

test("events broadcast while the replay reads the database arrive after it", async () => {
  const startId = sseStats().lastEventId;
  blobChange("timers", { n: "before" }, 10);
  fetchDelayMs = 80;
  try {
    const { frames } = await openStream({
      lastEventId: startId,
      count: 2,
      onOpen: () => setTimeout(() => taskChange("t3", { id: "t3" }, 1), 20),
    });
    assert.deepEqual(frames.map((f) => [f.event, f.id - startId]), [
      ["blob_change", 1],
      ["task_change", 2],
    ]);
  } finally {
    fetchDelayMs = 0;
  }
});

test("if the replay cannot read the database the stream is closed so the browser retries", async () => {
  const startId = sseStats().lastEventId;
  blobChange("timers", { n: "z" }, 11);
  fetchFails = true;
  try {
    const result = await openStream({ lastEventId: startId, timeoutMs: 1000 });
    assert.equal(result.endedByServer, true);
    assert.deepEqual(result.frames, []);
  } finally {
    fetchFails = false;
  }
  await waitForNoClients();
});

test("a client further behind than the ring gets full_resync, one at the edge gets a replay", async () => {
  const startId = sseStats().lastEventId;
  for (let i = 1; i <= RING_SIZE; i++) broadcast({ type: "task_change", rowId: "task_s", id: "s", data: { id: "s", i }, version: i, by: "someone", tabId: "tab-other" });

  // Event `startId` has been pushed out, so a client that last saw startId - 1 has a hole.
  const behind = await openStream({ lastEventId: startId - 1, count: 1 });
  assert.deepEqual(behind.frames.map((f) => f.event), ["full_resync"]);
  assert.equal(behind.frames[0].id, startId + RING_SIZE);

  const edge = await openStream({ lastEventId: startId, count: RING_SIZE, timeoutMs: 3000 });
  assert.equal(edge.frames.length, RING_SIZE);
  assert.equal(edge.frames[0].id, startId + 1);
  assert.equal(edge.frames.at(-1).id, startId + RING_SIZE);
  assert.ok(edge.frames.every((f) => f.event === "task_change"));
});

test("a client that is already up to date gets nothing on reconnect", async () => {
  const { frames } = await openStream({ lastEventId: sseStats().lastEventId, timeoutMs: 150 });
  assert.deepEqual(frames, []);
});
