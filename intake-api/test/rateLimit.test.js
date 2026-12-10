import { test } from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../src/rateLimit.js";

test("allows up to the limit inside one window, then refuses", () => {
  let now = 1_000_000;
  const rl = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => now });
  assert.equal(rl.hit("a").allowed, true);
  assert.equal(rl.hit("a").allowed, true);
  assert.equal(rl.hit("a").allowed, true);
  const refused = rl.hit("a");
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterSec, 60);
});

test("counts each key separately", () => {
  const rl = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 0 });
  assert.equal(rl.hit("a").allowed, true);
  assert.equal(rl.hit("b").allowed, true);
  assert.equal(rl.hit("a").allowed, false);
});

test("allows again once the window has passed", () => {
  let now = 0;
  const rl = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => now });
  assert.equal(rl.hit("a").allowed, true);
  now = 30_000;
  const refused = rl.hit("a");
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterSec, 30);
  now = 60_000;
  assert.equal(rl.hit("a").allowed, true);
});

test("peek reports the state without counting", () => {
  const rl = createRateLimiter({ limit: 1, windowMs: 60_000, now: () => 0 });
  assert.equal(rl.peek("a").allowed, true);
  assert.equal(rl.peek("a").allowed, true);
  rl.hit("a");
  assert.equal(rl.peek("a").allowed, false);
});

test("does not grow without bound when flooded with distinct keys", () => {
  let now = 0;
  const rl = createRateLimiter({ limit: 1, windowMs: 60_000, maxKeys: 100, now: () => now });
  for (let i = 0; i < 1000; i++) rl.hit("ip-" + i);
  assert.ok(rl.size() <= 100, "tracked keys: " + rl.size());
});
