import { test } from "node:test";
import assert from "node:assert/strict";
import type { Call } from "../api/types";
import {
  ratesLine,
  cameraToggleTarget,
  audioPresetFor,
  decideScreenPress,
  overGrantStops,
  callerIsRinging,
  callKeyContext,
  cameraOnVisibility,
  hasLiveVideo,
  localMediaPatch,
  grantLine,
  echoLine,
  echoState,
  ERLE_CONVERGED_DB,
  ERLE_IDLE_DB,
  callNotice,
  DEFAULT_AUDIO_QUALITY,
  readAudioQualityPref,
  isAudioQuality,
  keyIndexFor,
  KEYRING_SIZE,
  micLine,
  micStatus,
  peerFlow,
  reduceRings,
  SILENT_ENERGY,
  liveVideoKeys,
  previewTileOf,
  nativeVideoLine,
  nextCameraId,
  showsVideoButton,
  tilesDrawAbovePage,
  videoDisabledReason,
  videoNeedsSwitch,
  subscriptionFor,
  largestTileSize,
  paceSubscription,
  SUBSCRIPTION_OFF_DELAY_MS,
  SUBSCRIPTION_REON_GAP_MS,
  videoJustStarted,
  videoLine,
  RING_TIMEOUT_MS,
  shouldJoinMuted,
  shouldRingAudibly,
  type Ring,
} from "./rules.js";

test("audio quality: studio by default, tiers validated as untrusted input, presets in bits per second", () => {
  assert.equal(DEFAULT_AUDIO_QUALITY, "studio");
  assert.equal(isAudioQuality("studio"), true);
  assert.equal(isAudioQuality("music"), true);
  assert.equal(isAudioQuality("musicHighQuality"), true);
  // A stored string that names an Object.prototype member is not a tier.
  assert.equal(isAudioQuality("toString"), false);
  assert.equal(isAudioQuality("hd"), false);
  assert.equal(isAudioQuality(24), false);
  assert.equal(isAudioQuality(null), false);
  assert.deepEqual(audioPresetFor("telephone"), { maxBitrate: 12_000 });
  assert.deepEqual(audioPresetFor("speech"), { maxBitrate: 24_000 });
  assert.deepEqual(audioPresetFor("musicHighQuality"), { maxBitrate: 96_000 });
  assert.deepEqual(audioPresetFor("studio"), { maxBitrate: 128_000 });
});

test("audio quality: a stored tier counts only once the picker chose it", () => {
  // The pre-2026-12-01 shape: a whole-object save wrote the default of the day.
  assert.equal(readAudioQualityPref({ audioQuality: "speech" }), DEFAULT_AUDIO_QUALITY);
  assert.equal(readAudioQualityPref({}), DEFAULT_AUDIO_QUALITY);
  assert.equal(readAudioQualityPref({ audioQuality: "telephone", audioQualityChosen: true }), "telephone");
  assert.equal(readAudioQualityPref({ audioQuality: "studio", audioQualityChosen: true }), "studio");
  // Chosen but not a tier is untrusted input like any other.
  assert.equal(readAudioQualityPref({ audioQuality: "hd", audioQualityChosen: true }), DEFAULT_AUDIO_QUALITY);
  assert.equal(readAudioQualityPref({ audioQuality: "speech", audioQualityChosen: "yes" }), DEFAULT_AUDIO_QUALITY);
});

test("keyIndexFor wraps epochs into the keyring and never goes negative", () => {
  assert.equal(keyIndexFor(0), 0);
  assert.equal(keyIndexFor(5), 5);
  assert.equal(keyIndexFor(KEYRING_SIZE), 0);
  assert.equal(keyIndexFor(KEYRING_SIZE + 3), 3);
  assert.equal(keyIndexFor(-1), KEYRING_SIZE - 1);
});

test("callKeyContext is the call id's UTF-8 bytes -- distinct calls, distinct keys", () => {
  assert.deepEqual([...callKeyContext("ab")], [0x61, 0x62]);
  assert.notDeepEqual([...callKeyContext("call-1")], [...callKeyContext("call-2")]);
});

const ring = (callId: string, now = 1_000): Ring => ({
  callId,
  conversationId: "conv",
  byUserId: "alice",
  receivedAt: now,
});

test("a ring adds once; a second frame for the same call is a no-op", () => {
  const once = reduceRings([], { type: "ring", callId: "c1", conversationId: "conv", byUserId: "alice", now: 1 });
  const twice = reduceRings(once, { type: "ring", callId: "c1", conversationId: "conv", byUserId: "alice", now: 2 });
  assert.equal(once.length, 1);
  assert.equal(twice.length, 1);
  assert.equal(twice[0]!.receivedAt, 1);
});

