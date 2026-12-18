import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import {
  validateTaskInput, validateBatchInput, validateChangeInput, validateListQuery, isRef, PRIORITIES, STATUSES,
} from "./validate.js";
import { createRateLimiter } from "./rateLimit.js";

const TASKS_PATH = "/external/v1/tasks";
const BATCH_PATH = "/external/v1/tasks/batch";
const OPTIONS_PATH = "/external/v1/options";
const HEALTH_PATH = "/external/v1/health";
// POST /tasks/{ref}/{action}: the action decides the kind of change, never the body.
const ACTIONS = { comments: "comment", cancel: "cancel", approve: "approve", status: "status" };
const BEARER_KEY = /^Bearer (hat_[A-Za-z0-9]{32,64})$/;

const DEFAULTS = {
  maxBodyBytes: 16 * 1024,
  maxBatchBodyBytes: 256 * 1024, // whole batch; each task is still capped in the database
  ipLimit: 60, // requests per address per window
  ipWindowMs: 60_000,
  authFailLimit: 10, // failed keys per address per window
  authFailWindowMs: 10 * 60_000,
  editWaitMs: 8_000, // how long an edit request waits to learn whether it was applied
  editPollMs: 250,
};

// The fields of an update that say what the task asks for. They may change only
// while the task waits in "To Do", so the caller is told what really happened.
const EDIT_FIELDS = ["title", "description", "links", "shop", "task_type", "subtasks"];
// The id of one point of a task, as the read route returns it.
const SUBTASK_ID = /^[A-Za-z0-9_-]{1,40}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
 * The public HTTP surface. It only filters and forwards: every route ends in
 * one database function call, and the key is checked there, not here. A caller
 * can reach only the tasks created with its own key.
 */
