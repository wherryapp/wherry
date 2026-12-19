// The media transport seam (docs/prompts/native-media-plan.md §4): what a
// voice session needs from "the thing that captures, encrypts, sends,
// receives and plays audio", written down as an interface so that there
// can be two of them -- the webview's (livekit-client, `transport-
// webview.ts`: browsers, the phone shells, and the desktop fallback) and,
// on desktop by default, one that lives in the Tauri shell. The same shape as `E2EProvider`, `Storage`, `Mailer`
// and `VoiceProvider`: one interface, implementations chosen in
// `index.ts`, and nothing else in the client imports the SDK.
//
// Three things about the shape, decided on purpose:
//
// - No DOM. The per-participant <audio> elements, `setSinkId` and the
//   autoplay policy are the webview implementation's business; this
//   interface speaks in participants and volumes.
// - `startPlayback` survives as a concept the native side answers with a
//   no-op, so the UI never asks which transport it has; `playbackBlocked`
//   simply never becomes true there.
// - The call key is a secret and an epoch, nothing more. How it becomes a
//   frame key (HKDF into the SDK's keyring at the epoch's index) is each
//   implementation's, and the derivation itself stays in keys.ts, which
//   imports no SDK at all.
//
// Everything here is plain data or a method; no livekit type may appear
// in this file.

import type { RouteRaw } from "./route";
import type { EchoReport, LocalMedia, VideoQualityRequest, VideoSource } from "./rules";
import type { ScreenQuality } from "./transport-rules";

// `VideoSource` and `VideoQualityRequest` live in rules.ts, beside the
// pure decision that produces one (`subscriptionFor`), and are re-exported
// here so a caller that only knows the seam does not have to know that.
// The direction of the dependency is the same as `EchoReport`'s and
// `keyIndexFor`'s: rules.ts is the leaf and imports no transport.
export type { LocalMedia, VideoQualityRequest, VideoSource } from "./rules";

/**
 * What this transport can actually do with video, asked after connect and
 * never inferred from a platform name.
 *
 * Three booleans rather than one because the native transport answers
 * them differently per platform, and each answer moved on its own date:
 * macOS captures and renders everything (stage 3N, 2026-09-08); Windows
 * captured a screen first (W1, 2026-09-09), drew received tiles next (W3,
 * 2026-09-10) and opened a camera last (W4, 2026-09-15), so it now answers
 * as macOS does and a shell built between those stages answers in between;
 * Linux does none of it. A source this transport cannot capture is not a
 * dead button — `rules.ts`'s `videoNeedsSwitch` turns the press into a
 * rejoin through the browser engine, for the one call.
 */
export type TransportCapabilities = {
  /** This transport can publish a camera. */
  camera: boolean;
  /** ... and a screen (getDisplayMedia present on the webview engine; the
   *  shell's own capture on the native one, macOS since 3N and Windows
   *  since W1). */
  screen: boolean;
  /** ... and can put a received video track on an element. */
  renderVideo: boolean;
  /** ... and can hand that element to the browser's picture-in-picture
   *  window (`requestPictureInPicture`). The webview engine where the
   *  browser has it; never the native one, whose pictures are not in the
   *  page (docs/prompts/call-layout-plan.md, stages 2 and 5). */
  pictureInPicture: boolean;
  /** ... and can put a received track in a window of its own that the
   *  shell creates (`popOut`): the native engine's picture-in-picture,
   *  where the pictures are not in the page (call-layout-plan.md stage 5).
   *  The page offers one *Picture in picture* entry when either this or
   *  `pictureInPicture` is true; this one decides which mechanism. */
  popOut: boolean;
};

/** What a pop-out window is asked to be. */
export type PopOutOptions = {
  /** The window's title: whose picture, and which (`Name · screen`). */
  title: string;
  /** Kept above other applications' windows. */
  onTop: boolean;
};

/** What a pop-out window reports back. */
export type PopOutEvents = {
  /** Its picture's height in device pixels, on open and on every resize,
   *  for the layer decision (`ui/voice/tile-size.ts`). */
  resized(heightDevicePx: number): void;
  /** The person closed it. The transport has already let go of it. */
  closed(): void;
};

/** An open pop-out window. */
export type PopOut = {
  /** Close it; safe to call twice and after `closed`. */
  close(): void;
  setOnTop(onTop: boolean): void;
};