test("a state frame clears the ring when the call ended or when this user is in it", () => {
  const rings = [ring("c1")];
  assert.equal(
    reduceRings(rings, { type: "state", callId: "c1", status: "ended", participants: [], selfUserId: "bob" }).length,
    0,
  );
  // Answered elsewhere: bob's other device picked up.
  assert.equal(
    reduceRings(rings, {
      type: "state",
      callId: "c1",
      status: "active",
      participants: [{ userId: "alice", joined: true }, { userId: "bob", joined: true }],
      selfUserId: "bob",
    }).length,
    0,
  );
  // Somebody else answered a group call: bob is still being asked.
  assert.equal(
    reduceRings(rings, {
      type: "state",
      callId: "c1",
      status: "active",
      participants: [{ userId: "alice", joined: true }, { userId: "carol", joined: true }, { userId: "bob", joined: false }],
      selfUserId: "bob",
    }).length,
    1,
  );
  // A frame about another call leaves this ring alone.
  assert.equal(
    reduceRings(rings, { type: "state", callId: "c9", status: "ended", participants: [], selfUserId: "bob" }).length,
    1,
  );
});

const call = (over: Partial<Call> & { id: string }): Call => ({
  conversationId: "conv",
  kind: "call",
  status: "ringing",
  startedByUserId: "alice",
  startedAt: "2026-09-01T00:00:00.000Z",
  answeredAt: null,
  endedAt: null,
  endReason: null,
  participants: [
    { userId: "alice", deviceId: "a1", invitedAt: "x", answeredAt: "x", declinedAt: null, joinedAt: null, leftAt: null },
    { userId: "bob", deviceId: null, invitedAt: "x", answeredAt: null, declinedAt: null, joinedAt: null, leftAt: null },
  ],
  ...over,
});

test("a snapshot keeps only calls this user is merely invited to, preserving known timestamps", () => {
  const existing = [ring("c1", 500)];
  const next = reduceRings(existing, {
    type: "snapshot",
    calls: [
      call({ id: "c1" }),
      call({ id: "c2" }),
      call({ id: "c3", status: "active" }),
      call({ id: "c4", startedByUserId: "bob" }),
      call({
        id: "c5",
        participants: [
          { userId: "bob", deviceId: null, invitedAt: "x", answeredAt: null, declinedAt: "x", joinedAt: null, leftAt: null },
        ],
      }),
    ],
    selfUserId: "bob",
    now: 9_000,
  });
  assert.deepEqual(next.map((r) => r.callId), ["c1", "c2"]);
  assert.equal(next[0]!.receivedAt, 500); // kept
  assert.equal(next[1]!.receivedAt, 9_000); // new
});

test("dismiss and tick", () => {
  assert.equal(reduceRings([ring("c1")], { type: "dismiss", callId: "c1" }).length, 0);
  const old = ring("old", 0);
  const fresh = ring("fresh", 40_000);
  const kept = reduceRings([old, fresh], { type: "tick", now: RING_TIMEOUT_MS + 6_000 });
  assert.deepEqual(kept.map((r) => r.callId), ["fresh"]);
});

test("shouldRingAudibly: muted conversations and the ringtone switch silence, focus does not", () => {
  assert.equal(shouldRingAudibly({ conversationMuted: false, ringtoneEnabled: true }), true);
  assert.equal(shouldRingAudibly({ conversationMuted: true, ringtoneEnabled: true }), false);
  assert.equal(shouldRingAudibly({ conversationMuted: false, ringtoneEnabled: false }), false);
  assert.equal(shouldRingAudibly({ conversationMuted: false, ringtoneEnabled: true, dnd: true }), false);
});

test("shouldJoinMuted: calls never; rooms follow the preference, Automatic follows the server", () => {
  assert.equal(shouldJoinMuted({ kind: "call", preference: "muted", serverJoinMuted: true }), false);
  assert.equal(shouldJoinMuted({ kind: "room", preference: "auto", serverJoinMuted: true }), true);
  assert.equal(shouldJoinMuted({ kind: "room", preference: "auto", serverJoinMuted: false }), false);
  assert.equal(shouldJoinMuted({ kind: "room", preference: "unmuted", serverJoinMuted: true }), false);
  assert.equal(shouldJoinMuted({ kind: "room", preference: "muted", serverJoinMuted: false }), true);
});

test("callerIsRinging: a callee already in the room at connect is an answer (W-58)", () => {
  // The rig's case: the peer answered ~2.0 s after Start, the caller's
  // connect took ~2.3 s, so the join answer still said "ringing" but the
  // roster at connect already held the peer. No event follows for somebody
  // present at connect, so this read is the only chance to stop ringing.
  assert.equal(callerIsRinging({ kind: "call", status: "ringing", othersInRoom: 1 }), false);
});

test("callerIsRinging: an answer's frame heard during the connect is an answer (W-58)", () => {
  // The callee answered, the frame arrived while connecting, and their own
  // connect to the SFU is still in flight: the room is empty, the status is not.
  assert.equal(callerIsRinging({ kind: "call", status: "active", othersInRoom: 0 }), false);
});

test("callerIsRinging: rings while nobody has answered and nobody is in", () => {
  assert.equal(callerIsRinging({ kind: "call", status: "ringing", othersInRoom: 0 }), true);
});

test("callerIsRinging: never for a room, never for an ended call", () => {
  assert.equal(callerIsRinging({ kind: "room", status: "ringing", othersInRoom: 0 }), false);
  assert.equal(callerIsRinging({ kind: "room", status: "active", othersInRoom: 0 }), false);
  assert.equal(callerIsRinging({ kind: "call", status: "ended", othersInRoom: 0 }), false);
});

