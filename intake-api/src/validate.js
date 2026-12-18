// Validation of the public request body. Anything not listed here is refused,
// so a caller cannot smuggle internal task fields (assignee, status, _deleted, ...).

export const PRIORITIES = ["Low", "Normal", "High", "Urgent"];
// "Asteapta Arona": the team is blocked until the client answers.
// "Anulat": the task will not be worked on any more (a cancel moves it there).
export const STATUSES = ["To Do", "In Progress", "Asteapta Arona", "Review", "Done", "Anulat"];
const ALLOWED_FIELDS = ["title", "description", "links", "deadline", "priority", "external_id", "shop", "task_type", "subtasks"];

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 5000;
const MAX_LINKS = 10;
const MAX_LINK_LENGTH = 2000;
const MAX_OPTION = 100;
const MAX_SUBTASKS = 50;
const MAX_SUBTASK_LENGTH = 200;
const MAX_SKUS = 20;
const MAX_SKU_LENGTH = 64;
const MAX_CPA = 1000000;
const MAX_TARGET = 1000000000;
const MAX_UNIT = 40;
const SUBTASK_FIELDS = ["text", "shop", "sku", "cpa_max", "target", "target_unit"];
const MAX_COMMENT = 2000;
const MAX_REASON = 500;
const REF = /^[A-Za-z0-9._:-]{1,64}$/;
const CURSOR = /^[0-9]{20}_ext[0-9a-f]{20}$/;