export function createApp({ submit, submitBatch, getTask, listTasks, listOptions, submitChange, changeOutcome, config = {}, log = defaultLog, now = Date.now }) {
  const cfg = Object.assign({}, DEFAULTS, config);
  const ipLimiter = createRateLimiter({ limit: cfg.ipLimit, windowMs: cfg.ipWindowMs, now });
  const authFailLimiter = createRateLimiter({ limit: cfg.authFailLimit, windowMs: cfg.authFailWindowMs, now });

  // Key format only; whether the key exists is decided by the database call.
  // Returns null when it has already answered.
  function authorize(req, res, ip) {
    const blocked = authFailLimiter.peek(ip);
    if (!blocked.allowed) {
      send(res, 429, { error: "too_many_requests" }, { "Retry-After": String(blocked.retryAfterSec) });
      return null;
    }
    const unauthorized = () => {
      authFailLimiter.hit(ip);
      send(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return null;
    };
    const match = BEARER_KEY.exec(req.headers.authorization || "");
    if (!match) return unauthorized();
    return { keySha256: createHash("sha256").update(match[1]).digest("hex"), unauthorized };
  }

  // Returns { body } or null when it has already answered. With allowEmpty a
  // request without any body counts as {}.
  async function readJson(req, res, maxBytes, { allowEmpty = false } = {}) {
    const declaredEmpty = req.headers["content-length"] === "0" ||
      (req.headers["content-length"] === undefined && req.headers["transfer-encoding"] === undefined);
    if (allowEmpty && declaredEmpty) return { body: {} };

    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      send(res, 415, { error: "unsupported_media_type" });
      return null;
    }
    const text = await readBody(req, maxBytes);
    if (text === null) {
      send(res, 413, { error: "payload_too_large" }, { Connection: "close" });
      return null;
    }
    try {
      return { body: JSON.parse(text) };
    } catch {
      send(res, 400, { error: "invalid_json" });
      return null;
    }
  }

  // Runs the single database call and maps its outcome to an HTTP answer.
  // `answers` holds the outcomes that are specific to the route.
  async function forward(res, meta, auth, call, answers) {
    let outcome;
    try {
      outcome = await call();
    } catch (err) {
      meta.result = "submit_error";
      meta.error = String((err && err.code) || (err && err.name) || "error");
      return send(res, 503, { error: "unavailable" });
    }

    const result = outcome && outcome.result;
    meta.result = result;
    if (outcome && outcome.source) meta.source = outcome.source;
    if (answers[result]) {
      const [status, body] = answers[result](outcome);
      return send(res, status, body);
    }
    switch (result) {
      case "invalid_key":
        return auth.unauthorized();
      case "quota_exceeded":
        return send(res, 429, { error: "quota_exceeded" }, { "Retry-After": String(outcome.retry_after || 60) });
      case "not_found":
        return send(res, 404, { error: "not_found" });
      case "task_change_limit":
        return send(res, 409, { error: "task_change_limit", max: outcome.max });
      case "task_cancelled":
        return send(res, 409, { error: "task_cancelled" });
      case "task_done":
        return send(res, 409, { error: "task_done" });
      case "task_not_editable":
        return send(res, 409, { error: "task_not_editable", status: String(outcome.status || "") });
      case "task_not_done":
        return send(res, 409, { error: "task_not_done", status: String(outcome.status || "") });
      case "batch_too_large":
        return send(res, 422, { error: "batch_too_large", max: outcome.max });
      case "invalid_option":
        return send(res, 422, {
          error: "validation_failed",
          fields: [{ field: String(outcome.field || ""), message: "not in your list; see /external/v1/options" }],
        });
      case "invalid_cursor":
        return send(res, 422, { error: "validation_failed", fields: [{ field: "cursor", message: "use next_cursor from the previous answer" }] });
      case "invalid_payload":
        return send(res, 422, { error: "validation_failed", fields: [] });
      default:
        return send(res, 503, { error: "unavailable" });
    }
  }

  const invalid = (res, errors) => send(res, 422, { error: "validation_failed", fields: errors });

  async function handleCreate(req, res, ip, meta) {
    const auth = authorize(req, res, ip);
    const json = auth && await readJson(req, res, cfg.maxBodyBytes);
    if (!json) return;
    const checked = validateTaskInput(json.body);
    if (!checked.ok) return invalid(res, checked.errors);
    return forward(
      res, meta, auth,
      () => submit({ keySha256: auth.keySha256, payload: checked.value, externalId: checked.externalId, remoteIp: ip }),
      {
        accepted: (o) => [201, { id: o.task_id, status: "accepted" }],
        // The reference was sent before: the first task stands, nothing new is created.
        duplicate: (o) => [200, { id: o.task_id, status: "duplicate" }],
      }
    );
  }

  // All-or-nothing: either every task of the batch is queued or none is.
  async function handleBatch(req, res, ip, meta) {
    const auth = authorize(req, res, ip);
    const json = auth && await readJson(req, res, cfg.maxBatchBodyBytes);
    if (!json) return;
    const checked = validateBatchInput(json.body);
    if (!checked.ok) return invalid(res, checked.errors);
    meta.count = checked.value.length;
    return forward(
      res, meta, auth,
      () => submitBatch({ keySha256: auth.keySha256, payloads: checked.value, remoteIp: ip }),
      { accepted: (o) => [201, { ids: o.task_ids, duplicates: o.duplicates || 0, status: "accepted" }] }
    );
  }

  async function handleList(req, res, ip, meta, query) {
    const auth = authorize(req, res, ip);
    if (!auth) return;
    const checked = validateListQuery(new URLSearchParams(query));
    if (!checked.ok) return invalid(res, checked.errors);
    return forward(
      res, meta, auth,
      () => listTasks(Object.assign({ keySha256: auth.keySha256 }, checked.value)),
      { ok: (o) => { meta.count = o.tasks.length; return [200, { tasks: o.tasks, next_cursor: o.next_cursor || null }]; } }
    );
  }

  async function handleGet(req, res, ip, meta, ref) {
    const auth = authorize(req, res, ip);
    if (!auth) return;
    return forward(
      res, meta, auth,
      () => getTask({ keySha256: auth.keySha256, ref }),
      {
        ok: (o) => [200, o.task],
        // Accepted a moment ago; the task itself appears within seconds.
        pending: () => [202, { status: "pending" }],
      }
    );
  }

  async function handleOptions(req, res, ip, meta) {
    const auth = authorize(req, res, ip);
    if (!auth) return;
    return forward(
      res, meta, auth,
      () => listOptions({ keySha256: auth.keySha256 }),
      { ok: (o) => [200, { shops: o.shops || [], task_types: o.task_types || [], priorities: PRIORITIES, statuses: STATUSES }] }
    );
  }

  // The application applies queued changes every few seconds and may find the
  // task picked up or cancelled in the meantime. An edit and a status change wait
  // for that verdict, so a refusal reaches the caller in the answer to its own request. If the verdict is not
  // in by the time limit, the answer stays "accepted".
  async function settleEdit(accepted, keySha256) {
    const deadline = Date.now() + cfg.editWaitMs;
    for (;;) {
      let found = null;
      try {
        found = await changeOutcome({ keySha256, changeId: accepted.change_id });
      } catch {
        return accepted;
      }
      const status = found && found.result === "ok" ? found.status : null;
      if (status === "done") return Object.assign({}, accepted, { result: "applied" });
      if (status === "rejected") {
        if (found.error === "task_not_editable") return { result: "task_not_editable", source: accepted.source, status: found.task_status };
        if (found.error === "task_cancelled") return { result: "task_cancelled", source: accepted.source };
        if (found.error === "task_not_done") return { result: "task_not_done", source: accepted.source, status: found.task_status };
        if (found.error === "subtask_not_found") return { result: "not_found", source: accepted.source };
        return { result: "change_rejected", source: accepted.source, reason: String(found.error || "") };
      }
      if (status !== "pending" || Date.now() + cfg.editPollMs > deadline) return accepted;
      await sleep(cfg.editPollMs);
    }
  }

  // `extra` holds what the address itself says about the change (which point).
  async function handleChange(req, res, ip, meta, ref, kind, extra) {
    const auth = authorize(req, res, ip);
    const json = auth && await readJson(req, res, cfg.maxBodyBytes, { allowEmpty: true });
    if (!json) return;
    const checked = validateChangeInput(kind, json.body);
    if (!checked.ok) return invalid(res, checked.errors);
    meta.kind = kind;
    const change = extra ? Object.assign({}, checked.value, extra) : checked.value;
    // An edit, a status change and a closed point answer with what really happened to the task.
    const waits = kind === "status" || kind === "subtask" || (kind === "update" && EDIT_FIELDS.some((field) => checked.value[field] !== undefined));
    return forward(
      res, meta, auth,
      async () => {
        const outcome = await submitChange({ keySha256: auth.keySha256, ref, change, remoteIp: ip });
        return waits && changeOutcome && outcome && outcome.result === "accepted" ? settleEdit(outcome, auth.keySha256) : outcome;
      },
      {
        accepted: (o) => [202, { id: o.task_id, change_id: o.change_id, status: "accepted" }],
        applied: (o) => [200, { id: o.task_id, change_id: o.change_id, status: "applied" }],
        change_rejected: (o) => [409, { error: "change_rejected", reason: o.reason }],
      }
    );
  }

  async function handle(req, res, meta) {
    const [rawPath, query = ""] = String(req.url || "").split("?");
    const ip = clientIp(req);
    meta.ip = ip;
    meta.path = rawPath.slice(0, 100);

    if (rawPath === HEALTH_PATH) {
      if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
      meta.skipLog = true;
      return send(res, 200, { ok: true });
    }

    const limited = ipLimiter.hit(ip);
    if (!limited.allowed) {
      return send(res, 429, { error: "too_many_requests" }, { "Retry-After": String(limited.retryAfterSec) });
    }
    const notAllowed = (allow) => send(res, 405, { error: "method_not_allowed" }, { Allow: allow });

    if (rawPath === TASKS_PATH) {
      if (req.method === "POST") return handleCreate(req, res, ip, meta);
      if (req.method === "GET") return handleList(req, res, ip, meta, query);
      return notAllowed("GET, POST");
    }
    if (rawPath === BATCH_PATH) {
      if (req.method === "POST") return handleBatch(req, res, ip, meta);
      return notAllowed("POST");
    }
    if (rawPath === OPTIONS_PATH) {
      if (req.method === "GET") return handleOptions(req, res, ip, meta);
      return notAllowed("GET");
    }

    // /tasks/{ref}, /tasks/{ref}/{action} and /tasks/{ref}/subtasks/{id}/done. The
    // reference is matched as sent: anything that needs URL decoding is not a valid reference.
    if (!rawPath.startsWith(TASKS_PATH + "/")) return send(res, 404, { error: "not_found" });
    const parts = rawPath.slice(TASKS_PATH.length + 1).split("/");
    if (!isRef(parts[0])) return send(res, 404, { error: "not_found" });
    if (parts.length === 4 && parts[1] === "subtasks" && SUBTASK_ID.test(parts[2]) && parts[3] === "done") {
      if (req.method === "POST") return handleChange(req, res, ip, meta, parts[0], "subtask", { subtask_id: parts[2] });
      return notAllowed("POST");
    }
    if (parts.length > 2) return send(res, 404, { error: "not_found" });
    if (parts.length === 1) {
      if (req.method === "GET") return handleGet(req, res, ip, meta, parts[0]);
      if (req.method === "PATCH") return handleChange(req, res, ip, meta, parts[0], "update");
      return notAllowed("GET, PATCH");
    }
    const kind = Object.hasOwn(ACTIONS, parts[1]) ? ACTIONS[parts[1]] : null;
    if (!kind) return send(res, 404, { error: "not_found" });
    if (req.method === "POST") return handleChange(req, res, ip, meta, parts[0], kind);
    return notAllowed("POST");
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
          count: meta.count,
          kind: meta.kind,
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