/**
 * The publish ceilings for this call, already resolved by the server and
 * narrowed by `transport-rules.ts`'s `videoOptionsFor`. `codec` is pinned
 * to H.264 while frame encryption exists at all: AV1 is refused outright
 * by livekit-client's E2EE worker, and the refusal is silent from the
 * publisher's side (the plan's §9.1), which is why `videoCodecFor` is a
 * tested function rather than a literal at the call site.
 */
export type TransportVideoOptions = {
  codec: "h264";
  camera: { maxHeight: number; maxFps: number } | null;
  screen: { maxHeight: number; maxFps: number } | null;
};

/**
 * The microphone's processing switches. The webview implementation hands
 * them to the browser (getUserMedia constraints, so the browser's own
 * canceller, suppressor and gain control); the native one to WebRTC's
 * software audio processing module in the shell. Fixed for the call at
 * connect time on both.
 */
export type AudioProcessing = {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
};

export type TransportConnectOptions = {
  url: string;
  token: string;
  /** Frame encryption on (never for a public room). */
  e2ee: boolean;
  /** Opus ceiling for what this device sends, in bits per second. */
  maxBitrate: number;
  processing: AudioProcessing;
  /** `deviceId`s from enumerateDevices; null = the platform default. */
  micDeviceId: string | null;
  speakerDeviceId: string | null;
  /**
   * The first call key, in the keyring *before* the connection is made
   * so the first frames are not dropped against an empty ring. Required
   * when `e2ee` is true; later epochs arrive through `setEpochKey`.
   */
  key: { secret: Uint8Array; epoch: number } | null;
  /** Publish ceilings, from the join result's grant. Sizing the encoder
   *  at connect is the only moment simulcast layers can be chosen. */
  video: TransportVideoOptions;
  /**
   * An opaque note the page wants back if it is reloaded while this call
   * runs (`handoff.ts`). Only a transport whose call outlives the page keeps
   * it -- the native one, in the shell's memory; the webview's room dies
   * with the document, so it ignores this.
   */
  handoff: string | null;
};

export type TransportConnectionState = "connected" | "reconnecting" | "disconnected";

/**
 * A call a transport found already running when this page loaded: the native
 * engine's, which lives in the shell and survives a page reload. Everything
 * here is the shell's own reading at the moment it was asked.
 */
export type OrphanedCall = {
  handoff: string | null;
  state: TransportConnectionState;
  /** The SDK's reason, where the room ended while no page listened. */
  reason: string | null;
  endpoint: RoomEndpoint | null;
  /** The microphone is published and unmuted. */
  micOpen: boolean;
  /** A camera is capturing, and a screen is shared. */
  camera: boolean;
  screen: boolean;
};

/** What taking an orphaned call over needs from the page, decided there. */
export type AdoptOptions = {
  video: TransportVideoOptions;
  /** The speaker preference, as `connect` receives it. */
  speakerDeviceId: string | null;
};

/**
 * An orphaned call, and the two things a page can do with it (`handoff.ts`
 * decides which). `adopt` wires the transport to this page and answers with
 * a fresh reading, since the room may have moved on since `call` was read;
 * `discard` closes the room.
 */
export type OrphanedTransport = {
  call: OrphanedCall;
  adopt(
    options: AdoptOptions,
    events: TransportEvents,
  ): Promise<{ transport: VoiceTransport; call: OrphanedCall }>;
  discard(): Promise<void>;
};

/** Where a call's room can be asked about: the SFU URL and the latest token
 *  (`room-probe.ts`). */
export type RoomEndpoint = { url: string; token: string };

/**
 * What the transport learned about a `disconnected` it did not ask for. It
 * reports the end at once; it does not wait on the SFU to say more.
 *
 * `roomGone` is the SFU's own answer, already had, that this call's room no
 * longer exists (`transport-rules.ts`'s `roomProbeVerdict`): the SFU
 * restarted, which forgets every room and everybody in it, or the room
 * closed. No `participant_left` will ever reach the server for this device
 * then, so the session tells it.
 *
 * `unsettled` is set when the room's fate is unknown -- the reason is not one
 * somebody else already reported (`disconnectWasTold`) and nobody has asked
 * yet, or the SFU could not be reached. The session keeps asking there after
 * the call is gone from the screen (`roomFollowUpStep`), because the moment
 * a client gives up on an SFU that is down is exactly when it cannot answer.
 * `sfuStopping` is `disconnectSfuStopping` of the reason. Null with
 * `roomGone`, and after a reason that was told.
 */
