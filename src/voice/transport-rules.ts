// Pure decisions the transports share or that the native transport makes
// on the shell's behalf -- kept here, tested, and out of Rust on purpose
// (docs/prompts/native-media-plan.md §0, item 4: policy in TypeScript, mechanism
// in Rust). Nothing here imports a media SDK or the Tauri API.

import type { VideoQualityRequest } from "./rules";
import type {
  AudioKind,
  RoomEndpoint,
  TransportConnectionState,
  TransportEnd,
  VoiceQuality,
} from "./transport";

/**
 * The account behind a participant. The server puts `{ userId }` in each
 * participant's metadata (`services/voice.ts`); a participant with none,
 * or with something unparseable there, is named by their identity -- the
 * device id -- which is a poor stand-in but never blank.
 */
export function userIdFromMetadata(metadata: string | undefined, identity: string): string {
  try {
    const parsed = JSON.parse(metadata ?? "") as { userId?: unknown };
    if (typeof parsed.userId === "string") return parsed.userId;
  } catch {
    // Fall through.
  }
  return identity;
}

/**
 * The browser error name for a `VoiceError` code the shell reports, so that
 * `publishErrorMessage` and `session.ts`'s `micFailure` -- both of which
 * switch on a DOM error name -- say the same sentence whichever engine
 * produced the failure. Every native path that surfaces to a person goes
 * through here: the microphone, the camera and the screen.
 *
 * **A code with no case lands on the generic sentence**, which is how the
 * camera's two real refusals went unheard until 2026-09-13: the shell has
 * raised `camera_denied` and `no_camera` since macOS capture shipped, this
 * knew only the microphone's two codes, and a denied camera therefore told
 * the person "The camera could not be started." A new code in the shell
 * needs a case here, or it says nothing it knows.
 *
 * The microphone has no "refused": macOS does not fail a capture it has
 * denied, it delivers silence, so a refusal cannot be told apart from a
 * quiet room, and the shell raises no code for one (a `permission` case once
 * sat here for it; nothing ever emitted it). The camera is not like that --
 * AVFoundation reports the authorization status before a session starts, and
 * Windows will fail the source outright (there is no prompt there, only a
 * privacy setting), which is why `camera_denied` is a code.
 *
 * `SourceGoneError` is not a DOM name. No browser error means "the window
 * you picked has closed" -- `getDisplayMedia` picks and captures in one step
 * -- and our own picker made that reachable on Windows (capture.rs's
 * `screen_gone`), so it is given a name of its own for
 * `publishErrorMessage` to word.
 */
export function nativeErrorName(
  code: string,
): "NotFoundError" | "NotAllowedError" | "SourceGoneError" | "UnknownError" {
  switch (code) {
    case "no_microphone":
    case "no_camera":
      return "NotFoundError";
    case "camera_denied":
    // Cancelling the picker is a decision, not a fault, and
    // `publishErrorMessage` already words it as "refused or cancelled".
    case "screen_cancelled":
      return "NotAllowedError";
    case "screen_gone":
      return "SourceGoneError";
    default:
      return "UnknownError";
  }
}

/**
 * Whether a refused `voice_connect` should close whatever call the shell
 * holds. It should not when the refusal is `already_connected`: that call --
 * running, or still connecting -- is not this transport's but the page's
 * before a reload, which `session.ts`'s join-time check adopts or closes by
 * its own rule. Closing it here would end it with no leave sent, or, with its
 * connect still in flight, cancel it in the shell (`voice_disconnect`
 * honours an in-flight connect). Any other refusal is this connect's own,
 * and closing is the tidy-up.
 */
export function connectFailureClosesShell(code: string | null): boolean {
  return code !== "already_connected";
}

/**
 * The input device "Default" means when it is chosen in the middle of a
 * call, from one engine's list: the id to switch the live call to, or null
 * when this list cannot say which device the platform's default is.
 *
 * In order: the default a shell reports outright (`defaultInput`, for a
 * shell whose list has no entry for it); the entry whose id *is* `default`
 * (Chromium's enumeration, and the macOS shell's, whose device module lists
 * the default as a device of its own under that id); and otherwise the first input, which is
 * the default in Safari's and Firefox's enumerations (livekit-client makes
 * the same assumption when a default moves). `firstIsDefault` is false for a
 * list where the first entry is only the first -- the Windows shell's -- and
 * there the answer is null rather than a guess.
 */
export function defaultInputId(input: {
  inputs: readonly { deviceId: string }[];
  defaultInput?: string | null;
  firstIsDefault: boolean;
}): string | null {
  if (input.defaultInput) return input.defaultInput;
  if (input.inputs.some((device) => device.deviceId === "default")) return "default";
  if (!input.firstIsDefault) return null;
  return input.inputs[0]?.deviceId || null;
}

/**
 * What a listener's volume for somebody means natively -- two things, sent
 * together. The track is *enabled* only above silence: a disabled track
 * costs no decoding, and zero is the one value that must mean what it says
 * whatever the gain does. The *gain* is the volume itself, in WebRTC's
 * receive-stream range, where 1.0 is unity: the slider is never allowed to
 * make anybody louder than they sent themselves, so it is clamped to unity
 * even though WebRTC would take up to 10. (Before the fork's set_volume
 * existed, the enable flag was the whole story and anything above silence
 * played at full volume; the plan's §3.1.)
 */
