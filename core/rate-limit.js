// In-memory fixed-window rate limits (one process, like the rest of the hub):
// login and /join per IP, invite creation per owner.
function createRateLimiter({ max, windowMs, now = Date.now }) {
  const hits = new Map();
  function sweep(time) {
    for (const [key, record] of hits) if (record.startedAt + windowMs <= time) hits.delete(key);
  }
  return {
    // true = allowed (and counted); false = over the limit.
    take(key) {
      const time = now();
      sweep(time);
      const record = hits.get(key);
      if (record && record.count >= max) return false;
      if (record) record.count += 1;
      else hits.set(key, { count: 1, startedAt: time });
      return true;
    },
    reset(key) {
      hits.delete(key);
    }
  };
}

module.exports = { createRateLimiter };