test("callerIsRinging: in a group call, the first answer stops the ringback", () => {
  // Parity with the participant-joined path, which has always cleared the
  // flag on anybody's arrival: the caller is no longer waiting alone.
  assert.equal(callerIsRinging({ kind: "call", status: "ringing", othersInRoom: 2 }), false);
});

test("callNotice is per viewer", () => {
  const base = {
    startedByUserId: "alice",
    startedByName: "Alice",
    answeredAt: "2026-09-01T00:00:10.000Z",
    startedAt: "2026-09-01T00:00:00.000Z",
    endedAt: "2026-09-01T00:12:10.000Z",
    participantUserIds: ["alice", "bob"],
  };
  assert.equal(callNotice({ ...base, endReason: "hangup", selfUserId: "bob" }), "Alice called · 12 min");
  assert.equal(callNotice({ ...base, endReason: "hangup", selfUserId: "alice" }), "You called · 12 min");
  assert.equal(
    callNotice({ ...base, endReason: "hangup", answeredAt: "2026-09-01T00:12:00.000Z", selfUserId: "bob" }),
    "Alice called · under a minute",
  );
  assert.equal(callNotice({ ...base, endReason: "unanswered", answeredAt: null, selfUserId: "bob" }), "Missed call from Alice");
  assert.equal(callNotice({ ...base, endReason: "unanswered", answeredAt: null, selfUserId: "alice" }), "No answer");
  assert.equal(callNotice({ ...base, endReason: "declined", answeredAt: null, selfUserId: "bob" }), "Declined call");
  assert.equal(callNotice({ ...base, endReason: "cancelled", answeredAt: null, selfUserId: "bob" }), "Alice cancelled the call");
  assert.equal(callNotice({ ...base, endReason: "hangup", endedAt: null, selfUserId: "bob" }), "Alice called");
});

test("micStatus: a failure wins, then off > ended > system-muted > muted > on", () => {
  const base = { published: true, muted: false, systemMuted: false, ended: false, failure: null };
  assert.equal(micStatus(base), "on");
  assert.equal(micStatus({ ...base, muted: true }), "muted");
  assert.equal(micStatus({ ...base, systemMuted: true, muted: true }), "system-muted");
  assert.equal(micStatus({ ...base, ended: true, systemMuted: true }), "ended");
  assert.equal(micStatus({ ...base, published: false }), "off");
  assert.equal(micStatus({ ...base, published: false, failure: "refused" }), "refused");
  assert.equal(micStatus({ ...base, published: false, failure: "missing" }), "missing");
  assert.equal(micStatus({ ...base, published: false, failure: "failed" }), "failed");
});

test("micLine names the live-but-silent uplink, and only that, from the packet delta", () => {
  assert.equal(micLine("on", null), "on");
  assert.equal(micLine("on", 97), "on, sending");
  assert.equal(micLine("on", 0), "on, but nothing is leaving this device");
  assert.equal(micLine("muted", 0), "muted");
  assert.match(micLine("system-muted", 40), /silenced by the system/);
  assert.equal(micLine("missing", null), "no microphone found");
});

test("peerFlow tells nothing-arriving, unreadable, silent, not-playing and flowing apart", () => {
  const ok = { bytesDelta: 4_000, energyDelta: 0.02, encryptionErrorsDelta: 0, playing: true };
  assert.equal(peerFlow(ok), "flowing");
  assert.equal(peerFlow({ ...ok, bytesDelta: null }), "no-data");
  assert.equal(peerFlow({ ...ok, bytesDelta: 0 }), "nothing-arriving");
  // Bytes climb, errors climb, no decoded energy: the key is wrong.
  assert.equal(peerFlow({ ...ok, energyDelta: 0, encryptionErrorsDelta: 50 }), "arriving-unreadable");
  assert.equal(peerFlow({ ...ok, energyDelta: null, encryptionErrorsDelta: 50 }), "arriving-unreadable");
  // Errors at an epoch turn with sound still decoding are not a mismatch.
  assert.equal(peerFlow({ ...ok, encryptionErrorsDelta: 3 }), "flowing");
  assert.equal(peerFlow({ ...ok, energyDelta: SILENT_ENERGY / 10 }), "arriving-silent");
  assert.equal(peerFlow({ ...ok, playing: false }), "not-playing");
  // An engine without totalAudioEnergy still gets a verdict on the rest.
  assert.equal(peerFlow({ ...ok, energyDelta: null }), "flowing");
});

test("echo: a call joined with the canceller off says so, whatever the numbers read", () => {
  assert.equal(echoState({ echoReturnLoss: 0, echoReturnLossEnhancement: 0, disabled: true }), "off");
  assert.equal(echoState({ echoReturnLoss: -30, echoReturnLossEnhancement: 20, disabled: true }), "off");
  assert.match(echoLine({ echoReturnLoss: 0, echoReturnLossEnhancement: 0, disabled: true }), /off for this call/);
});