export function playbackEnabledFor(volume: number): boolean {
  return volume > 0;
}

export function nativeGainFor(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1, volume));
}

/** The SDK's frame-cryption states that mean a frame did not open. */
const ENCRYPTION_FAILURES: ReadonlySet<string> = new Set([
  "EncryptionFailed",
  "DecryptionFailed",
  "MissingKey",
  "InternalError",
]);

export function isEncryptionFailure(state: string): boolean {
  return ENCRYPTION_FAILURES.has(state);
}

export function qualityFromWord(word: string): VoiceQuality {
  switch (word) {
    case "excellent":
    case "good":
    case "poor":
    case "lost":
      return word;
    default:
      return "unknown";
  }
}

export function connectionFromWord(word: string): TransportConnectionState | null {
  switch (word) {
    case "connected":
    case "reconnecting":
    case "disconnected":
      return word;
    default:
      return null;
  }
}

// -- a room the SFU no longer holds --------------------------------------------
//
// Every room is created by the server with its call row (`auto_create` is
// off on every SFU config in deploy/livekit/), so a room that is gone never
// comes back: an SFU restart forgets every room and everybody in it, and a
// room that closed on its own timers is closed. A transport reconnecting to
// one can only fail. livekit-client knows this -- its reconnect asks the SFU's
// `rtc/validate` why the socket was refused and stops at "requested room does
// not exist" -- while the Rust SDK treats that 404 as retryable and spends
// ten attempts, about a minute, before it gives up (row D-75).
//
// And the SFU sends nobody's `participant_left` for a room it forgot, so the
// server never hears that this device left. The page has to say it.

/** What the SFU's `rtc/validate` answered for this call's token. */
export type RoomProbeVerdict =
  /** The room does not exist: terminal, and the server must be told. */
  | "gone"
  /** The token is good and the room exists: a reconnect can still land. */
  | "present"
  /** 401 or 403: the token expired or was refused. The SDK stops on this
   *  itself, and it says nothing about the room. */
  | "refused"
  /** No answer, or one this rule does not read (a 5xx, a proxy's 404). */
  | "unknown";

/**
 * The validate URL for a call's SFU URL and token, as livekit-client builds
 * it: the scheme made HTTP, `rtc/validate` appended to whatever path the URL
 * already has, and the token as `access_token`.
 *
 * The token rides in the query string because that is how livekit-client
 * sends it on every connect, so this adds no exposure; a header would make
 * the request non-simple and cost a CORS preflight the SFU was never asked
 * to answer. It goes only to the SFU the token was minted for, never to our
 * server, whose request log is why CLAUDE.md keeps secrets out of query
 * strings.
 */
export function roomProbeUrl(url: string, token: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  switch (parsed.protocol) {
    case "wss:":
    case "https:":
      parsed.protocol = "https:";
      break;
    case "ws:":
    case "http:":
      parsed.protocol = "http:";
      break;
    default:
      return null;
  }
  const base = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
  parsed.pathname = `${base}rtc/validate`;
  parsed.search = "";
  parsed.hash = "";
  parsed.searchParams.set("access_token", token);
  return parsed.toString();
}

/**
 * Reads one validate answer. Only the SFU's own sentence makes a 404 "gone",
 * exactly as livekit-client decides it: a 404 without it is a path the SFU
 * does not serve (an old server, a proxy in front), and reading that as a
 * dead room would end calls that are fine.
 */
export function roomProbeVerdict(status: number, body: string): RoomProbeVerdict {
  if (status >= 200 && status < 300) return "present";
  if (status === 404 && body.includes("requested room does not exist")) return "gone";
  if (status === 401 || status === 403) return "refused";
  return "unknown";
}

/**
 * The disconnect reasons that mean the SFU told this device to go for a
 * reason somebody else already knows: our server removed it or deleted the
 * room (`removeParticipant`, `deleteRoom`), the SFU closed the room on its
 * own timers and sends `room_finished`, another connection took the
 * identity, or this device asked. After one of these there is nothing to ask
 * and nothing to tell the server.
 *
 * Everything else -- no reason, a server shutdown, a signal close, a join
 * failure, a timeout -- leaves the room's fate unknown. The transport reports
 * the end at once and hands the session what it needs to keep asking
 * `rtc/validate` afterwards (`roomFollowUpStep`). Asking is harmless: a room
 * that still exists answers "present" and the page leaves as it always did.
 *
 * Spelled as each SDK spells it: livekit-client's `PARTICIPANT_REMOVED`, the
 * Rust SDK's `ParticipantRemoved` (the shell sends `{reason:?}`); both fold
 * to one key.
 */
const TOLD_DISCONNECTS = new Set([
  "clientinitiated",
  "duplicateidentity",
  "participantremoved",
  "roomdeleted",
  "roomclosed",
]);

export function disconnectWasTold(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return TOLD_DISCONNECTS.has(reason.replace(/[^a-z]/gi, "").toLowerCase());
}

/**
 * The end a transport reports when the SDK gave up by itself, with `reason`
 * as the SDK spells it: nothing to ask after a reason somebody was told,
 * otherwise the session's follow-up gets the call's endpoint. Never
 * `roomGone`: only an answer the transport already holds says that.
 */