export type TransportEnd = {
  roomGone: boolean;
  unsettled: { endpoint: RoomEndpoint; sfuStopping: boolean } | null;
};

/**
 * Which of somebody's audio tracks is meant.
 *
 * A screen share may carry its own audio, and from 2026-09-09 that is a
 * separate thing from a person's voice everywhere it could be confused:
 * separate volume (the maintainer's decision — turning a colleague down
 * must not turn down the film they are showing you), separate mute state,
 * and a diagnostics readout that describes the microphone rather than
 * whichever track happened to be first. Before this, both would have been
 * "their audio", and a screen with sound would have made a muted person
 * read as unmuted.
 */
export type AudioKind = "microphone" | "screen";

/** One remote participant as the transport sees them, one per device. */
export type TransportParticipant = {
  identity: string;
  /** The account behind the device; falls back to the identity. */
  userId: string;
  name: string;
  speaking: boolean;
  micMuted: boolean;
  /** Whether their tracks arrive frame-encrypted. */
  encrypted: boolean;
  /** Their screen share carries audio as well as picture: a screen-audio
   *  publication that is not muted, since the native engine mutes rather
   *  than unpublishes one when a share stops (row S-18). Never folded into
   *  `micMuted`; it has its own volume. */
  screenAudio: boolean;
  /** 0..1, the SFU's reading of their signal — the microphone's. */
  audioLevel: number;
  /** A camera publication exists for them, muted or not. The tile draws
   *  from this; whether it is *subscribed* is the viewer's own choice. */
  camera: boolean;
  screen: boolean;
  /**
   * That publication is muted -- which is what "camera off" and the
   * background pause both actually are.
   *
   * Worth stating because it is not what it looks like: livekit-client's
   * `setCameraEnabled(false)` **mutes** the publication and stops the
   * underlying device track; it does not unpublish (a *screen* share, by
   * contrast, is unpublished, which is why there is no muted screen). So a
   * peer whose camera is off still has a camera publication, and without
   * this flag their tile would be an indefinitely black rectangle instead
   * of an honest "camera paused" -- exactly the frozen-frame outcome the
   * plan's §2 set out to avoid.
   */
  cameraMuted: boolean;
};

/** What the session wants to hear about. Every handler is optional. */
export type TransportEvents = {
  /** Somebody joined; the session stops its own ringback on this. */
  participantJoined?: () => void;
  participantLeft?: () => void;
  /** Roster, mute, speaker or encryption status changed: re-read
   *  `participants()`. Speaker changes are throttled by the session. */
  rosterChanged?: () => void;
  speakersChanged?: () => void;
  /** `end` comes only with `disconnected`, and only once per call: a
   *  transport that reconnects to a room the SFU no longer holds reports it
   *  as terminal (`end.roomGone`) rather than retrying into it, and one that
   *  cannot tell says so (`end.unsettled`). */
  connection?: (
    state: TransportConnectionState,
    quality: VoiceQuality,
    end?: TransportEnd,
  ) => void;
  playbackChanged?: (blocked: boolean) => void;
  /** A frame this device could not open; `reason` is the SDK's word. */
  encryptionError?: (reason: string) => void;
  /** A video publication appeared or went: re-read `participants()` and
   *  re-attach. Separate from `rosterChanged` because a tile remounting
   *  is expensive where a name changing is not. */
  videoChanged?: () => void;
  /**
   * This device's own microphone, camera or screen changed: re-read
   * `localMedia()`. Fired for every change, the page's own included, and
   * there for the ones the page did not make -- a moderator's mute or
   * stop-video, and the browser's "Stop sharing" bar -- which otherwise
   * never reach the buttons (rules.ts's `localMediaPatch` decides).
   * Identical on both transports.
   */
  localChanged?: () => void;
};

export type VoiceQuality = "excellent" | "good" | "poor" | "lost" | "unknown";

/** The local microphone's flags, for rules.ts's `micStatus`. */
export type TransportMicReport = {
  published: boolean;
  muted: boolean;
  systemMuted: boolean;
  ended: boolean;
};

export type TransportPeerStats = {
  identity: string;
  bytesReceived: number | null;
  /** inbound-rtp totalAudioEnergy: energy of the *decoded* audio. */
  audioEnergy: number | null;
  concealedSamples: number | null;
  /** Whether playback for them is running; null when nothing to play. */
  playing: boolean | null;
};