const ANY_CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isHttpUrl(value) {
  if (typeof value !== "string" || value.length > MAX_LINK_LENGTH) return false;
  if (WHITESPACE_OR_CONTROL.test(value)) return false;
  if (!/^https?:\/\//i.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (!url.hostname) return false;
  if (url.username || url.password) return false;
  return true;
}

// A task id or the caller's own reference; the only two ways to name a task.
export function isRef(value) {
  return typeof value === "string" && REF.test(value);
}

export function isCalendarDate(value) {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

// The checks below are shared by a new task and by an edit of an existing one.
// Each returns the cleaned value, or undefined after reporting the problem.
function checkedTitle(value, fail) {
  const title = value.trim();
  if (title.length < 1 || title.length > MAX_TITLE) {
    fail("title", "1 to " + MAX_TITLE + " characters");
    return undefined;
  }
  if (ANY_CONTROL.test(title)) {
    fail("title", "no line breaks or control characters");
    return undefined;
  }
  return title;
}

function checkedDescription(value, fail) {
  if (typeof value !== "string") fail("description", "text");
  else if (value.length > MAX_DESCRIPTION) fail("description", "at most " + MAX_DESCRIPTION + " characters");
  else if (CONTROL_EXCEPT_NEWLINE_TAB.test(value)) fail("description", "no control characters");
  else return value;
  return undefined;
}

function checkedLinks(value, fail) {
  if (!Array.isArray(value) || value.length > MAX_LINKS) {
    fail("links", "array of at most " + MAX_LINKS + " URLs");
    return undefined;
  }
  let ok = true;
  value.forEach((link, i) => {
    if (isHttpUrl(link)) return;
    ok = false;
    fail("links[" + i + "]", "http or https URL, at most " + MAX_LINK_LENGTH + " characters, no credentials");
  });
  return ok ? value.slice() : undefined;
}

const oneLine = (value, max) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length >= 1 && text.length <= max && !ANY_CONTROL.test(text) ? text : null;
};
const amount = (value, max) => (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max ? value : null);

// One point given as an object: its text, and optionally the shop, the SKUs,
// the highest cost per order and the target it is about.
function checkedPoint(item, at, fail) {
  const point = {};
  let ok = true;
  const bad = (field, message) => { ok = false; fail(at + "." + field, message); };
  for (const key of Object.keys(item)) {
    if (!SUBTASK_FIELDS.includes(key)) bad(key, "unknown field");
  }
  point.text = oneLine(item.text, MAX_SUBTASK_LENGTH);
  if (point.text === null) bad("text", "required, text on one line, 1 to " + MAX_SUBTASK_LENGTH + " characters");
  if (item.shop !== undefined) {
    point.shop = oneLine(item.shop, MAX_OPTION);
    if (point.shop === null) bad("shop", "text, 1 to " + MAX_OPTION + " characters; see /external/v1/options");
  }
  if (item.sku !== undefined) {
    const list = typeof item.sku === "string" ? [item.sku] : item.sku;
    point.sku = Array.isArray(list) && list.length >= 1 && list.length <= MAX_SKUS ? list.map((sku) => oneLine(sku, MAX_SKU_LENGTH)) : null;
    if (point.sku === null || point.sku.includes(null)) bad("sku", "one text or a list of 1 to " + MAX_SKUS + ", each 1 to " + MAX_SKU_LENGTH + " characters");
  }
  if (item.cpa_max !== undefined) {
    point.cpa_max = amount(item.cpa_max, MAX_CPA);
    if (point.cpa_max === null) bad("cpa_max", "number above 0, at most " + MAX_CPA);
  }
  if (item.target !== undefined) {
    point.target = amount(item.target, MAX_TARGET);
    if (point.target === null) bad("target", "number above 0, at most " + MAX_TARGET);
  }
  if (item.target_unit !== undefined) {
    point.target_unit = oneLine(item.target_unit, MAX_UNIT);
    if (point.target_unit === null) bad("target_unit", "text, 1 to " + MAX_UNIT + " characters");
    else if (item.target === undefined) bad("target_unit", "goes together with target");
  }
  return ok ? point : undefined;
}

// The points of a task, which the team ticks one by one: each is a short
// one-line text, or an object with that text and the fields of checkedPoint.
function checkedSubtasks(value, fail) {
  if (!Array.isArray(value) || value.length > MAX_SUBTASKS) {
    fail("subtasks", "list of at most " + MAX_SUBTASKS + " texts");
    return undefined;
  }
  const points = [];
  value.forEach((item, i) => {
    const at = "subtasks[" + i + "]";
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      const point = checkedPoint(item, at, fail);
      if (point !== undefined) points.push(point);
      return;
    }
    const text = oneLine(item, MAX_SUBTASK_LENGTH);
    if (text === null) fail(at, "text on one line, 1 to " + MAX_SUBTASK_LENGTH + " characters, or an object with text");
    else points.push(text);
  });
  return points.length === value.length ? points : undefined;
}

// A shop or task type. Whether the value is one this caller may use is decided in the database.
function checkedOption(field, value, fail) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length < 1 || text.length > MAX_OPTION || ANY_CONTROL.test(text)) {
    fail(field, "text, 1 to " + MAX_OPTION + " characters; see /external/v1/options");
    return undefined;
  }
  return text;
}

export function validateTaskInput(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: [{ field: "body", message: "must be a JSON object" }] };
  }
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });

  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.includes(key)) fail(key, "unknown field");
  }

  let title = "";
  if (typeof body.title !== "string") fail("title", "required, text");
  else title = checkedTitle(body.title, fail) || "";

  let description = "";
  if (body.description !== undefined) description = checkedDescription(body.description, fail) || "";

  let links = [];
  if (body.links !== undefined) links = checkedLinks(body.links, fail) || [];

  let deadline = null;
  if (body.deadline !== undefined) {
    if (!isCalendarDate(body.deadline)) fail("deadline", "date as YYYY-MM-DD");
    else deadline = body.deadline;
  }

  let priority = "Normal";
  if (body.priority !== undefined) {
    if (!PRIORITIES.includes(body.priority)) fail("priority", "one of " + PRIORITIES.join(", "));
    else priority = body.priority;
  }

  let externalId = null;
  if (body.external_id !== undefined) {
    if (!isRef(body.external_id)) fail("external_id", "1 to 64 characters: letters, digits, . _ : -");
    else externalId = body.external_id;
  }

  const shop = body.shop === undefined ? undefined : checkedOption("shop", body.shop, fail);
  const taskType = body.task_type === undefined ? undefined : checkedOption("task_type", body.task_type, fail);
  const subtasks = body.subtasks === undefined ? undefined : checkedSubtasks(body.subtasks, fail);

  if (errors.length) return { ok: false, errors };
  const value = { title, description, links, deadline, priority };
  if (shop !== undefined) value.shop = shop;
  if (taskType !== undefined) value.task_type = taskType;
  if (subtasks !== undefined) value.subtasks = subtasks;
  return { ok: true, value, externalId };
}