export function transportEndFor(
  reason: string | null | undefined,
  endpoint: RoomEndpoint | null,
): TransportEnd {
  if (!endpoint || disconnectWasTold(reason)) return { roomGone: false, unsettled: null };
  return { roomGone: false, unsettled: { endpoint, sfuStopping: disconnectSfuStopping(reason) } };
}

/** How long a reconnect runs before the native transport first asks whether
 *  the room still exists, and how often it asks again. The first wait lets a
 *  resume after a network blip land without a request; the SDK's own attempts
 *  run for about a minute, and an SFU restart takes ten seconds or so before
 *  it can answer at all (rig, 2026-09-27). */
export const ROOM_PROBE_FIRST_MS = 2_000;
export const ROOM_PROBE_EVERY_MS = 5_000;
/** One validate request's bound: an SFU that is still down never answers. */
export const ROOM_PROBE_TIMEOUT_MS = 4_000;

/**
 * The disconnect reasons that say the SFU itself was going away: a graceful
 * stop sends every participant `SERVER_SHUTDOWN` (the Rust SDK's
 * `ServerShutdown`) while it is still running. The room is lost with the
 * process, but a probe sent the moment that leave arrives can still find it
 * (the SFU has not finished stopping) or find nothing listening at all. So
 * after this reason an early "present" is not believed; see
 * `roomFollowUpStep`.
 */
export function disconnectSfuStopping(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return reason.replace(/[^a-z]/gi, "").toLowerCase() === "servershutdown";
}

/**
 * After a call ended with nobody told, how often the session asks the SFU
 * whether the room still exists, and for how long. The asking starts when the
 * transport gives up, which is already the client's own retry budget (about
 * 45 s for livekit-client, about 62 s for the Rust SDK) into an outage, so
 * five more minutes covers an SFU host's reboot as well as a container
 * restart. Past that the server's sweep is the backstop, and it gives a room
 * the SFU does not hold an hour (`server/src/services/voice-rules.ts`).
 */
export const ROOM_FOLLOW_UP_EVERY_MS = 5_000;
export const ROOM_FOLLOW_UP_FOR_MS = 5 * 60_000;

/** What the session does with one follow-up answer. */
export type RoomFollowUpStep =
  /** The room is gone: tell the server this device left. */
  | "leave"
  /** Stop asking and tell nobody: the room is there (its SFU will send this
   *  device's `participant_left` itself), or the token was refused and no
   *  later answer can say anything, or time ran out. */
  | "stop"
  /** Ask again after `ROOM_FOLLOW_UP_EVERY_MS`. */
  | "again";

/**
 * One step of the follow-up. `elapsedMs` counts from the end of the call;
 * `sfuStopping` is `disconnectSfuStopping` of its reason.
 *
 * "present" ends the asking, except while the SFU said it was stopping: then
 * a room that answers is one the stopping process has not dropped yet, and
 * the next answers settle it (gone once it restarts, or a room that stays
 * present, which the bound lets go of). Treating "present" as final there
 * would lose the leave in exactly the forced-stop case.
 */
export function roomFollowUpStep(
  verdict: RoomProbeVerdict,
  elapsedMs: number,
  sfuStopping: boolean,
): RoomFollowUpStep {
  if (verdict === "gone") return "leave";
  if (verdict === "refused") return "stop";
  if (verdict === "present" && !sfuStopping) return "stop";
  return elapsedMs + ROOM_FOLLOW_UP_EVERY_MS <= ROOM_FOLLOW_UP_FOR_MS ? "again" : "stop";
}

/**
 * A stored device id is only worth sending if the shell can still see it:
 * one saved from the webview's `enumerateDevices` lives in a different id
 * space entirely, and one saved natively may have been unplugged since.
 * Null means the platform default, which is what either case deserves.
 */
export function knownDeviceId(
  id: string | null,
  devices: readonly { deviceId: string }[],
): string | null {
  // Falsy rather than `=== null`, because the empty string is a real value
  // here and it is not an id. Before microphone permission is granted a
  // browser's `enumerateDevices` answers with every `deviceId` blank -- so an
  // empty stored id would *match* one of those entries and be handed on as an
  // exact constraint, which is an OverconstrainedError on a machine whose
  // microphone is fine.
  if (!id) return null;
  return devices.some((device) => device.deviceId === id) ? id : null;
}

/** What the native transport asks of the shell's playout after the output
 *  list, the Windows default output, or the person's choice changed. */
export type PlayoutMove =
  | { kind: "stay" }
  | { kind: "follow-default" }
  | { kind: "device"; deviceId: string };

/**
 * Where a call's playout should go now (rows D-72, D-73).
 *
 * - The shell does not report a default (`defaultOutput` undefined: macOS,
 *   or a shell older than this rule): **stay**. Such a shell leaves playout
 *   to the platform, and this rule does not second-guess it.
 * - The person chose a speaker and it is in the list: **stay** on it -- or,
 *   if playout had fallen back to the default while it was gone, go **back**
 *   to it. It is still their choice; the preference is never rewritten.
 * - Nothing chosen, or the choice is not in the list (unplugged, or an id
 *   from the webview's id space): **follow the default**. That covers a
 *   Windows default changed mid-call, the device playing being unplugged,
 *   and an output appearing in a call that began with none (`defaultOutput`
 *   null until then). The shell does nothing when playout is already there,
 *   so asking on every change is cheap.
 */