test("echo: ERLE names the canceller's state; missing numbers are unreported, never a fault", () => {
  assert.equal(echoState({ echoReturnLoss: null, echoReturnLossEnhancement: null }), "unreported");
  assert.equal(echoState({ echoReturnLoss: 20, echoReturnLossEnhancement: null }), "unreported");
  assert.equal(echoState({ echoReturnLoss: 20, echoReturnLossEnhancement: Number.NaN }), "unreported");
  assert.equal(echoState({ echoReturnLoss: 5, echoReturnLossEnhancement: 0 }), "idle");
  assert.equal(echoState({ echoReturnLoss: 5, echoReturnLossEnhancement: ERLE_IDLE_DB - 0.1 }), "idle");
  assert.equal(echoState({ echoReturnLoss: 5, echoReturnLossEnhancement: ERLE_IDLE_DB }), "converging");
  assert.equal(echoState({ echoReturnLoss: 5, echoReturnLossEnhancement: ERLE_CONVERGED_DB - 0.1 }), "converging");
  assert.equal(echoState({ echoReturnLoss: 5, echoReturnLossEnhancement: ERLE_CONVERGED_DB }), "converged");
  assert.equal(echoState({ echoReturnLoss: 5, echoReturnLossEnhancement: 40 }), "converged");

  assert.equal(
    echoLine({ echoReturnLoss: null, echoReturnLossEnhancement: null }),
    "canceller not reported by this browser",
  );
  assert.equal(
    echoLine({ echoReturnLoss: 7.6, echoReturnLossEnhancement: 18.2 }),
    "canceller converged (ERL 8 dB · ERLE 18 dB)",
  );
  assert.equal(
    echoLine({ echoReturnLoss: null, echoReturnLossEnhancement: 6 }),
    "canceller converging (ERL ? · ERLE 6 dB)",
  );
  assert.match(echoLine({ echoReturnLoss: 30, echoReturnLossEnhancement: 0.4 }), /^canceller idle -- headphones/);
});

// ---------------------------------------------------------------------------
// Video
// ---------------------------------------------------------------------------

test("a tile nobody can see asks for nothing at all", () => {
  for (const size of ["large", "small", "thumb", null] as const) {
    const off = subscriptionFor({
      visible: false,
      size,
      source: "camera",
      participants: 2,
      topLayerCallSize: 12,
    });
    // Not "low": unsubscribed. A tab with the stage closed should pull no
    // video, which is also the whole of the old-client sympathy answer.
    assert.equal(off, "off");
  }
});

test("a visible screen is high unless it is a thumbnail -- text at the low layer is a smear", () => {
  const base = { visible: true, source: "screen" as const, participants: 40, topLayerCallSize: 12 };
  // Past topLayerCallSize too: the cutoff is a camera rule.
  assert.equal(subscriptionFor({ ...base, size: "large" }), "high");
  assert.equal(subscriptionFor({ ...base, size: "small" }), "high");
  // Not yet measured reads as small: still readable, still high.
  assert.equal(subscriptionFor({ ...base, size: null }), "high");
  // A strip thumbnail cannot show the text at any layer; the 1440p layer is
  // ~8 Mbps to draw it at 200 px. The 720p backup layer instead (W-168).
  assert.equal(subscriptionFor({ ...base, size: "thumb" }), "low");
});

test("a visible camera is high only when drawn large, staged or not", () => {
  const base = { visible: true, source: "camera" as const, participants: 4, topLayerCallSize: 12 };
  assert.equal(subscriptionFor({ ...base, size: "large" }), "high");
  assert.equal(subscriptionFor({ ...base, size: "small" }), "low");
  assert.equal(subscriptionFor({ ...base, size: "thumb" }), "low");
  // Before any tile has measured itself: the low layer, as an unpinned
  // camera always got before stage 4.
  assert.equal(subscriptionFor({ ...base, size: null }), "low");
});

test("topLayerCallSize is enforced here and only here", () => {
  const base = { visible: true, size: "large" as const, source: "camera" as const, topLayerCallSize: 12 };
  // At the limit a large tile still gets the top layer.
  assert.equal(subscriptionFor({ ...base, participants: 12 }), "high");
  // Past it nobody asks for it, which dynacast turns into the sender not
  // encoding it -- no publisher-side republish anywhere.
  assert.equal(subscriptionFor({ ...base, participants: 13 }), "low");
  // Null is no cutoff.
  assert.equal(
    subscriptionFor({ ...base, participants: 500, topLayerCallSize: null }),
    "high",
  );
});

test("largestTileSize: whoever draws the track biggest decides", () => {
  assert.equal(largestTileSize([]), null);
  assert.equal(largestTileSize(["thumb"]), "thumb");
  assert.equal(largestTileSize(["thumb", "small"]), "small");
  assert.equal(largestTileSize(["small", "large", "thumb"]), "large");
  assert.equal(largestTileSize(new Set(["large", "small"] as const)), "large");
});