export const MAX_BATCH = 50;

// A batch is all-or-nothing: every task is checked with the single-task rules
// and one invalid task refuses the whole request. Errors name the position.
export function validateBatchInput(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: [{ field: "body", message: "must be a JSON object" }] };
  }
  const errors = [];
  for (const key of Object.keys(body)) {
    if (key !== "tasks") errors.push({ field: key, message: "unknown field" });
  }
  if (!Array.isArray(body.tasks) || body.tasks.length < 1 || body.tasks.length > MAX_BATCH) {
    errors.push({ field: "tasks", message: "required, list of 1 to " + MAX_BATCH + " tasks" });
    return { ok: false, errors };
  }
  const value = [];
  const seen = new Set();
  body.tasks.forEach((task, i) => {
    const checked = validateTaskInput(task);
    if (checked.ok) {
      if (checked.externalId === null) return value.push(checked.value);
      if (seen.has(checked.externalId)) return errors.push({ field: "tasks[" + i + "].external_id", message: "used twice in this batch" });
      seen.add(checked.externalId);
      // The reference travels inside its task so the database can match them up.
      return value.push(Object.assign({}, checked.value, { external_id: checked.externalId }));
    }
    for (const e of checked.errors) {
      errors.push({ field: e.field === "body" ? "tasks[" + i + "]" : "tasks[" + i + "]." + e.field, message: e.message });
    }
  });
  if (errors.length) return { ok: false, errors };
  return { ok: true, value };
}

// Changes a caller may ask for on its own tasks. `kind` comes from the route,
// never from the body. Each kind has a fixed list of fields. An update may
// replace the text, links, shop and task type of a task only while it waits in
// "To Do" (the database decides that); deadline and priority at any time.
const CHANGE_FIELDS = {
  update: ["title", "description", "links", "deadline", "priority", "shop", "task_type", "subtasks"],
  comment: ["text"],
  cancel: ["reason"],
  approve: ["comment"],
  status: ["status", "comment"],
  subtask: ["done"],
};
// The statuses a caller sets itself: Done closes its own task, In Progress reopens a closed one.
const CLIENT_STATUS = "Done";
const REOPEN_STATUS = "In Progress";

function optionalText(body, field, max, fail) {
  if (body[field] === undefined) return "";
  if (typeof body[field] !== "string" || body[field].length > max || CONTROL_EXCEPT_NEWLINE_TAB.test(body[field])) {
    fail(field, "text, at most " + max + " characters");
    return "";
  }
  return body[field].trim();
}

