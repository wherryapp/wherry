// Which history keys to unwrap, as a pure decision: history.ts opens
// IndexedDB and these are tested without it.

/**
 * How many held keys one pass compares with the server's copies. Each costs
 * an HPKE open on this thread; an account in two hundred conversations would
 * otherwise do them all in one go on the first run of this build.
 */
export const CHECKS_PER_PASS = 40;

/**
 * The entries to unwrap this pass: every key not held, then held ones never
 * compared, newest generation first, because the newest is the one this
 * device is sealing with.
 */
export function planIngest<T extends { conversationId: string; generation: number }>(
  entries: readonly T[],
  held: ReadonlySet<string>,
  checked: ReadonlySet<string>,
  checksPerPass = CHECKS_PER_PASS,
): T[] {
  const id = (entry: T) => `${entry.conversationId}:${entry.generation}`;
  const missing = entries.filter((entry) => !held.has(id(entry)));
  const unchecked = entries
    .filter((entry) => held.has(id(entry)) && !checked.has(id(entry)))
    .sort((a, b) => b.generation - a.generation)
    .slice(0, checksPerPass);
  return [...missing, ...unchecked];
}

/** Byte equality. Not a secret comparison: both keys are this device's own. */
export function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
