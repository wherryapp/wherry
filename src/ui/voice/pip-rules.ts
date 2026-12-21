// When the picture-in-picture window has outlived what it shows. Pure;
// PipHost.tsx applies it.

/** After a reconnect the participant list fills in over a moment, so what is
 *  missing from it straight away is not yet gone. */
export const PIP_RECONNECT_GRACE_MS = 5000;

export type PipVerdict = "keep" | "close" | { recheckIn: number };

export function pipVerdict(input: {
  phase: string;
  /** The person is there and the source is publishing. */
  live: boolean;
  now: number;
  /** When the last reconnect finished, or null if there was none. */
  reconnectedAt: number | null;
}): PipVerdict {
  // A dropped connection freezes the picture; it does not end the call, and
  // closing here lost the window to every blip (a new one needs a click).
  if (input.phase === "reconnecting") return "keep";
  if (input.phase !== "connected") return "close";
  if (input.live) return "keep";
  if (input.reconnectedAt !== null) {
    const left = input.reconnectedAt + PIP_RECONNECT_GRACE_MS - input.now;
    if (left > 0) return { recheckIn: left };
  }
  return "close";
}