/**
 * One video track's reading, sent or received. Every number is nullable
 * because every one of them is a browser's courtesy: the implementation
 * strings in particular came back null from the Chromium the stage-0
 * spike ran in, which is why nothing here may be *required* to say
 * something useful -- see rules.ts's `videoLine`.
 */
export type TransportVideoStats = {
  /** `"self"` for what this device sends. */
  identity: string;
  source: VideoSource;
  direction: "sent" | "received";
  width: number | null;
  height: number | null;
  fps: number | null;
  /** The codec's own name as the browser spells it ("H264", "VP8"). */
  codec: string | null;
  /** The simulcast layer, where the browser names one (`rid`). */
  layer: string | null;
  /** `encoderImplementation` or `decoderImplementation`: the string that
   *  tells hardware from software on a device nobody can open. */
  implementation: string | null;
  /** `qualityLimitationReason` on a sent track: cpu, bandwidth, none. */
  limitedBy: string | null;
};

/** The shell's own video counters, where the transport renders natively. */
export type NativeVideoSummary = {
  cameraFrames: number | null;
  screenFrames: number | null;
  tiles: number;
  bound: number;
  drawn: number;
  dropped: number;
  /** Frames not drawn because the tile was hidden or covered. */
  skipped: number;
};

export type TransportStats = {
  mic: TransportMicReport;
  packetsSent: number | null;
  roundTripMs: number | null;
  echo: EchoReport;
  peers: TransportPeerStats[];
  /** Empty where no video is publishing or subscribed. */
  video: TransportVideoStats[];
  /** Only the native transport has one. */
  native?: NativeVideoSummary | null;
  /**
   * Which path the media took: the selected candidate pair's local
   * candidate, reduced to its type and transports (route.ts's `RouteRaw`;
   * `routeLabel` words it). Optional because it is read, never required:
   * `null` where the engine reported no selected pair (not connected yet,
   * or no working path), absent from a shell too old to send it. Carries
   * no address (docs/prompts/turn-relay-plan.md §6, T3b).
   */
  route?: RouteRaw | null;
  /**
   * The device's capture rate and the SDK's playback context's rate, in Hz
   * (rules.ts's `AudioRates`, less the sounds, which the session adds).
   * Webview only; absent from the native transport.
   */
  rates?: { mic: number | null; playback: number | null };
};

/**
 * Which piece of chrome a video element belongs to. The native transport
 * draws a tile *above* the page, so it needs to know whose overlays cover
 * it: the call page's tiles hide under a Popover opened over the page, the
 * bar's thumbnail hides under any overlay at all -- the page included.
 * The webview transport ignores it; its `<video>` is in the document and
 * the document's own stacking does the work.
 */
export type VideoSurface = "page" | "bar" | "pip";

/** One row in our own screen picker, as the shell enumerated it. */
export type ScreenSource = {
  /** `screen:<id>` or `window:<id>`; opaque to the page except that
   *  `transport-rules.ts` reads the prefix to decide the audio mode. */
  id: string;
  title: string;
  isScreen: boolean;
};

/** What the person chose in that picker. */
export type ScreenChoice = {
  sourceId: string;
  /** Publish the shared thing's sound alongside the picture. */
  audio: boolean;
};

/** How the frame cipher is applied: the browser SDK's two mechanisms, none
 *  at all, or the shell's own engine (libwebrtc's FrameCryptor in-process). */
export type FrameTransformKind = "encoded-streams" | "script-transform" | "none" | "native";

export interface VoiceTransport {
  connect(options: TransportConnectOptions, events: TransportEvents): Promise<void>;
  /** What this transport can do with video. Constant for its lifetime;
   *  read after connect so the bar can disable rather than hide. */
  capabilities(): TransportCapabilities;
  /** Idempotent; safe to call when never connected. */
  disconnect(): Promise<void>;

  /**
   * Publish the microphone for the first time, muted or not. A refused
   * permission throws here, which is why the join publishes at all when it
   * joins muted. `muted` publishes it muted from its first frame: a room that
   * joins everybody muted must never carry this device's voice, not even for
   * the round trip a publish-then-mute took (Connor's decision, 2026-10-01).
   */
  startMicrophone(muted: boolean): Promise<void>;
  /** Mute or unmute; `true` also publishes where nothing has been. */
  setMicrophoneEnabled(on: boolean): Promise<void>;
  /** `deviceId` null is "Default" chosen mid-call: the live call moves to
   *  the platform's default input, as it does to a named one
   *  (transport-rules.ts's `defaultInputId`). */
  setInputDevice(deviceId: string | null): Promise<void>;
  /** `deviceId` null is "Default" chosen mid-call: the native engine then
   *  follows the platform's default output where its shell can
   *  (transport-rules.ts's `playoutAfterDeviceChange`); the webview engine
   *  leaves playout where it is, as it always has. */
  setOutputDevice(deviceId: string | null): Promise<void>;

