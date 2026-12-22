import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReconcileState } from "../api/types";
import { channelHasNews, eventsNeedReading, needsReconcile } from "./sweep-rules";

const settled: ReconcileState = {
  conversationId: "c",
  epoch: 4,
  groupInfoEpoch: 4,
  historyKeyStale: false,
  deviceIds: ["me", "b", "c"],
};
const ask = (
  over: Partial<Parameters<typeof needsReconcile>[0]> = {},
  state: Partial<ReconcileState> = {},
) =>
  needsReconcile({
    localEpoch: 4,
    rosterDeviceIds: ["c", "me", "b"],
    myDeviceId: "me",
    state: { ...settled, ...state },
    ...over,
  });

test("a conversation where everything matches is skipped", () => {
  assert.equal(ask(), false);
});

test("a brand-new group at epoch 0 with its GroupInfo published is settled", () => {
  assert.equal(ask({ localEpoch: 0 }, { epoch: 0, groupInfoEpoch: 0 }), false);
});

test("a conversation the server did not list is looked at", () => {
  assert.equal(ask({ state: undefined }), true);
});

test("no local group state is always looked at", () => {
  assert.equal(ask({ localEpoch: null, rosterDeviceIds: [] }), true);
});

test("each reconcile step is reached", () => {
  assert.equal(ask({}, { epoch: 5, groupInfoEpoch: 5 }), true, "commits to apply");
  assert.equal(ask({}, { deviceIds: ["me", "b", "c", "d"] }), true, "a device to add");
  assert.equal(ask({}, { deviceIds: ["me", "b"] }), true, "a leaf to remove");
  assert.equal(ask({}, { deviceIds: ["me", "b", "d"] }), true, "one swapped for another");
  assert.equal(ask({}, { groupInfoEpoch: 3 }), true, "GroupInfo behind");
  assert.equal(ask({}, { groupInfoEpoch: null }), true, "GroupInfo never published");
  assert.equal(ask({}, { historyKeyStale: true }), true, "a history key to rotate");
});

test("our own leaf missing from the server's list is not ours to remove", () => {
  assert.equal(ask({}, { deviceIds: ["b", "c"] }), false);
});

test("being ahead of the answer is not work: it was read before our own commit", () => {
  assert.equal(ask({ localEpoch: 5 }), false);
});

test("notice lines are read on first sight, on a new event, and not otherwise", () => {
  assert.equal(eventsNeedReading("e1", undefined), true);
  assert.equal(eventsNeedReading("e1", { latest: "e1", liveCall: false }), false);
  assert.equal(eventsNeedReading("e2", { latest: "e1", liveCall: false }), true);
  assert.equal(eventsNeedReading("e1", { latest: null, liveCall: false }), true);
  assert.equal(eventsNeedReading(null, undefined), false, "none exist");
});

test("a live call keeps its line being read, because it changes with no new event", () => {
  assert.equal(eventsNeedReading("e1", { latest: "e1", liveCall: true }), true);
});

test("an older server, which says nothing, means read every time", () => {
  assert.equal(eventsNeedReading(undefined, { latest: "e1", liveCall: false }), true);
});

test("a channel is read when its head is past the watermark", () => {
  const a = "0190a000-0000-7000-8000-000000000000";
  const b = "0190b000-0000-7000-8000-000000000000";
  assert.equal(channelHasNews(a, b), true);
  assert.equal(channelHasNews(a, a), false);
  // The newest message was deleted: the head is behind what was read.
  assert.equal(channelHasNews(b, a), false);
  assert.equal(channelHasNews(null, a), true, "was empty, is not now");
  assert.equal(channelHasNews(null, null), false, "still empty");
  assert.equal(channelHasNews(a, undefined), true, "not listed: go and look");
});
