// Validation of the public request body. Anything not listed here is refused,
// so a caller cannot smuggle internal task fields (assignee, status, _deleted, ...).

export const PRIORITIES = ["Low", "Normal", "High", "Urgent"];
const ALLOWED_FIELDS = ["title", "description", "links", "deadline", "priority"];

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 5000;
const MAX_LINKS = 10;
const MAX_LINK_LENGTH = 2000;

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

export function isCalendarDate(value) {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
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
  else {
    title = body.title.trim();
    if (title.length < 1 || title.length > MAX_TITLE) fail("title", "1 to " + MAX_TITLE + " characters");
    else if (ANY_CONTROL.test(title)) fail("title", "no line breaks or control characters");
  }

  let description = "";
  if (body.description !== undefined) {
    if (typeof body.description !== "string") fail("description", "text");
    else if (body.description.length > MAX_DESCRIPTION) fail("description", "at most " + MAX_DESCRIPTION + " characters");
    else if (CONTROL_EXCEPT_NEWLINE_TAB.test(body.description)) fail("description", "no control characters");
    else description = body.description;
  }

  let links = [];
  if (body.links !== undefined) {
    if (!Array.isArray(body.links) || body.links.length > MAX_LINKS) fail("links", "array of at most " + MAX_LINKS + " URLs");
    else {
      body.links.forEach((link, i) => {
        if (!isHttpUrl(link)) fail("links[" + i + "]", "http or https URL, at most " + MAX_LINK_LENGTH + " characters, no credentials");
      });
      links = body.links.slice();
    }
  }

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

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { title, description, links, deadline, priority } };
}