test("paceSubscription never lets an off and an on arrive close together", () => {
  const at = (now: number, input: Partial<Parameters<typeof paceSubscription>[0]>) =>
    paceSubscription({ want: "low", sent: null, sentAt: null, offWantedSince: null, now, ...input });

  // An unmount and a remount in one commit: the off waits, and the on that
  // follows it a frame later goes straight out, so the SDK never hears the off.
  assert.deepEqual(at(0, { want: "off", sent: "low", sentAt: -5000, offWantedSince: 0 }), {
    send: false,
    waitMs: SUBSCRIPTION_OFF_DELAY_MS,
  });
  assert.deepEqual(at(16, { want: "low", sent: "low", sentAt: -5000 }), { send: true });

  // Unwanted for the whole delay: now it is sent.
  assert.deepEqual(
    at(SUBSCRIPTION_OFF_DELAY_MS, { want: "off", sent: "low", sentAt: -5000, offWantedSince: 0 }),
    { send: true },
  );
  // Re-deciding partway through keeps the original deadline.
  assert.deepEqual(at(400, { want: "off", sent: "high", sentAt: -5000, offWantedSince: 0 }), {
    send: false,
    waitMs: SUBSCRIPTION_OFF_DELAY_MS - 400,
  });

  // A track never told anything is not "already off": the shell
  // auto-subscribed it, so its first off waits like any other.
  assert.equal(at(0, { want: "off", offWantedSince: 0 }).send, false);

  // Straight after a real off, the on waits out the gap...
  assert.deepEqual(at(300, { want: "low", sent: "off", sentAt: 0 }), {
    send: false,
    waitMs: SUBSCRIPTION_REON_GAP_MS - 300,
  });
  // ...and goes once it has passed.
  assert.deepEqual(at(SUBSCRIPTION_REON_GAP_MS, { want: "high", sent: "off", sentAt: 0 }), {
    send: true,
  });

  // Repeats are never swallowed: they are what reach a replaced publication.
  assert.deepEqual(at(10, { want: "off", sent: "off", sentAt: 0 }), { send: true });
  assert.deepEqual(at(10, { want: "low", sent: "low", sentAt: 0 }), { send: true });
  // The first request for a visible tile goes at once.
  assert.deepEqual(at(0, {}), { send: true });
});

test("cameraOnVisibility pauses a live camera and resumes only what it paused", () => {
  const hide = (cameraOn: boolean, paused: boolean): string =>
    cameraOnVisibility({ hidden: true, cameraOn, paused, platformPausesCapture: true });
  const show = (cameraOn: boolean, paused: boolean): string =>
    cameraOnVisibility({ hidden: false, cameraOn, paused, platformPausesCapture: true });

  assert.equal(hide(true, false), "pause");
  // Already paused, or never on: nothing to do.
  assert.equal(hide(true, true), "nothing");
  assert.equal(hide(false, false), "nothing");

  assert.equal(show(true, true), "resume");
  // Coming back must never start a camera nobody asked for.
  assert.equal(show(false, false), "nothing");
  assert.equal(show(true, false), "nothing");
});

test("cameraOnVisibility leaves a desktop camera running in the background", () => {
  // The pause exists for a platform that stops capture on its own. Where
  // nothing does, hiding the page must not take somebody's camera away
  // mid-call -- switching tabs to watch a shared screen is the ordinary
  // case, not an edge one (2026-09-08).
  assert.equal(
    cameraOnVisibility({
      hidden: true,
      cameraOn: true,
      paused: false,
      platformPausesCapture: false,
    }),
    "nothing",
  );

  // Only the pause is gated. A camera that somehow got paused still
  // resumes anywhere -- that is the recovery half of the rule.
  assert.equal(
    cameraOnVisibility({
      hidden: false,
      cameraOn: true,
      paused: true,
      platformPausesCapture: false,
    }),
    "resume",
  );
});

test("grantLine says what this call will carry, and says so when it will not", () => {
  assert.equal(
    grantLine({
      sources: ["camera", "screen"],
      camera: { maxHeight: 720, maxFps: 30 },
      screen: { maxHeight: 1080, maxFps: 15 },
    }),
    "Camera up to 720p · Screen up to 1080p at 15 fps",
  );
  // A source the grant does not carry is not a line reading "0p".
  assert.equal(
    grantLine({
      sources: ["camera"],
      camera: { maxHeight: 360, maxFps: 30 },
      screen: { maxHeight: 1080, maxFps: 15 },
    }),
    "Camera up to 360p",
  );
  assert.equal(grantLine(null), "no video on this call");
  assert.equal(grantLine({ sources: [], camera: null, screen: null }), "no video on this call");
});

test("videoLine degrades to what the browser actually reported", () => {
  assert.equal(
    videoLine({
      width: 1280,
      height: 720,
      fps: 29.7,
      codec: "H264",
      layer: "f",
      implementation: "VideoToolbox",
      limitedBy: "cpu",
    }),
    "1280×720 · 30 fps · H264 · layer f · VideoToolbox · limited by cpu",
  );
  // The stage-0 Chromium reported null for both implementation strings,
  // so a row must still say something with almost nothing in it.
  assert.equal(
    videoLine({
      width: 640,
      height: 360,
      fps: null,
      codec: null,
      layer: null,
      implementation: null,
      limitedBy: null,
    }),
    "640×360",
  );
  // "none" is the browser's word for "nothing is limiting this", which is
  // the good case and deserves no clause.
  assert.equal(
    videoLine({
      width: null,
      height: null,
      fps: null,
      codec: "VP8",
      layer: null,
      implementation: null,
      limitedBy: "none",
    }),
    "VP8",
  );
  assert.equal(
    videoLine({
      width: null,
      height: null,
      fps: null,
      codec: null,
      layer: null,
      implementation: null,
      limitedBy: null,
    }),
    "no reading yet",
  );
});

// -- the call bar's preview, and the chime ----------------------------------