export function playoutAfterDeviceChange(input: {
  chosen: string | null;
  outputs: readonly { deviceId: string }[];
  defaultOutput: string | null | undefined;
  following: boolean;
}): PlayoutMove {
  if (input.defaultOutput === undefined) return { kind: "stay" };
  const chosen = knownDeviceId(input.chosen, input.outputs);
  if (chosen !== null) return input.following ? { kind: "device", deviceId: chosen } : { kind: "stay" };
  return { kind: "follow-default" };
}

/** One reading of the shell's outputs, as far as playout cares. */
export type PlayoutReading = {
  outputs: readonly { deviceId: string }[];
  defaultOutput?: string | null;
};

/**
 * Whether a later reading of the shell's devices could move playout
 * compared with an earlier one: the Windows default changed, or the output
 * list did -- in order, since the shell selects the default by its index
 * in that list and re-selects when the index shifts (`voice/playout.rs`).
 * Inputs are not playout's business.
 *
 * The native transport's catch-up after connect: the shell's poller emits
 * `voice-devices` only when a reading differs from its last, and the page
 * listens only once `voice_connect` has returned, so a change inside the
 * connect is emitted to nobody and never repeated. Reading again once the
 * listener exists, and asking `playoutAfterDeviceChange` only when this
 * says the reading moved, recovers it without asking the shell anything on
 * a connect where nothing changed.
 */
export function playoutReadingChanged(before: PlayoutReading, after: PlayoutReading): boolean {
  if (before.defaultOutput !== after.defaultOutput) return true;
  if (before.outputs.length !== after.outputs.length) return true;
  return before.outputs.some((device, i) => device.deviceId !== after.outputs[i]?.deviceId);
}

// ---------------------------------------------------------------------------
// Video (docs/prompts/video-execution-handoff.md §3)
// ---------------------------------------------------------------------------

/**
 * The publish codec, and the one line standing between this application
 * and a camera that appears to work and sends nothing.
 *
 * Stage 0 measured it (`docs/prompts/video-plan.md` §9.1): livekit-client's
 * E2EE worker throws for AV1 *before* the try that wraps the encryption,
 * so the transform callback rejects, the whole TransformStream errors, and
 * no frame is ever enqueued again -- while the encoder upstream carries on
 * encoding. The publisher sees a healthy publication and a perfect local
 * preview; `bytesSent` stays at 0 and nothing whatsoever leaves the
 * machine. One error is logged and then the pipeline is simply dead.
 *
 * So this is a function with a test rather than a literal at the call
 * site: the day the codec becomes configurable -- a setting, a per-account
 * override, an experiment -- the refusal has to already be here, because
 * the alternative is somebody discovering it as "my camera does not work
 * for anyone". H.264 also happens to be the right answer on its own
 * merits (hardware encode on every phone, no browser that cannot decode
 * it), and VP8 and VP9 both survived the same measurement if it ever
 * disappoints on a handset.
 */
export function videoCodecFor(e2ee: boolean): "h264" {
  // Unconditional today, and the parameter is not decoration: it is where
  // the AV1 branch would go the moment a readable hub wants it (the plan's
  // §10.1 keeps that option open, and nothing encrypts frames there).
  void e2ee;
  return "h264";
}

/** A resolved grant, as `videoOptionsFor` needs to read it. */
export type VideoGrantLimits = {
  sources: readonly ("camera" | "screen")[];
  camera: { maxHeight: number; maxFps: number } | null;
  screen: { maxHeight: number; maxFps: number } | null;
};

/** The person's own camera tier (prefs.ts), in heights. */
const TIER_HEIGHT: Readonly<Record<"auto" | "standard" | "hd", number>> = {
  // Auto is deliberately not "whatever the grant allows": 1080p on a
  // laptop battery is a heat decision nobody made, and 720 is where a
  // camera stops looking better and starts costing more. Asking for HD is
  // how somebody makes that decision on purpose.
  auto: 720,
  standard: 360,
  hd: Number.POSITIVE_INFINITY,
};

/**
 * The camera ceiling this device will actually ask for: the person's tier,
 * never above the grant. The grant is the authority in both directions --
 * a tier cannot raise it, and a tier below it is honoured, which is what
 * makes "standard" mean something on a slow link.
 */
export function cameraCeilingFor(
  granted: { maxHeight: number; maxFps: number } | null,
  tier: "auto" | "standard" | "hd",
): { maxHeight: number; maxFps: number } | null {
  if (!granted) return null;
  return { ...granted, maxHeight: Math.min(granted.maxHeight, TIER_HEIGHT[tier]) };
}

/**
 * Past how many people in the call a screen drops one height step.
 *
 * The plan's §2 audience rule, and the number is a *default to revisit on
 * the first measurement*, not a measured constraint: a screen at 1080p is
 * the single most expensive thing on the SFU (about 3 Mbps at 15 fps and 5 at 30, per
 * the plan's §6) and it is fanned out to everybody, so the cost is linear
 * in the audience while the benefit is not. Twelve is the same number the
 * seeded policy uses for `topLayerCallSize`, deliberately: one call size
 * past which this application stops spending on fidelity.
 */