export function validateChangeInput(kind, body) {
  if (!CHANGE_FIELDS[kind] || body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: [{ field: "body", message: "must be a JSON object" }] };
  }
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });
  for (const key of Object.keys(body)) {
    if (!CHANGE_FIELDS[kind].includes(key)) fail(key, "unknown field");
  }
  const value = { kind };

  if (kind === "update") {
    const keep = (field, checked) => {
      if (checked !== undefined) value[field] = checked;
    };
    if (body.title !== undefined) {
      if (typeof body.title !== "string") fail("title", "text");
      else keep("title", checkedTitle(body.title, fail));
    }
    if (body.description !== undefined) keep("description", checkedDescription(body.description, fail));
    if (body.links !== undefined) keep("links", checkedLinks(body.links, fail));
    if (body.shop !== undefined) keep("shop", checkedOption("shop", body.shop, fail));
    if (body.task_type !== undefined) keep("task_type", checkedOption("task_type", body.task_type, fail));
    if (body.subtasks !== undefined) keep("subtasks", checkedSubtasks(body.subtasks, fail));
    if (body.deadline !== undefined) {
      if (!isCalendarDate(body.deadline)) fail("deadline", "date as YYYY-MM-DD");
      else value.deadline = body.deadline;
    }
    if (body.priority !== undefined) {
      if (!PRIORITIES.includes(body.priority)) fail("priority", "one of " + PRIORITIES.join(", "));
      else value.priority = body.priority;
    }
    if (CHANGE_FIELDS.update.every((field) => body[field] === undefined)) {
      fail("body", "at least one of " + CHANGE_FIELDS.update.join(", ") + " is required");
    }
  } else if (kind === "comment") {
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (text.length < 1 || text.length > MAX_COMMENT || CONTROL_EXCEPT_NEWLINE_TAB.test(text)) {
      fail("text", "required, text, 1 to " + MAX_COMMENT + " characters");
    } else value.text = text;
  } else if (kind === "cancel") {
    value.reason = optionalText(body, "reason", MAX_REASON, fail);
  } else if (kind === "status") {
    if (body.status === REOPEN_STATUS) {
      // The team is told why finished work comes back.
      const reason = typeof body.comment === "string" ? body.comment.trim() : "";
      value.status = REOPEN_STATUS;
      if (reason.length < 1 || body.comment.length > MAX_COMMENT || CONTROL_EXCEPT_NEWLINE_TAB.test(reason)) {
        fail("comment", "required with " + REOPEN_STATUS + ", text, 1 to " + MAX_COMMENT + " characters");
      } else value.comment = reason;
    } else {
      if (body.status !== CLIENT_STATUS) fail("status", "required, " + CLIENT_STATUS + " or " + REOPEN_STATUS);
      else value.status = CLIENT_STATUS;
      value.comment = optionalText(body, "comment", MAX_COMMENT, fail);
    }
  } else if (kind === "subtask") {
    // Closing is the only move; which point it is comes from the address.
    if (body.done !== undefined && body.done !== true) fail("done", "true");
    value.done = true;
  } else {
    value.comment = optionalText(body, "comment", MAX_COMMENT, fail);
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, value };
}

const LIST_PARAMS = ["status", "updated_since", "cursor", "limit"];

export function validateListQuery(params) {
  const errors = [];
  const fail = (field, message) => errors.push({ field, message });
  for (const key of new Set(params.keys())) {
    if (!LIST_PARAMS.includes(key)) fail(key, "unknown parameter");
  }
  const value = { status: null, updatedSince: null, cursor: null, limit: 50 };

  if (params.has("status")) {
    if (!STATUSES.includes(params.get("status"))) fail("status", "one of " + STATUSES.join(", "));
    else value.status = params.get("status");
  }
  if (params.has("updated_since")) {
    const text = params.get("updated_since");
    const time = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(text) ? Date.parse(text) : NaN;
    if (Number.isNaN(time)) fail("updated_since", "date or date-time, for example 2026-12-01T00:00:00Z");
    else value.updatedSince = new Date(time).toISOString();
  }
  if (params.has("cursor")) {
    if (!CURSOR.test(params.get("cursor"))) fail("cursor", "use next_cursor from the previous answer");
    else value.cursor = params.get("cursor");
  }
  if (params.has("limit")) {
    const n = Number(params.get("limit"));
    if (!Number.isInteger(n) || n < 1 || n > 100) fail("limit", "whole number from 1 to 100");
    else value.limit = n;
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, value };
}
