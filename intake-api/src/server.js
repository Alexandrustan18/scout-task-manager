import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { validateTaskInput } from "./validate.js";
import { createRateLimiter } from "./rateLimit.js";

const TASKS_PATH = "/external/v1/tasks";
const HEALTH_PATH = "/external/v1/health";
const BEARER_KEY = /^Bearer (hat_[A-Za-z0-9]{32,64})$/;

const DEFAULTS = {
  maxBodyBytes: 16 * 1024,
  ipLimit: 60, // requests per address per window
  ipWindowMs: 60_000,
  authFailLimit: 10, // failed keys per address per window
  authFailWindowMs: 10 * 60_000,
};

function defaultLog(entry) {
  console.log(JSON.stringify(entry));
}

function send(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }, headers));
  res.end(text);
}

// nginx sets X-Real-IP to the peer address and overwrites anything the caller sent.
function clientIp(req) {
  const header = req.headers["x-real-ip"];
  if (typeof header === "string" && net.isIP(header)) return header;
  return req.socket.remoteAddress || "unknown";
}

// Resolves with the body text, or null when it is over the limit. An oversized
// body is discarded while it arrives; far past the limit the socket is dropped.
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        if (total > maxBytes * 64) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
    req.on("close", () => { if (!req.complete) reject(new Error("request aborted")); });
  });
}

/**
 * The public HTTP surface. It only filters and forwards: `submit` is the single
 * database call, and the key is checked there, not here.
 */
export function createApp({ submit, config = {}, log = defaultLog, now = Date.now }) {
  const cfg = Object.assign({}, DEFAULTS, config);
  const ipLimiter = createRateLimiter({ limit: cfg.ipLimit, windowMs: cfg.ipWindowMs, now });
  const authFailLimiter = createRateLimiter({ limit: cfg.authFailLimit, windowMs: cfg.authFailWindowMs, now });

  async function handleCreate(req, res, ip, meta) {
    const blocked = authFailLimiter.peek(ip);
    if (!blocked.allowed) {
      return send(res, 429, { error: "too_many_requests" }, { "Retry-After": String(blocked.retryAfterSec) });
    }
    const unauthorized = () => {
      authFailLimiter.hit(ip);
      return send(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
    };

    const match = BEARER_KEY.exec(req.headers.authorization || "");
    if (!match) return unauthorized();
    const keySha256 = createHash("sha256").update(match[1]).digest("hex");

    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) return send(res, 415, { error: "unsupported_media_type" });

    const text = await readBody(req, cfg.maxBodyBytes);
    if (text === null) return send(res, 413, { error: "payload_too_large" }, { Connection: "close" });

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return send(res, 400, { error: "invalid_json" });
    }

    const checked = validateTaskInput(body);
    if (!checked.ok) return send(res, 422, { error: "validation_failed", fields: checked.errors });

    let outcome;
    try {
      outcome = await submit({ keySha256, payload: checked.value, remoteIp: ip });
    } catch (err) {
      meta.result = "submit_error";
      meta.error = String((err && err.code) || (err && err.name) || "error");
      return send(res, 503, { error: "unavailable" });
    }

    meta.result = outcome && outcome.result;
    if (outcome && outcome.source) meta.source = outcome.source;
    switch (outcome && outcome.result) {
      case "accepted":
        return send(res, 201, { id: outcome.task_id, status: "accepted" });
      case "invalid_key":
        return unauthorized();
      case "quota_exceeded":
        return send(res, 429, { error: "quota_exceeded" }, { "Retry-After": String(outcome.retry_after || 60) });
      case "invalid_payload":
        return send(res, 422, { error: "validation_failed", fields: [] });
      default:
        return send(res, 503, { error: "unavailable" });
    }
  }

  async function handle(req, res, meta) {
    const path = String(req.url || "").split("?")[0];
    const ip = clientIp(req);
    meta.ip = ip;
    meta.path = path.slice(0, 100);

    if (path === HEALTH_PATH) {
      if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
      meta.skipLog = true;
      return send(res, 200, { ok: true });
    }

    const limited = ipLimiter.hit(ip);
    if (!limited.allowed) {
      return send(res, 429, { error: "too_many_requests" }, { "Retry-After": String(limited.retryAfterSec) });
    }

    if (path !== TASKS_PATH) return send(res, 404, { error: "not_found" });
    if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
    return handleCreate(req, res, ip, meta);
  }

  const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
    const started = now();
    const meta = { method: req.method };
    handle(req, res, meta)
      .catch(() => {
        meta.result = "handler_error";
        if (!res.headersSent) send(res, 500, { error: "internal" });
        else res.destroy();
      })
      .finally(() => {
        if (meta.skipLog) return;
        log({
          t: new Date(started).toISOString(),
          ip: meta.ip,
          method: meta.method,
          path: meta.path,
          status: res.statusCode,
          result: meta.result,
          source: meta.source,
          error: meta.error,
          ms: now() - started,
        });
      });
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