export const SCREEN_AUDIENCE_STEP = 12;

/** The height ladder a screen steps down through. 1440 since 2026-12-18
 *  (docs/prompts/av-quality-plan.md); 2160 is one more entry, deliberately
 *  not added until the Windows encoder has been read on real hardware. */
const SCREEN_HEIGHTS = [360, 720, 1080, 1440] as const;

type ScreenHeight = (typeof SCREEN_HEIGHTS)[number];
type ScreenFps = 15 | 30 | 60;

/**
 * The screen ceiling for a call of this size: the grant, dropped one step
 * where the audience is large.
 *
 * Evaluated **at publish time only** and never re-applied mid-share. A
 * republish is a black frame and a fresh key frame for every viewer, and
 * doing that because somebody joined would make a big call visibly worse
 * for everybody each time it grew. The person who starts sharing to forty
 * people gets the smaller screen; the person who was already sharing to
 * eleven keeps what they had.
 */
export function screenOptionsFor(
  granted: { maxHeight: number; maxFps: number } | null,
  audience: number,
): { maxHeight: number; maxFps: number } | null {
  if (!granted) return null;
  if (audience <= SCREEN_AUDIENCE_STEP) return granted;
  const index = SCREEN_HEIGHTS.findIndex((height) => height >= granted.maxHeight);
  // A ceiling below the bottom rung, or exactly it, has nowhere to go.
  if (index <= 0) return granted;
  return { ...granted, maxHeight: SCREEN_HEIGHTS[index - 1]! };
}

/**
 * The rung a screen ceiling asks for: the tallest height that fits, and a
 * frame rate of 60 where the ceiling allows 60, 30 where it allows more than
 * 15, and 15 otherwise. The frame rate has to be chosen here and not only
 * capped by `maxFramerate`, because the rung's frame rate is what goes into
 * `getDisplayMedia`'s constraints: a 15 fps rung captures at 15 whatever the
 * encoding allowed, and its bitrate is sized for half the frames. The 360p
 * rung stays at 15.
 */
export function screenRungFor(ceiling: { maxHeight: number; maxFps: number }): {
  height: ScreenHeight;
  fps: ScreenFps;
} {
  let height: ScreenHeight = 360;
  for (const rung of SCREEN_HEIGHTS) {
    if (rung <= ceiling.maxHeight) height = rung;
  }
  const fps: ScreenFps =
    height === 360 ? 15 : ceiling.maxFps >= 60 ? 60 : ceiling.maxFps > 15 ? 30 : 15;
  return { height, fps };
}

/**
 * Each rung's bitrate ceiling, in bits per second: **the one table**, which
 * both engines send (the native shell receives it in `voice_set_screen`'s
 * `maxBitrate` rather than keeping its own copy). The 720p and 1080p rows at
 * 15 and 30 fps are livekit-client's `ScreenSharePresets`, the numbers in use
 * before 2026-12-18 (the webview's 1080p 15 fps rung used the SDK's 2.5 Mbps,
 * the shell 3; it is 3 on both now). The 60 fps column and the 1440p row are
 * starting values from docs/prompts/av-quality-plan.md, H.264 on screen
 * content, to be revised against a reading. A ceiling, not a rate: a still
 * screen sends far less.
 */
const SCREEN_BITRATES: Readonly<Record<ScreenHeight, Readonly<Record<ScreenFps, number>>>> = {
  360: { 15: 400_000, 30: 400_000, 60: 400_000 },
  720: { 15: 1_500_000, 30: 2_000_000, 60: 3_500_000 },
  1080: { 15: 3_000_000, 30: 5_000_000, 60: 8_000_000 },
  1440: { 15: 5_000_000, 30: 8_000_000, 60: 12_000_000 },
};

/**
 * A screen's encoding under a ceiling: its rung's bitrate, and the ceiling's
 * own frame rate as the cap (a grant of 20 fps asks capture for the 30 fps
 * rung and encodes at most 20).
 */
export function screenEncodingFor(ceiling: { maxHeight: number; maxFps: number }): {
  maxBitrate: number;
  maxFramerate: number;
} {
  const rung = screenRungFor(ceiling);
  return {
    maxBitrate: SCREEN_BITRATES[rung.height][rung.fps],
    maxFramerate: Math.max(1, Math.min(ceiling.maxFps, rung.fps)),
  };
}

/** The heights and frame rates the share picker offers (360p is not one:
 *  it remains only as where a big call's audience step can land). */
export const SCREEN_CHOICE_HEIGHTS = [720, 1080, 1440] as const;
export const SCREEN_CHOICE_FPS = [15, 30, 60] as const;

/** A share's requested size: what the person picked, before the grant. */
export type ScreenQuality = {
  maxHeight: (typeof SCREEN_CHOICE_HEIGHTS)[number];
  maxFps: (typeof SCREEN_CHOICE_FPS)[number];
};

/** 1440p at 30 fps (av-quality-plan.md, D2 and D3); the grant and the
 *  display's own size lower it where they must. */
export const DEFAULT_SCREEN_QUALITY: ScreenQuality = { maxHeight: 1440, maxFps: 30 };

