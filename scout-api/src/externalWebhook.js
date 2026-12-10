// Tells an external source that the status of one of its tasks changed.
//
// The address and the signing secret are set by us in intake.sources, never by
// the caller. Each call is an HTTPS POST of a small JSON body, signed with
// HMAC-SHA256 so the receiver can check it came from here. The address must
// resolve to public addresses only, and redirects are not followed, so this
// can never be pointed at a service inside our own network.

import net from "node:net";
import dns from "node:dns/promises";
import { createHmac } from "node:crypto";

const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 720];
export const MAX_WEBHOOK_ATTEMPTS = RETRY_MINUTES.length + 1;

const blocked = new net.BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blocked.addSubnet(prefix, bits, "ipv4");
for (const [prefix, bits] of [
  ["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["64:ff9b::", 96],
]) blocked.addSubnet(prefix, bits, "ipv6");

export function isPublicAddress(address) {
  if (typeof address !== "string") return false;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  const ip = mapped ? mapped[1] : address;
  const family = net.isIP(ip);
  if (family === 0) return false;
  return !blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
}

export function signBody(secret, body) {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

async function lookupAll(host) {
  return (await dns.lookup(host, { all: true })).map((a) => a.address);
}

export async function checkWebhookUrl(value, resolve = lookupAll) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "not_https" };
  if (url.username || url.password) return { ok: false, reason: "has_credentials" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses;
  if (net.isIP(host)) addresses = [host];
  else {
    try {
      addresses = await resolve(host);
    } catch {
      addresses = [];
    }
  }
  if (!addresses || addresses.length === 0) return { ok: false, reason: "unresolved" };
  if (!addresses.every(isPublicAddress)) return { ok: false, reason: "private_address" };
  return { ok: true };
}

async function postJson({ url, headers, body }) {
  const res = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(5000) });
  return { status: res.status };
}

export async function deliverPendingEvents({ store, send = postJson, resolve = lookupAll, now = () => new Date() }) {
  const summary = { delivered: 0, failed: 0 };
  for (const e of await store.fetchUndelivered(20)) {
    const retry = async (reason) => {
      summary.failed++;
      const minutes = RETRY_MINUTES[Math.min(e.attempts || 0, RETRY_MINUTES.length - 1)];
      await store.markRetry(e.id, reason, new Date(now().getTime() + minutes * 60_000));
    };
    if (!e.webhook_secret) { await retry("no_secret"); continue; }
    const safe = await checkWebhookUrl(e.webhook_url, resolve);
    if (!safe.ok) { await retry(safe.reason); continue; }

    const body = JSON.stringify({
      event: "task.status_changed",
      event_id: Number(e.id),
      id: e.task_id,
      external_id: e.external_id || null,
      status: e.to_status,
      previous_status: e.from_status,
      at: e.at instanceof Date ? e.at.toISOString() : e.at,
    });
    let status;
    try {
      status = (await send({
        url: e.webhook_url,
        headers: { "Content-Type": "application/json", "User-Agent": "HeyAds-Task-Webhook/1", "X-HeyAds-Signature": signBody(e.webhook_secret, body) },
        body,
      })).status;
    } catch {
      await retry("send_error");
      continue;
    }
    if (status >= 200 && status < 300) {
      await store.markDelivered(e.id);
      summary.delivered++;
    } else {
      await retry("http_" + status);
    }
  }
  return summary;
}

export function createWebhookStore(pool) {
  return {
    // Only sources with an address get calls; events older than two days are left alone.
    async fetchUndelivered(limit) {
      const res = await pool.query(
        `SELECT e.id, e.task_id, st.external_id, e.from_status, e.to_status, e.at, e.attempts, s.webhook_url, s.webhook_secret
           FROM intake.task_events e
           JOIN intake.sources s ON s.source = e.source
           LEFT JOIN intake.task_state st ON st.task_id = e.task_id
          WHERE e.delivered_at IS NULL
            AND s.active AND s.webhook_url IS NOT NULL
            AND e.next_attempt_at <= now()
            AND e.attempts < $2
            AND e.at > now() - interval '48 hours'
          ORDER BY e.id
          LIMIT $1`,
        [limit, MAX_WEBHOOK_ATTEMPTS]
      );
      return res.rows;
    },
    async markDelivered(id) {
      await pool.query(`UPDATE intake.task_events SET delivered_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1`, [id]);
    },
    async markRetry(id, error, nextAt) {
      await pool.query(`UPDATE intake.task_events SET attempts = attempts + 1, last_error = $2, next_attempt_at = $3 WHERE id = $1`, [id, error, nextAt]);
    },
  };
}
