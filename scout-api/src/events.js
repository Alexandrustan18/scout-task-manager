import { verifyToken } from "./auth.js";
import { pool } from "./db.js";

const RING_SIZE = 5000;
// Events whose JSON is longer than this are never kept in the ring.
const MAX_RETAINED_CHARS = 16 * 1024;

// The ring exists so a reconnecting client can catch up on what it missed.
// It must stay small: it used to keep the full JSON of every event, and a single
// statusHistory write is over 3 MB, so 5000 retained events grew the process past
// 1 GB and took the whole VM down. Entries now come in two shapes:
//   { id, event, dataStr }      small event, replayed as it was sent
//   { id, event, rowId, meta }  payload dropped; replay re-reads app_data[rowId]
// Every blob_change uses the second shape, so a replay sends each changed blob
// once, at its current version, however many times it changed.
const ring = new Array(RING_SIZE).fill(null);
let ringHead = 0;          // next write index, which is also the oldest entry once the ring is full
let ringChars = 0;         // total dataStr length held by the ring
let lastEventId = 0;
globalThis._scoutLastEventId = 0;

const clients = new Set(); // { res, tabId, username, pending }

function ringPush(entry) {
  const evicted = ring[ringHead];
  if (evicted && evicted.dataStr) ringChars -= evicted.dataStr.length;
  if (entry.dataStr) ringChars += entry.dataStr.length;
  ring[ringHead] = entry;
  ringHead = (ringHead + 1) % RING_SIZE;
}

function ringEntriesAfter(afterId) {
  // walk from oldest to newest
  const out = [];
  for (let i = 0; i < RING_SIZE; i++) {
    const idx = (ringHead + i) % RING_SIZE;
    const e = ring[idx];
    if (e && e.id > afterId) out.push(e);
  }
  return out;
}

function oldestRingId() {
  for (let i = 0; i < RING_SIZE; i++) {
    const e = ring[(ringHead + i) % RING_SIZE];
    if (e) return e.id;
  }
  return null;
}

function frame(id, event, dataStr) {
  return `id: ${id}\nevent: ${event}\ndata: ${dataStr}\n\n`;
}

export function broadcast(payload) {
  lastEventId += 1;
  globalThis._scoutLastEventId = lastEventId;
  const id = lastEventId;
  const dataStr = JSON.stringify({ ...payload, eventId: id });

  // blob_change carries the blob key in `id`; task_change carries its row in `rowId`.
  const rowId = payload.type === "blob_change" ? payload.id : payload.rowId;
  if (rowId && (payload.type === "blob_change" || dataStr.length > MAX_RETAINED_CHARS)) {
    const { data, version, ...meta } = payload;
    ringPush({ id, event: payload.type, rowId, meta });
  } else {
    ringPush({ id, event: payload.type, dataStr });
  }

  const line = frame(id, payload.type, dataStr);
  for (const c of clients) {
    if (c.pending) { c.pending.push(line); continue; } // still replaying, keep the order
    try { c.res.raw.write(line); } catch {}
  }
}

async function fetchRowsFromDb(rowIds) {
  const res = await pool.query(
    `SELECT id, data, version FROM app_data WHERE id = ANY($1::text[])`,
    [rowIds]
  );
  return new Map(res.rows.map((r) => [r.id, r]));
}

// Frames for everything after `afterId`, oldest first.
async function buildReplay(afterId, fetchRows) {
  const missed = ringEntriesAfter(afterId);
  const lastIndexOfRow = new Map();
  missed.forEach((e, i) => { if (e.rowId) lastIndexOfRow.set(e.rowId, i); });
  const rows = lastIndexOfRow.size > 0 ? await fetchRows([...lastIndexOfRow.keys()]) : new Map();

  const lines = [];
  missed.forEach((e, i) => {
    if (e.dataStr) { lines.push(frame(e.id, e.event, e.dataStr)); return; }
    if (lastIndexOfRow.get(e.rowId) !== i) return; // a later change to the same row covers this one
    const row = rows.get(e.rowId);
    if (!row) return;                              // row no longer exists
    lines.push(frame(e.id, e.event, JSON.stringify({ ...e.meta, data: row.data, version: row.version, eventId: e.id })));
  });
  return lines;
}

export function registerEventsRoutes(app, { fetchRows = fetchRowsFromDb } = {}) {
  app.get("/api/events", async (req, reply) => {
    // Auth via query (?token=) OR header (EventSource can't set headers)
    const token = req.query.token || (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : null);
    if (!token) return reply.code(401).send({ error: "no_token" });
    let payload;
    try { payload = await verifyToken(token); } catch { return reply.code(401).send({ error: "invalid_token" }); }
    const tabId = req.query.tab || "no-tab";
    const username = payload.sub;

    // Manually attach CORS headers — reply.raw bypasses the Fastify CORS plugin.
    const origin = req.headers.origin || "";
    const allowedOrigins = ["https://work-heyads.ro", "http://localhost:5173", "http://localhost:4173"];
    const corsOrigin = allowedOrigins.includes(origin) ? origin : allowedOrigins[0];
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-store",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Credentials": "true",
      "Vary": "Origin",
    });

    // Register before replaying: the replay reads the database, and anything broadcast
    // meanwhile is held in `pending` and sent right after it.
    const client = { res: reply, tabId, username, pending: [] };
    clients.add(client);

    // Heartbeat ping every 25s to keep proxies happy
    const ping = setInterval(() => {
      try { reply.raw.write(`: ping\n\n`); } catch {}
    }, 25000);

    const cleanup = () => {
      clearInterval(ping);
      clients.delete(client);
    };
    req.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);

    const lastIdHeader = parseInt(req.headers["last-event-id"] || "0", 10) || 0;
    try {
      if (lastIdHeader > 0) {
        const oldest = oldestRingId();
        if (oldest !== null && oldest > lastIdHeader + 1) {
          // events between the client's position and the ring are gone → full resync
          reply.raw.write(frame(lastEventId, "full_resync", "{}"));
        } else {
          for (const line of await buildReplay(lastIdHeader, fetchRows)) reply.raw.write(line);
        }
      } else {
        reply.raw.write(frame(lastEventId, "hello", JSON.stringify({ lastEventId, serverTime: new Date().toISOString() })));
      }
    } catch (err) {
      // End the stream without sending any event: the browser's EventSource
      // reconnects with the same Last-Event-ID and the replay is tried again.
      req.log.error({ err }, "sse replay failed");
      reply.raw.end();
      return reply;
    }

    for (const line of client.pending) reply.raw.write(line);
    client.pending = null;

    // Fastify needs us to "hijack" the response so it doesn't try to send any reply itself
    return reply;
  });
}

export function sseStats() {
  return { clients: clients.size, lastEventId, ringKb: Math.round(ringChars / 1024) };
}