/** A stored choice is untrusted input: anything not on the menu is null. */
export function readScreenQuality(value: unknown): ScreenQuality | null {
  if (value === null || typeof value !== "object") return null;
  const { maxHeight, maxFps } = value as Record<string, unknown>;
  const height = SCREEN_CHOICE_HEIGHTS.find((option) => option === maxHeight);
  const fps = SCREEN_CHOICE_FPS.find((option) => option === maxFps);
  return height !== undefined && fps !== undefined ? { maxHeight: height, maxFps: fps } : null;
}

/**
 * What a share publishes at: the person's choice, never above what
 * `screenOptionsFor` allows for this grant and audience. Null where the
 * grant carries no screen. No choice (an older caller) is the grant itself.
 */
export function screenCeilingFor(
  granted: { maxHeight: number; maxFps: number } | null,
  audience: number,
  choice: ScreenQuality | null,
): { maxHeight: number; maxFps: number } | null {
  const allowed = screenOptionsFor(granted, audience);
  if (!allowed || !choice) return allowed;
  return {
    maxHeight: Math.min(allowed.maxHeight, choice.maxHeight),
    maxFps: Math.min(allowed.maxFps, choice.maxFps),
  };
}

/**
 * The picker's options under a grant: each height and frame rate the grant
 * reaches, and the remembered choice brought inside them (the tallest and
 * fastest allowed that does not exceed it). A list can be empty -- a hub
 * capped below 720p offers no height -- and the picker draws a row only
 * where there are two options to choose between. With no screen grant there
 * is nothing to offer.
 */
export function screenChoicesFor(
  granted: { maxHeight: number; maxFps: number } | null,
  choice: ScreenQuality,
): { heights: ScreenQuality["maxHeight"][]; fps: ScreenQuality["maxFps"][]; selected: ScreenQuality } | null {
  if (!granted) return null;
  const heights = SCREEN_CHOICE_HEIGHTS.filter((height) => height <= granted.maxHeight);
  const fps = SCREEN_CHOICE_FPS.filter((rate) => rate <= granted.maxFps);
  const lowestHeight = SCREEN_CHOICE_HEIGHTS[0];
  const lowestFps = SCREEN_CHOICE_FPS[0];
  const fitHeight = [...heights].reverse().find((height) => height <= choice.maxHeight);
  const fitFps = [...fps].reverse().find((rate) => rate <= choice.maxFps);
  return {
    heights,
    fps,
    selected: {
      maxHeight: fitHeight ?? heights[0] ?? lowestHeight,
      maxFps: fitFps ?? fps[0] ?? lowestFps,
    },
  };
}

/**
 * The grant as the transport wants it: a ceiling per source, present only
 * where the source is actually granted. Two shapes rather than one because
 * "may publish a camera" and "how big a camera" are different questions
 * and the SDK asks them in different places -- `canPublishSources` in the
 * token settles the first, and these numbers only ever narrow what the
 * client asks for.
 */
export function videoOptionsFor(
  grant: VideoGrantLimits | null,
  e2ee: boolean,
  tier: "auto" | "standard" | "hd" = "auto",
): { codec: "h264"; camera: { maxHeight: number; maxFps: number } | null; screen: { maxHeight: number; maxFps: number } | null } {
  const has = (source: "camera" | "screen"): boolean =>
    grant !== null && grant.sources.includes(source);
  return {
    codec: videoCodecFor(e2ee),
    camera: has("camera") ? cameraCeilingFor(grant?.camera ?? null, tier) : null,
    screen: has("screen") ? (grant?.screen ?? null) : null,
  };
}

/**
 * What a screen share's audio is captured with.
 *
 * All three switches **off**, and this is a requirement rather than a
 * preference (the maintainer, 2026-09-09): the browser's canceller,
 * suppressor and gain control are tuned for a voice in a room, and they
 * mangle music and dialogue — the suppressor hears a soundtrack as noise
 * and the gain control pumps it. There is also nothing for a canceller to
 * do here: this audio never went through a speaker, so there is no echo
 * path to model. Stereo is asked for because the material is usually
 * mixed for it and a screen share is the one place in a call where that
 * matters.
 *
 * Chromium may ignore any of these on a display capture; asking is still
 * right, and what it actually honours is a Windows row.
 *
 * `restrictOwnAudio` is requirement 3 — the share must not carry the call's
 * own incoming audio back to the far end — on the one webview path that can
 * meet it. Chromium on Windows 11 honours it: row S-01b (2026-09-15) read the
 * page's own tone leave the capture while another application's stayed, on a
 * source Chromium names `loopbackWithoutChrome`. Everywhere else it is
 * ignored rather than refused — Chromium drops it before Windows 11, and an
 * engine that does not know the name skips it — so asking costs nothing. It
 * is not needed in the desktop shell, which captures a Windows share natively.
 * Two things change for the person sharing in Chromium: the capture leaves
 * out *everything the browser plays*, another tab included (a tab's sound
 * still travels with a share of that tab), and Chrome words its checkbox
 * "Also share all audio outputs" because the capture then covers every
 * output device.
 */
export function screenAudioCapture(): {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  channelCount: number;
  restrictOwnAudio: boolean;
} {
  return {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 2,
    restrictOwnAudio: true,
  };
}