const peer = (over: Partial<{
  identity: string;
  name: string;
  camera: boolean;
  cameraMuted: boolean;
  screen: boolean;
}> = {}) => ({
  identity: "a",
  name: "Ada",
  camera: false,
  cameraMuted: false,
  screen: false,
  ...over,
});

test("a preview never asks for the top layer, screen or not", () => {
  // The point of the flag: without it a screen is always `high`, which at
  // 96 pixels wide would pull a shared desktop's full resolution into a
  // thumbnail nobody can read.
  assert.equal(
    subscriptionFor({
      visible: true,
      size: "large",
      source: "screen",
      participants: 2,
      topLayerCallSize: 12,
      preview: true,
    }),
    "low",
  );
  assert.equal(
    subscriptionFor({
      visible: true,
      size: "large",
      source: "screen",
      participants: 2,
      topLayerCallSize: 12,
    }),
    "high",
  );
});

test("a preview that is not visible is still off", () => {
  assert.equal(
    subscriptionFor({
      visible: false,
      size: null,
      source: "camera",
      participants: 2,
      topLayerCallSize: 12,
      preview: true,
    }),
    "off",
  );
});

test("previewTileOf prefers a screen, then a live camera", () => {
  assert.equal(previewTileOf([]), null);
  assert.deepEqual(previewTileOf([peer({ camera: true })]), {
    identity: "a",
    name: "Ada",
    source: "camera",
  });
  assert.deepEqual(
    previewTileOf([peer({ camera: true }), peer({ identity: "b", name: "Bo", screen: true })]),
    { identity: "b", name: "Bo", source: "screen" },
  );
});

test("previewTileOf ignores a paused camera — there is nothing to see", () => {
  assert.equal(previewTileOf([peer({ camera: true, cameraMuted: true })]), null);
});

test("liveVideoKeys counts a camera and a screen separately", () => {
  assert.deepEqual(liveVideoKeys([peer({ camera: true, screen: true })]), [
    "a/camera",
    "a/screen",
  ]);
  assert.deepEqual(liveVideoKeys([peer({ camera: true, cameraMuted: true })]), []);
});

test("the chime is a transition, not a state", () => {
  assert.deepEqual(videoJustStarted([], ["a/camera"]), ["a/camera"]);
  // The same state read again is silent -- and the roster is read every
  // few seconds, so this is the property that stops it chiming forever.
  assert.deepEqual(videoJustStarted(["a/camera"], ["a/camera"]), []);
  // Turning off is not an event either.
  assert.deepEqual(videoJustStarted(["a/camera"], []), []);
  // A second person starting while the first is already on still sounds.
  assert.deepEqual(videoJustStarted(["a/camera"], ["a/camera", "b/camera"]), ["b/camera"]);
});

test("a camera returning from the background pause chimes again", () => {
  // Deliberate: from the listener's side there is something to look at
  // where a moment ago there was not, which is the whole message.
  assert.deepEqual(videoJustStarted([], ["a/camera"]), ["a/camera"]);
});

// -- which video buttons exist, and why ------------------------------------

const caps = (over: Partial<{ camera: boolean; screen: boolean; renderVideo: boolean }> = {}) => ({
  camera: true,
  screen: true,
  renderVideo: true,
  ...over,
});

test("a source the grant does not carry has no button at all", () => {
  // Nothing to explain: this call was never going to allow it.
  assert.equal(
    showsVideoButton(
      {
        capabilities: caps(),
        grant: { sources: ["camera"] },
        engineOverride: null,
        nativeEngine: false,
      },
      "screen",
    ),
    false,
  );
  assert.equal(
    showsVideoButton(
      { capabilities: caps(), grant: null, engineOverride: null, nativeEngine: false },
      "camera",
    ),
    false,
  );
});

test("a phone's screen button is hidden, because nothing here can fix it", () => {
  const phone = {
    capabilities: caps({ screen: false }),
    grant: { sources: ["camera", "screen"] as const },
    engineOverride: null,
    // No shell, so no second engine to rejoin through.
    nativeEngine: false,
  };
  assert.equal(showsVideoButton(phone, "screen"), false);
});

test("the native engine's buttons are shown live, and press as the switch", () => {
  const shell = {
    capabilities: caps({ camera: false, screen: false, renderVideo: false }),
    grant: { sources: ["camera", "screen"] as const },
    engineOverride: null,
    nativeEngine: true,
  };
  assert.equal(showsVideoButton(shell, "camera"), true);
  // One press, not two: the button is enabled and the press switches.
  assert.equal(videoDisabledReason(shell, "camera"), null);
  assert.equal(videoNeedsSwitch(shell, "camera"), true);
  assert.equal(videoNeedsSwitch(shell, "screen"), true);
  // A transport that can do the source itself never needs the switch.
  assert.equal(videoNeedsSwitch({ ...shell, capabilities: caps() }, "camera"), false);
});

