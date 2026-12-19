// The strip's order for the call in progress (call-layout-plan.md, decision
// L4): per call, in memory, never persisted. It names people, and the next
// call has different ones.
//
// Module state rather than CallPage state so that closing the call page and
// opening it again during the same call keeps the order somebody arranged;
// keyed by the call's id so the next call starts from arrival order. One
// call at a time per page (the voice session is one per browser profile), so
// one slot is enough.

import { useCallback, useState } from "react";

let remembered: { call: string; order: string[] } | null = null;

function recall(call: string | null): string[] {
  return call !== null && remembered?.call === call ? remembered.order : [];
}

export function useStripOrder(call: string | null): [string[], (next: string[]) => void] {
  const [order, setOrder] = useState<string[]>(() => recall(call));
  // A different call under the same mounted page: adjusted during render,
  // not in an effect, so no frame draws the last call's order (CLAUDE.md,
  // the keyed-child rule).
  const [forCall, setForCall] = useState(call);
  if (forCall !== call) {
    setForCall(call);
    setOrder(recall(call));
  }
  const set = useCallback(
    (next: string[]) => {
      if (call !== null) remembered = { call, order: next };
      setOrder(next);
    },
    [call],
  );
  return [order, set];
}