/**
 * What a screen share's audio is published with, in bits per second.
 *
 * `AudioPresets.musicHighQualityStereo`, mirrored by hand rather than
 * imported for the reason rules.ts states about every SDK number: this
 * file must not import livekit-client.
 *
 * The room's own audio defaults are wrong here in a way that is easy to
 * miss. They carry `dtx` — discontinuous transmission, which stops sending
 * during silence — and on speech that is free bandwidth, while on music it
 * audibly clips the quiet passages and the tails of notes. `red` is
 * redundant encoding, useful for a voice on a lossy link and pure overhead
 * on a stream nobody is straining to understand word by word. And a speech
 * bitrate is a quarter of what music needs.
 */
export const SCREEN_AUDIO_BITRATE = 128_000;

export function screenAudioPublish(): {
  dtx: boolean;
  red: boolean;
  forceStereo: boolean;
  maxBitrate: number;
} {
  return { dtx: false, red: false, forceStereo: true, maxBitrate: SCREEN_AUDIO_BITRATE };
}

/**
 * Which capturer a picked source came from, read back off its id.
 *
 * The shell prefixes every id it hands out (`screen:3` / `window:12345`)
 * because screens and windows are two different capturers with two
 * different id spaces, and because the kind is what decides the audio
 * mode below. Null for an id from nowhere — the transport refuses rather
 * than guessing, since guessing "screen" would capture the whole desktop's
 * sound for somebody who asked for one window.
 */
export function screenSourceKind(sourceId: string): "screen" | "window" | null {
  const separator = sourceId.indexOf(":");
  if (separator <= 0) return null;
  const word = sourceId.slice(0, separator);
  if (!/^\d+$/.test(sourceId.slice(separator + 1))) return null;
  return word === "screen" || word === "window" ? word : null;
}

/**
 * How a share's audio is captured, per what was picked.
 *
 * Two Win32 loopback modes, and the choice follows the thing being shared
 * rather than a preference. A **window** shares that application's sound
 * and nothing else, so the capture *includes* its process tree — measured
 * to follow a browser into the child process that actually renders its
 * audio (regression row S-05, run 3). A whole **screen** shares everything
 * you can hear, which must still not include the call itself, so the
 * capture *excludes* our own tree — our output measured at the floor,
 * 0.8 dB against a 110 dB self-test (S-05, run 2).
 *
 * Requirement 3 of `video-plan.md` §10.2 is met in both directions here:
 * excluding ourselves is what keeps a clean digital copy of the far end
 * from going back to them, and including one target is a narrower capture
 * still.
 */
export type ScreenAudioMode = "exclude-self" | "include-target";

export function screenAudioMode(sourceId: string): ScreenAudioMode {
  return screenSourceKind(sourceId) === "window" ? "include-target" : "exclude-self";
}

/**
 * The one sentence under the picker's audio checkbox.
 *
 * It changes with the highlighted source because the two modes really do
 * different things, and a checkbox labelled only *Share audio* would be
 * the same words for "this app" and "everything you hear". Kept beside the
 * mode it describes so the two cannot drift apart.
 */
export function screenAudioNote(sourceId: string): string {
  return screenAudioMode(sourceId) === "include-target"
    ? "Shares this app's sound, and nothing else — not the call, not your other apps."
    : "Shares everything you hear except this call.";
}

/**
 * Whether a native share asks the shell for its sound, and in which mode.
 *
 * With our own picker (Windows) the person's checkbox answers, and the mode
 * follows what they picked (`screenAudioMode`). With the OS's own sheet
 * (macOS: no choice reaches the page) there is no checkbox to read — the
 * sheet is the OS's and has none — so the sound is asked for **whenever the
 * shell says it can carry it** (the probe's `screenAudio`), which is our
 * picker's default too (the checkbox starts ticked, decision 3 of
 * screen-audio-handoff.md §9). The mode is then `exclude-self`, the safe
 * word: the macOS shell lets the sheet's filter decide what is heard and
 * leaves our own process out on every share (`excludesCurrentProcessAudio`,
 * row S-17), so the word is not acted on there, and absent it would mean the
 * same. A shell that does not say it can — older, or a Mac before 14 — is
 * never asked, so it never answers with a failed start.
 */
export function screenShareAudioAsk(
  choice: { sourceId: string; audio: boolean } | null | undefined,
  shellScreenAudio: boolean,
): { audio: boolean; audioMode: ScreenAudioMode | null } {
  if (choice) return { audio: choice.audio === true, audioMode: screenAudioMode(choice.sourceId) };
  return shellScreenAudio
    ? { audio: true, audioMode: "exclude-self" }
    : { audio: false, audioMode: null };
}

/**
 * How a per-person volume is keyed, now that a person can be two sources
 * of sound: their voice, and the audio of whatever they are sharing.
 *
 * A string key rather than a nested map because it is remembered in three
 * places — the session, both transports — and the awkward case is a volume
 * set for somebody whose track has not arrived yet, which a flat map
 * replays trivially. Pure, so the three cannot drift.
 */
export function volumeKey(userId: string, kind: AudioKind): string {
  return `${userId}/${kind}`;
}

/** A rectangle in CSS pixels, viewport origin -- `getBoundingClientRect`'s. */
export type Rect = { x: number; y: number; width: number; height: number };

