// Subtasks an external source sends with its task. Each one is a short text,
// or a text with the shop, the SKUs, the highest cost per order and the target
// it is about. On the task each becomes a point the team ticks in the
// application ({ id, text, done }, the shape the application itself uses).
//
// The application shows only the text of a point, so the fields are written
// into that text for the team, and kept apart under `_ext` so the source reads
// back exactly what it sent.

export const MAX_SUBTASKS = 50;
export const MAX_SUBTASK_LENGTH = 200;
const MAX_OPTION = 100;
const MAX_SKUS = 20;
const MAX_SKU_LENGTH = 64;
const MAX_CPA = 1_000_000;
const MAX_TARGET = 1_000_000_000;
const MAX_UNIT = 40;
const ANY_CONTROL = /[\u0000-\u001f\u007f]/;

const line = (value, max) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length >= 1 && text.length <= max && !ANY_CONTROL.test(text) ? text : null;
};
const amount = (value, max) => (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max ? value : null);

// Pure: one point as sent, checked. Returns { text, shop?, sku?, cpa_max?,
// target?, target_unit? } or null when it breaks the rules.
export function checkSubtask(item) {
  if (typeof item === "string") {
    const text = line(item, MAX_SUBTASK_LENGTH);
    return text === null ? null : { text };
  }
  if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
  const point = { text: line(item.text, MAX_SUBTASK_LENGTH) };
  if (point.text === null) return null;
  if (item.shop !== undefined) {
    point.shop = line(item.shop, MAX_OPTION);
    if (point.shop === null) return null;
  }
  if (item.sku !== undefined) {
    const list = typeof item.sku === "string" ? [item.sku] : item.sku;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_SKUS) return null;
    point.sku = list.map((sku) => line(sku, MAX_SKU_LENGTH));
    if (point.sku.includes(null)) return null;
  }
  if (item.cpa_max !== undefined) {
    point.cpa_max = amount(item.cpa_max, MAX_CPA);
    if (point.cpa_max === null) return null;
  }
  if (item.target !== undefined) {
    point.target = amount(item.target, MAX_TARGET);
    if (point.target === null) return null;
  }
  if (item.target_unit !== undefined) {
    point.target_unit = line(item.target_unit, MAX_UNIT);
    if (point.target_unit === null || point.target === undefined) return null;
  }
  return point;
}

// What the team reads in the application for a point with fields.
function shownText(point) {
  const parts = [];
  if (point.shop) parts.push(point.shop);
  if (point.sku) parts.push("SKU " + point.sku.join(", "));
  if (point.cpa_max !== undefined) parts.push("CPA max " + point.cpa_max + " lei");
  if (point.target !== undefined) parts.push("obiectiv " + point.target + (point.target_unit ? " " + point.target_unit : ""));
  return parts.length ? point.text + " [" + parts.join(" | ") + "]" : point.text;
}

const sentText = (s) => (s._ext && typeof s._ext.text === "string" ? s._ext.text : s.text).trim();
const sentShop = (s) => (s._ext && typeof s._ext.shop === "string" ? s._ext.shop : "");

// Pure: the points for the list a source sent, or null when the list breaks the
// rules. A point whose text and shop are already on the task keeps its id and
// its tick, so replacing the list does not undo work the team has marked as done.
export function buildSubtasks(list, previous, now) {
  if (!Array.isArray(list) || list.length > MAX_SUBTASKS) return null;
  const old = (Array.isArray(previous) ? previous : []).filter((s) => s && typeof s === "object" && typeof s.text === "string");
  const taken = new Set();
  const ids = new Set(old.map((s) => s.id));
  const stamp = "s" + now.getTime().toString(36);
  let counter = 0;
  const freshId = () => {
    let id;
    do id = stamp + (counter++).toString(36);
    while (ids.has(id));
    ids.add(id);
    return id;
  };

  const points = [];
  for (const item of list) {
    const sent = checkSubtask(item);
    if (sent === null) return null;
    const hasFields = Object.keys(sent).length > 1;
    const at = old.findIndex((s, i) => !taken.has(i) && sentText(s) === sent.text && sentShop(s) === (sent.shop || ""));
    const point = { id: null, text: shownText(sent), done: false };
    if (at !== -1) {
      taken.add(at);
      const kept = old[at];
      if (typeof kept.id === "string" && kept.id) point.id = kept.id;
      point.done = kept.done === true;
      // Who ticked it and when stay with the point.
      if (kept.doneBy !== undefined) point.doneBy = kept.doneBy;
      if (kept.doneAt !== undefined) point.doneAt = kept.doneAt;
    }
    if (point.id === null) point.id = freshId();
    if (hasFields) point._ext = sent;
    points.push(point);
  }
  return points;
}

// Pure: one point of a task as its source reads it, or null for an entry that
// is not a point. Only these fields leave the application.
export function readSubtask(point) {
  if (!point || typeof point !== "object" || typeof point.text !== "string") return null;
  const ext = point._ext && typeof point._ext === "object" && !Array.isArray(point._ext) ? point._ext : {};
  const text = (typeof ext.text === "string" ? ext.text : point.text).slice(0, 500).trim();
  if (!text) return null;
  const sku = Array.isArray(ext.sku) ? ext.sku.filter((s) => typeof s === "string").slice(0, MAX_SKUS).map((s) => s.slice(0, MAX_SKU_LENGTH)) : [];
  return {
    id: typeof point.id === "string" ? point.id.slice(0, 40) : null,
    text,
    done: !!point.done,
    shop: typeof ext.shop === "string" ? ext.shop.slice(0, MAX_OPTION) : null,
    sku,
    cpa_max: amount(ext.cpa_max, MAX_CPA),
    target: amount(ext.target, MAX_TARGET),
    target_unit: typeof ext.target_unit === "string" ? ext.target_unit.slice(0, MAX_UNIT) : null,
  };
}
