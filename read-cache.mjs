export function readCache(ttl, capacity) {
  const entries = new Map();
  return {
    async get(key, load, refresh = false) {
      const entry = entries.get(key);
      if (entry && (entry.pending || (!refresh && entry.until > Date.now())))
        return entry.result;

      const next = { pending: true };
      next.result = Promise.resolve()
        .then(load)
        .then(
          (result) => {
            next.pending = false;
            next.until = Date.now() + ttl;
            return result;
          },
          (error) => {
            if (entries.get(key) === next) entries.delete(key);
            throw error;
          },
        );
      entries.delete(key);
      entries.set(key, next);
      if (entries.size > capacity) {
        for (const [oldKey, old] of entries) {
          if (oldKey !== key && !old.pending) {
            entries.delete(oldKey);
            if (entries.size <= capacity) break;
          }
        }
      }
      return next.result;
    },
    clear() {
      entries.clear();
    },
  };
}