test("a shell that renders and cannot capture keeps the button, and the press still switches", () => {
  // Windows after stage W3 (2026-09-10): it draws everybody else's tile
  // natively, shares a screen through its own picker, and has no camera.
  // Reading the old condition here -- shown only while it cannot render --
  // took the camera button off the bar entirely, which is worse than the
  // switch it replaced.
  const windows = {
    capabilities: caps({ camera: false, screen: true, renderVideo: true }),
    grant: { sources: ["camera", "screen"] as const },
    engineOverride: null,
    nativeEngine: true,
  };
  assert.equal(showsVideoButton(windows, "camera"), true);
  assert.equal(videoDisabledReason(windows, "camera"), null);
  assert.equal(videoNeedsSwitch(windows, "camera"), true);
  // The screen is captured in place: shown, enabled, and no switch.
  assert.equal(showsVideoButton(windows, "screen"), true);
  assert.equal(videoDisabledReason(windows, "screen"), null);
  assert.equal(videoNeedsSwitch(windows, "screen"), false);
});

test("rendering is not what decides the switch, and a phone proves it", () => {
  // The pair the three capabilities alone cannot tell apart: both render,
  // both are missing one source, neither has taken the override. Only
  // `nativeEngine` separates a way out from a permanently dead control.
  const shape = { camera: false, screen: true, renderVideo: true };
  const grant = { sources: ["camera", "screen"] as const };
  assert.equal(
    showsVideoButton(
      { capabilities: shape, grant, engineOverride: null, nativeEngine: true },
      "camera",
    ),
    true,
  );
  assert.equal(
    showsVideoButton(
      { capabilities: shape, grant, engineOverride: null, nativeEngine: false },
      "camera",
    ),
    false,
  );
});

test("once the switch has been taken, a still-incapable engine is disabled with the reason", () => {
  // Theoretical on today's transports (the webview engine renders), but
  // the two answers must not collapse into "switch again" for ever.
  const switched = {
    capabilities: caps({ camera: false, screen: false, renderVideo: false }),
    grant: { sources: ["camera"] as const },
    engineOverride: "webview" as const,
    // The switch put this call on the browser engine; there is no third.
    nativeEngine: false,
  };
  assert.equal(videoNeedsSwitch(switched, "camera"), false);
  assert.equal(
    videoDisabledReason(switched, "camera"),
    "Video runs through the browser engine on this device",
  );
});

test("a browser that simply cannot is told so, and differently", () => {
  const browser = {
    capabilities: caps({ screen: false }),
    grant: { sources: ["screen"] as const },
    engineOverride: null,
    nativeEngine: false,
  };
  assert.equal(videoDisabledReason(browser, "screen"), "This browser cannot share a screen");
  assert.equal(videoNeedsSwitch(browser, "screen"), false);
  assert.equal(
    videoDisabledReason(
      { capabilities: caps(), grant: null, engineOverride: null, nativeEngine: false },
      "camera",
    ),
    null,
  );
  // The camera half of the same sentence, which nothing pinned before.
  assert.equal(
    videoDisabledReason(
      {
        capabilities: caps({ camera: false }),
        grant: { sources: ["camera"] as const },
        engineOverride: null,
        nativeEngine: false,
      },
      "camera",
    ),
    "This browser cannot open a camera",
  );
});

test("the native tiles line says what was captured and what was drawn", () => {
  assert.equal(
    nativeVideoLine({ cameraFrames: null, screenFrames: null, tiles: 0, bound: 0, drawn: 0, dropped: 0 }),
    "no tiles",
  );
  assert.equal(
    nativeVideoLine({ cameraFrames: 312, screenFrames: null, tiles: 2, bound: 2, drawn: 640, dropped: 0 }),
    "camera 312 frames · 2 of 2 tiles bound · 640 drawn",
  );
  assert.equal(
    nativeVideoLine({ cameraFrames: null, screenFrames: 40, tiles: 1, bound: 0, drawn: 0, dropped: 3 }),
    "screen 40 frames · 0 of 1 tile bound · 0 drawn · 3 dropped",
  );
});

test("a tile's chrome goes outside it only where the shell draws over the page", () => {
  // The whole point of the predicate: both halves are needed, and each one
  // alone names a device that must keep the overlay.
  assert.equal(
    tilesDrawAbovePage({ capabilities: { renderVideo: true }, nativeEngine: true }),
    true,
  );
  // The browser engine renders *in* the page, so its chrome may overlay.
  assert.equal(
    tilesDrawAbovePage({ capabilities: { renderVideo: true }, nativeEngine: false }),
    false,
  );
  // A Windows shell before stage W3: on its own engine and drawing
  // nothing, so there is no tile to be covered by.
  assert.equal(
    tilesDrawAbovePage({ capabilities: { renderVideo: false }, nativeEngine: true }),
    false,
  );
  assert.equal(
    tilesDrawAbovePage({ capabilities: { renderVideo: false }, nativeEngine: false }),
    false,
  );
});

test("a flip with no saved camera moves off the default, which is listed first", () => {
  // The first flip on a fresh install used to reopen the camera in use.
  assert.equal(nextCameraId(["front", "back"], null), "back");
  assert.equal(nextCameraId(["front", "back", "usb"], null), "back");
});

test("a flip moves to the camera after the one in use, wrapping", () => {
  assert.equal(nextCameraId(["front", "back"], "front"), "back");
  assert.equal(nextCameraId(["front", "back"], "back"), "front");
  assert.equal(nextCameraId(["a", "b", "c"], "c"), "a");
});

test("a saved camera that is gone reads as the default", () => {
  assert.equal(nextCameraId(["front", "back"], "unplugged"), "back");
});

