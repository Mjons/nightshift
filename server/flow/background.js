// Work that outlives the request that started it (brief drafts, chat replies, the task queue).
// Tracking it lets shutdown and tests wait for it instead of cutting it off mid-write.
const pending = new Set();

export function track(promise, label = 'background') {
  const p = Promise.resolve(promise)
    .catch((err) => console.error(`[${label}]`, err?.message || err))
    .finally(() => pending.delete(p));
  pending.add(p);
  return p;
}

/** Resolves once nothing is running, including work started by work that was running. */
export async function settled() {
  while (pending.size) await Promise.all([...pending]);
}
