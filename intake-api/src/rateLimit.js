// Fixed-window counter per key, held in memory. The service runs as a single
// process, so no shared store is needed. The number of tracked keys is capped so
// a flood of distinct addresses cannot exhaust memory.

export function createRateLimiter({ limit, windowMs, maxKeys = 10000, now = Date.now }) {
  const windows = new Map(); // key -> { start, count }

  function current(key) {
    const w = windows.get(key);
    if (!w) return null;
    if (now() - w.start >= windowMs) {
      windows.delete(key);
      return null;
    }
    return w;
  }

  function verdict(w) {
    if (!w || w.count < limit) return { allowed: true, retryAfterSec: 0 };
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((w.start + windowMs - now()) / 1000)) };
  }

  function makeRoom() {
    if (windows.size < maxKeys) return;
    const t = now();
    for (const [key, w] of windows) {
      if (t - w.start >= windowMs) windows.delete(key);
    }
    while (windows.size >= maxKeys) {
      windows.delete(windows.keys().next().value);
    }
  }

  return {
    // Reports whether the key is currently blocked, without counting.
    peek(key) {
      return verdict(current(key));
    },
    // Counts one event for the key unless it is already at the limit.
    hit(key) {
      let w = current(key);
      const v = verdict(w);
      if (!v.allowed) return v;
      if (!w) {
        makeRoom();
        w = { start: now(), count: 0 };
        windows.set(key, w);
      }
      w.count += 1;
      return v;
    },
    size() {
      return windows.size;
    },
  };
}