test("there is nothing to flip to with fewer than two cameras", () => {
  assert.equal(nextCameraId([], null), null);
  assert.equal(nextCameraId(["only"], "only"), null);
});

test("localMediaPatch: a moderator's mute and stop-video reach the buttons", () => {
  const state = { micMuted: false, camera: { on: true, paused: false }, screen: { on: false } };
  const idle = { mic: false, camera: false, screen: false };
  assert.deepEqual(
    localMediaPatch({ reading: { micOpen: false, camera: false, screen: false }, state, busy: idle }),
    { micMuted: true, camera: { on: false, paused: false } },
  );
});

test("localMediaPatch: the browser's Stop sharing clears the share", () => {
  const state = { micMuted: true, camera: { on: false, paused: false }, screen: { on: true } };
  assert.deepEqual(
    localMediaPatch({
      reading: { micOpen: false, camera: false, screen: false },
      state,
      busy: { mic: false, camera: false, screen: false },
    }),
    { screen: { on: false } },
  );
});

test("localMediaPatch: a reading that agrees changes nothing", () => {
  assert.equal(
    localMediaPatch({
      reading: { micOpen: true, camera: true, screen: true },
      state: { micMuted: false, camera: { on: true, paused: false }, screen: { on: true } },
      busy: { mic: false, camera: false, screen: false },
    }),
    null,
  );
});

test("localMediaPatch: a paused camera reads off and stays paused", () => {
  assert.equal(
    localMediaPatch({
      reading: { micOpen: true, camera: false, screen: false },
      state: { micMuted: false, camera: { on: true, paused: true }, screen: { on: false } },
      busy: { mic: false, camera: false, screen: false },
    }),
    null,
  );
});

test("localMediaPatch: a source the page is changing is left to that change", () => {
  const state = { micMuted: false, camera: { on: true, paused: false }, screen: { on: false } };
  assert.equal(
    localMediaPatch({
      reading: { micOpen: false, camera: false, screen: true },
      state,
      busy: { mic: true, camera: true, screen: true },
    }),
    null,
  );
  assert.deepEqual(
    localMediaPatch({
      reading: { micOpen: false, camera: false, screen: false },
      state,
      busy: { mic: true, camera: false, screen: false },
    }),
    { camera: { on: false, paused: false } },
  );
});

test("an over-grant frame turns off only the source the server muted", () => {
  const camera = overGrantStops("camera");
  assert.deepEqual([camera.camera, camera.screen], [true, false]);
  assert.match(camera.line, /camera/);
  const screen = overGrantStops("screen");
  assert.deepEqual([screen.camera, screen.screen], [false, true]);
  assert.match(screen.line, /screen share/);
  // An older server names no source: both off, in the old words.
  assert.deepEqual(overGrantStops(undefined), {
    camera: true,
    screen: true,
    line: "Your video exceeds this call's limit and was stopped.",
  });
});

test("a share press stops without asking, starts where the transport picks, and picks otherwise", async () => {
  let asked = 0;
  const list = (sources: { id: string; title: string; isScreen: boolean }[]) => () => {
    asked += 1;
    return Promise.resolve(sources);
  };
  const windows = [{ id: "screen:1", title: "Display 1", isScreen: true }];

  assert.deepEqual(await decideScreenPress(true, list(windows)), { action: "stop" });
  assert.equal(asked, 0);

  assert.deepEqual(await decideScreenPress(false, list([])), { action: "start" });
  assert.deepEqual(await decideScreenPress(false, list(windows)), {
    action: "pick",
    sources: windows,
  });
  assert.equal(asked, 2);
});

test("cameraToggleTarget: a second press while an on is settling turns it off", () => {
  assert.equal(cameraToggleTarget({ pending: true, rendered: false }), false);
  assert.equal(cameraToggleTarget({ pending: false, rendered: true }), true);
  assert.equal(cameraToggleTarget({ pending: null, rendered: false }), true);
  assert.equal(cameraToggleTarget({ pending: null, rendered: true }), false);
});

test("ratesLine words the device's rates and flags a mismatch", () => {
  assert.equal(ratesLine(null), null);
  assert.equal(ratesLine({ mic: null, playback: null, sounds: null }), null);
  assert.equal(
    ratesLine({ mic: 48000, playback: 48000, sounds: null }),
    "microphone 48 kHz · call player 48 kHz",
  );
  assert.equal(
    ratesLine({ mic: 48000, playback: 44100, sounds: 44100 }),
    "microphone 48 kHz · call player 44.1 kHz · sounds 44.1 kHz -- they differ",
  );
  assert.equal(ratesLine({ mic: 0, playback: 24000, sounds: null }), "call player 24 kHz");
});

test("hasLiveVideo: a camera turned off is not video, and a share is", () => {
  const person = { camera: false, cameraMuted: false, screen: false };
  assert.equal(hasLiveVideo(undefined), false);
  assert.equal(hasLiveVideo(person), false);
  assert.equal(hasLiveVideo({ ...person, camera: true }), true);
  assert.equal(hasLiveVideo({ ...person, camera: true, cameraMuted: true }), false);
  assert.equal(hasLiveVideo({ camera: true, cameraMuted: true, screen: true }), true);
});
