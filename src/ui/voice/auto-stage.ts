// Which arriving screen the call page puts on the stage by itself: each share
// once, for the call in progress.
//
// Module state for the reason strip-order.ts gives: it was a ref in CallPage,
// so closing the page and opening it again re-staged a screen somebody had
// just taken off the stage, over whatever they had pinned instead. Keyed by
// the call's id; a share that ends is forgotten, so the next one from the
// same person is staged again.

let remembered: { call: string | null; staged: Set<string> } = { call: null, staged: new Set() };

/** The identity whose screen to stage now, or null for "leave the stage". */
export function screenToStage(
  call: string | null,
  participants: readonly { identity: string; screen: boolean }[],
): string | null {
  if (remembered.call !== call) remembered = { call, staged: new Set() };
  const sharing = participants.filter((p) => p.screen).map((p) => p.identity);
  for (const identity of remembered.staged) {
    if (!sharing.includes(identity)) remembered.staged.delete(identity);
  }
  const first = sharing[0];
  if (first === undefined || remembered.staged.has(first)) return null;
  remembered.staged.add(first);
  return first;
}