  /** The conversation's exporter secret for `epoch`, to be used from now. */
  setEpochKey(secret: Uint8Array, epoch: number): Promise<void>;

  /** `deviceId` null is the platform default camera. */
  setCameraEnabled(on: boolean, deviceId: string | null): Promise<void>;
  /**
   * What this transport can share, for a picker of our own to draw.
   *
   * Empty means **the transport opens a picker itself** and the caller
   * must not draw one: `getDisplayMedia` is its own picker in a browser,
   * and so is the OS sheet on macOS. A non-empty list means there is no
   * picker to open — Windows, where WebView2 has none either (S-00) — and
   * the choice has to be made before `setScreenShareEnabled` is called.
   */
  screenSources(): Promise<ScreenSource[]>;
  /** `audience` is the call's size at publish time; the transport steps a
   *  large call's screen down one height (transport-rules.ts). `choice` is
   *  required exactly where `screenSources` answered non-empty. `quality` is
   *  the size and frame rate the person asked for, which the transport
   *  lowers to the grant (`screenCeilingFor`); null is the grant itself. */
  setScreenShareEnabled(
    on: boolean,
    audience?: number,
    choice?: ScreenChoice | null,
    quality?: ScreenQuality | null,
  ): Promise<void>;

  /**
   * The one DOM crossing on this interface, and it is on purpose: audio
   * needed no surface, video does, and adaptive streaming measures the
   * *attached element* to decide which layer to ask for -- so the element
   * cannot stay on the UI side of the seam. `identity` is `"self"` for the
   * local preview, which is what keeps a second method off the interface.
   * Returns the detach; calling it twice is safe.
   */
  attachVideo(
    identity: string | "self",
    source: VideoSource,
    element: HTMLVideoElement,
    surface: VideoSurface,
  ): () => void;

  /**
   * Put a remote track in a window of its own (call-layout-plan.md stage
   * 5), where `capabilities().popOut` says so; rejects anywhere else. The
   * window is the transport's and ends with the call, the track's
   * subscription is the session's (`setTileVisible(..., "pip")`), and when
   * it should close otherwise (the share stopped, the person left) is the
   * page's decision, made as for the browser's picture-in-picture.
   */
  popOut(
    identity: string,
    source: VideoSource,
    options: PopOutOptions,
    events: PopOutEvents,
  ): Promise<PopOut>;

  /**
   * Something is drawn over `surface`, or no longer is (ui/back.ts's
   * overlay depth, decided in the call page and the bar). A no-op on a
   * transport whose video lives in the document.
   */
  setSurfaceCovered(surface: VideoSurface, covered: boolean): void;

  /** Subscribe, unsubscribe, and pick the simulcast layer, in one verb --
   *  the three are one decision (`rules.ts`'s `subscriptionFor`). `off`
   *  means "stop receiving it"; the webview transport does that without
   *  unsubscribing (`transport-rules.ts`'s `webviewVideoSubscription`). */
  setVideoSubscription(
    identity: string,
    source: VideoSource,
    quality: VideoQualityRequest,
  ): void;

  /** This listener's own volume for one account's devices, 0..1: a gain on
   *  what this device plays, never sent anywhere. `kind` says which of
   *  their tracks — a person's voice and the sound of what they are
   *  sharing are two controls. */
  setParticipantVolume(userId: string, volume: number, kind: AudioKind): void;

  /** The browser's autoplay tap; a no-op where playback needs none. */
  startPlayback(): Promise<void>;
  playbackBlocked(): boolean;

  participants(): TransportParticipant[];
  /** This device's own media as the transport has it now; see
   *  `TransportEvents.localChanged`. */
  localMedia(): LocalMedia;
  /** 0..1, the SFU's reading of this device's own signal. */
  localAudioLevel(): number;
  quality(): VoiceQuality;

  /** One reading; never throws, numbers it cannot get are null. */
  sampleStats(): Promise<TransportStats | null>;
  frameTransform(): FrameTransformKind;
}
