// What the 30-second sweeps may skip, as pure decisions.
//
// Every sweep used to ask the server one question per conversation, nearly
// always to hear "nothing changed", so an idle client cost more the more
// conversations it was in. The server now answers each question once for all
// of them, and these functions say which conversations still need the full
// read. Two rules hold for all of them:
//
// - **Skipping needs proof.** Anything the server did not say (an older
//   server, a conversation missing from the answer) means "go and look".
// - **Nothing is acted on from here.** These only decide whether to run the
//   per-conversation work, which reads its own fresh answer first.

import type { ReconcileState } from "../api/types";

/**
 * Whether `reconcileConversation` would find anything to do. Each branch is
 * one of its steps, in its order; a step added there needs its test here, or
 * the sweep stops reaching it.
 */
export function needsReconcile(input: {
  /** This device's epoch, or null when it holds no group state. */
  localEpoch: number | null;
  /** The device ids at the group's leaves, as this device holds it. */
  rosterDeviceIds: readonly string[];
  myDeviceId: string;
  /** The server's answer, or undefined when it did not list this one. */
  state: ReconcileState | undefined;
}): boolean {
  const { localEpoch, state } = input;
  // Not listed: gone, or newer than the answer. Only the full read can say.
  if (state === undefined) return true;
  // No group here yet: join it, make it, or keep timing the wait for it.
  if (localEpoch === null) return true;
  // Commits to catch up on.
  if (state.epoch > localEpoch) return true;
  // A device to add, or a leaf to remove. Our own leaf is never removed by us.
  const onServer = new Set(state.deviceIds);
  const inGroup = new Set(input.rosterDeviceIds);
  if (state.deviceIds.some((id) => !inGroup.has(id))) return true;
  if (input.rosterDeviceIds.some((id) => id !== input.myDeviceId && !onServer.has(id))) {
    return true;
  }
  // The published GroupInfo is behind, and we hold the state to publish.
  if (localEpoch === state.epoch && state.groupInfoEpoch !== state.epoch) return true;
  return state.historyKeyStale;
}

/** What the last read of one conversation's notice lines left behind. */
export type SeenEvents = {
  /** The list's `latestEventId` when it was read. */
  latest: string | null;
  /** A call on that page had not ended. */
  liveCall: boolean;
};

/**
 * Whether one conversation's notice lines need reading again.
 *
 * `latestEventId` alone is not enough. A call's line is joined from the call
 * when it is read, so it changes without a new event for as long as the call
 * is up: somebody answers, somebody joins. When the call ends a `call_ended`
 * line is written, the id moves, and the final version is read.
 */
export function eventsNeedReading(
  latestEventId: string | null | undefined,
  seen: SeenEvents | undefined,
): boolean {
  if (latestEventId === undefined) return true;
  // First look this session. Null is "there are none", which needs no request.
  if (seen === undefined) return latestEventId !== null;
  return seen.liveCall || seen.latest !== latestEventId;
}

/**
 * Whether a readable channel holds a message past this device's watermark.
 *
 * `watermark` null is a channel read once and found empty; `head` undefined is
 * a channel the server did not list, null one with nothing in it. Ids are
 * uuidv7 in one lower-case spelling, so string order is the server's order.
 */
export function channelHasNews(
  watermark: string | null,
  head: string | null | undefined,
): boolean {
  if (head === undefined) return true;
  if (head === null) return false;
  return watermark === null || head > watermark;
}