/**
 * What the native transport tells the shell about one tile: the rect the
 * tile occupies, the rect it is clipped to, and whether any of it is on
 * screen.
 *
 * A native view is above the page and cannot be clipped by the page's
 * scroller, so the clip goes across the seam beside the frame: the shell
 * puts the video inside a container the size of the clip, offset by how
 * far the tile pokes out of it. The clip is the tile's nearest
 * `[data-video-clip]` ancestor's rect intersected with the viewport, or
 * the viewport alone. `visible` is false for a tile with no area, one
 * entirely outside its clip, or one whose clip is itself off screen --
 * the cases where the shell should draw nothing rather than a sliver.
 */
export function tileRect(
  frame: Rect,
  clip: Rect | null,
  viewport: { width: number; height: number },
): { frame: Rect; clip: Rect; visible: boolean } {
  const screen: Rect = { x: 0, y: 0, width: viewport.width, height: viewport.height };
  const clipped = intersect(clip ?? screen, screen);
  const shown = intersect(frame, clipped);
  const visible =
    frame.width > 0 && frame.height > 0 && shown.width > 0 && shown.height > 0;
  return { frame, clip: clipped, visible };
}

/**
 * The page's dedupe key for a tile report. The scale is part of it: the shell
 * sizes the native window in physical pixels, so a monitor move that changes
 * `devicePixelRatio` and leaves the CSS rects identical must still re-report
 * (row D-52; believed, the rig's four live scale changes all moved the rects).
 */
export function tileReportKey(
  measured: { frame: Rect; clip: Rect },
  visible: boolean,
  scale: number,
): string {
  return JSON.stringify([measured.frame, measured.clip, visible, scale]);
}

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

/**
 * Why a publish failed, in words the bar can show.
 *
 * The SFU refuses a source the token does not name by failing the
 * **publish**, not the join -- the call is already up and audible by then
 * -- so without this the camera button spins and stops with nothing said.
 * The browser's own refusals come through as the same DOMException names
 * getUserMedia raises, and `NotAllowedError` covers both a denied
 * permission and a screen picker the person dismissed, which is why that
 * wording has to fit both.
 */
export function publishErrorMessage(error: unknown, source: "camera" | "screen"): string {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  const thing = source === "camera" ? "camera" : "screen";
  // The device's own refusal first, by name. The SFU's refusal is matched on
  // its words, and a device refusal can use the same words: the Windows
  // shell once wrote `camera access is not allowed (creating the source
  // reader)`, which matched both patterns below and told a person with the
  // camera blocked in Windows' privacy settings that the call did not allow
  // video. An SFU refusal never carries a DOM refusal's name.
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return source === "camera"
        ? "Camera access was refused."
        : "Screen sharing was refused or cancelled.";
  }
  if (/permission|not allowed|insufficient/i.test(message) && /publish|source|track/i.test(message)) {
    return `This call does not allow ${thing} video.`;
  }
  switch (name) {
    case "SourceGoneError":
      return "The window or screen you chose is no longer there.";
    case "NotFoundError":
      return source === "camera" ? "No camera was found." : "No screen was available to share.";
    case "NotReadableError":
      return `The ${thing} is in use by another application.`;
    case "OverconstrainedError":
      return `The ${thing} cannot produce what this call asked for.`;
    default:
      return source === "camera"
        ? "The camera could not be started."
        : "The screen could not be shared.";
  }
}

/**
 * What the webview transport does with `subscriptionFor`'s answer for one
 * remote video publication.
 *
 * **`off` is never an unsubscribe here.** livekit-server never reuses a
 * media section for a WebKit subscriber (`ClientInfo.SupportsTransceiverReuse`
 * is `!isWebKit()`), so every subscription in Safari, or any WKWebView, adds
 * a section to the one PeerConnection that is never given back -- ~4.8 KB of
 * the resume message each time a tile left and re-entered the screen, until
 * the SFU refused a resume over 2 MB and the call fully reconnected
 * (`docs/prompts/resume-size-handoff.md` §8). The track stays subscribed and
 * `adaptiveStream` (on in this transport's Room) disables it while no visible
 * element shows it, which stops the SFU forwarding it -- the same saving,
 * and nothing renegotiates. `setEnabled` is deliberately not used: once
 * called it overrides `adaptiveStream`'s own pausing (a hidden tab's
 * included) for good.
 *
 * `subscribe` is asked for only when the publication is not wanted already
 * (`isDesired` false: something unsubscribed it), so a repeat `on` sends
 * nothing new. The native transport is not this path: its `off` and `on`
 * keep `paceSubscription`'s reasoning.
 */
export function webviewVideoSubscription(
  quality: VideoQualityRequest,
  isDesired: boolean,
): { subscribe: boolean; layer: "high" | "low" | null } {
  if (quality === "off") return { subscribe: false, layer: null };
  return { subscribe: !isDesired, layer: quality };
}

/**
 * Whether a screen is being shared, from its publication. A share that its
 * owner stops is unpublished; nobody mutes one. So a *muted* one was stopped
 * by the server -- a moderator's Stop video, or a share over the grant -- and
 * is over for everybody: no frames are coming. Read as live, the sharer's
 * button said "Stop sharing" over a share nobody received and everyone else
 * kept its black tile (rows W-98, W-100d, 2026-12-22).
 */
export function screenLive(publication: { isMuted: boolean } | undefined): boolean {
  return publication !== undefined && !publication.isMuted;
}
