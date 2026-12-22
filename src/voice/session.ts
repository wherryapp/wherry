// The one voice session per browser profile (docs/prompts/voice-plan.md
// §6.1): a call's lifecycle, the key, and the state the UI renders. Since
// the VoiceTransport seam (docs/prompts/native-media-plan.md §4) this file
// imports no media SDK at all: the Room, the microphone, the remote audio
// and the frame-encryption worker are the transport's (transport-
// webview.ts or transport-native.ts), chosen in index.ts; what is left here is every
// decision -- when to join, which key, what to tell the server, what the
// bar shows.
//
// What it talks to, and what it deliberately does not:
//
// - The app server, exactly three times per call: to obtain a token
//   (start/answer/join), and to say we left. Nothing about a call in
//   progress needs it -- media and signalling are held with the SFU
//   directly, which is what lets a call survive a server deploy.
// - The MLS provider, for the call key (keys.ts) and, every couple of
//   seconds while in an E2EE call, for the group's epoch: a turn means a
//   membership change, and the key follows it. Polled rather than pushed
//   because the sweep that applies commits may run in another tab; one
//   IndexedDB read per two seconds is nothing.
// - The other tabs, over the existing BroadcastChannel, so they can say
//   "in a call in another window" rather than offer a second session. The
//   session itself is guarded by a Web Lock, the way sync leadership is.
//
// Never throws into a caller: every public method resolves, and failures
// land in `state.error`. A throw anywhere near the sync loop has wedged all
// tap input before (CLAUDE.md), and a voice failure must cost a call, never
// the app.

import {
  ApiError,
  answerCall,
  fetchCall,
  joinVoiceRoom,
  leaveCall,
  leaveVoiceRoom,
  startCall,
} from "../api/client";
import { loadSession } from "../api/session";
import type { Call, CallKind, HubVisibility, JoinResult, VideoLimits } from "../api/types";
import { isServerReadable } from "../api/hub-class";
import { SHELL } from "../api/shell";
import { e2e } from "../crypto";
import { sync, type SyncEvent } from "../sync/engine";
import { mayCreateForCall } from "../sync/join-plan";
import { broadcast, subscribeToBroadcasts } from "../sync/leader";
import { mlsSync } from "../sync/mls";
import { createTransport, findOrphanedCall, transportIsNative } from "./index";
import {
  adoptedCallStatus,
  adoptedRinging,
  encodeHandoff,
  orphanDecision,
  type Handoff,
} from "./handoff";
import { deriveCallKey } from "./keys";
import { listVideoDevices } from "./devices";
import { loadVoicePrefs, saveVoicePrefs } from "./prefs";
import {
  audioPresetFor,
  callerIsRinging,
  cameraToggleTarget,
  decideScreenPress,
  cameraOnVisibility,
  grantLine,
  localMediaPatch,
  micStatus,
  nextCameraId,
  overGrantStops,
  shouldJoinMuted,
  liveVideoKeys,
  paceSubscription,
  subscriptionFor,
  largestTileSize,
  videoJustStarted,
  videoLine,
  nativeVideoLine,
  videoNeedsSwitch,
  type EchoReport,
  type MicFailure,
  type MicStatus,
  type TileSize,
  type VideoQualityRequest,
  type VideoSource,
  type AudioRates,
} from "./rules";
import { followUpRoom, type RoomFollowUp } from "./room-probe";
import type { RouteRaw } from "./route";
import { transportEndFor, videoOptionsFor, volumeKey } from "./transport-rules";
import { blip, soundsSampleRate, startRingback } from "./sounds";
import type {
  FrameTransformKind,
  OrphanedTransport,
  ScreenChoice,
  ScreenSource,
  TransportCapabilities,
  TransportEnd,
  VoiceQuality,
  VoiceTransport,
  VideoSurface,
  PopOut,
  PopOutEvents,
  PopOutOptions,
  AudioKind,
} from "./transport";

export type { VoiceQuality } from "./transport";
export type { ScreenChoice, ScreenSource } from "./transport";

/** What a join needs to know about the conversation: the id, and the
 *  content class that decides whether media is frame-encrypted. Both the
 *  wire Conversation and the stored one (where the field is optional on
 *  rows from before hubs) satisfy it; absent means sealed. */
export type VoiceTarget = { id: string; hubVisibility?: HubVisibility | null | undefined };

export type VoicePhase =
  | "idle"
  /** Token obtained or being obtained, key being derived, SFU connecting. */
  | "connecting"
  | "connected"
  | "reconnecting"
  /** Another tab of this profile holds the session. */
  | "elsewhere";

export type VoiceParticipant = {
  userId: string;
  /** The device id -- one participant per device. */
  identity: string;
  name: string;
  speaking: boolean;
  micMuted: boolean;
  /** Whether the SFU reports this participant's tracks as E2EE. */
  encrypted: boolean;
  /** 0..1, this listener's own volume for their *voice*. */
  volume: number;
  /** Their screen share carries audio, and this is its own volume --
   *  turning a colleague down must not turn down the film they are
   *  showing you (the maintainer's decision, 2026-09-09). */
  screenAudio: boolean;
  screenVolume: number;
  /** A camera publication exists for them, muted or not; likewise a
   *  screen. What the stage draws a tile from. */
  camera: boolean;
  screen: boolean;
  /** Their camera publication is muted -- their camera is off, or their app
   *  is in the background. The tile says "camera paused" rather than
   *  showing a black rectangle; see TransportParticipant for why a camera
   *  turned off is a muted publication and not an absent one. */
  cameraMuted: boolean;
};

export type VoiceState = {
  phase: VoicePhase;
  conversationId: string | null;
  kind: CallKind | null;
  /** The latest server view; participants there are the invite/answer
   *  record, participants below are who the SFU says is present. */
  call: Call | null;
  /** Frame encryption is on for this session (never for a public room). */
  e2ee: boolean;
  /** The MLS epoch the current key came from; null while none is set. */
  keyEpoch: number | null;
  micMuted: boolean;
  /** The browser refused to play audio until a tap (transport.startPlayback). */
  playbackBlocked: boolean;
  participants: VoiceParticipant[];
  quality: VoiceQuality;
  /** Human-readable, for the bar; null when nothing is wrong. */
  error: string | null;
  /** When this device connected; null before. */
  connectedAt: number | null;
  /** Rings we still hear ourselves: "Calling…" until somebody answers. */
  ringing: boolean;
  /**
   * Frames this device could not open, and the transport's reason for the
   * last one. A few are expected at an epoch turn; a count that keeps
   * climbing while a peer speaks means their key differs from ours -- the
   * one failure the roster's `encrypted` flag cannot show, since the SFU
   * only knows that frames are sealed, not under what.
   */
  encryptionErrors: number;
  lastEncryptionError: string | null;
  /** What the server allowed this device to publish in this call; null
   *  outside a call, and on a server predating video. */
  grant: VideoLimits | null;
  /** What this transport can do with video, per source
   *  (`TransportCapabilities`). All true on the native engine on macOS
   *  (stage 3N) and Windows (since W4). A source it reads false for on the
   *  native engine is not a disabled button: pressing it is
   *  `switchEngineForThisCall` (rules.ts's `videoNeedsSwitch`). */
  capabilities: TransportCapabilities;
  /** `paused` is the background pause (rules.ts's `cameraOnVisibility`),
   *  which is a *remembered* on rather than an off: coming back to the
   *  foreground republishes, and nothing else does. */
  camera: { on: boolean; paused: boolean };
  screen: { on: boolean };
  /** The tile somebody put on the call page's stage, `identity/source`
   *  (`self/screen` for our own), or null to let the page choose
   *  (ui/voice/layout.ts's `stageOf`). A tile key rather than a person since
   *  2026-12-18: somebody sharing a screen and a camera can have either on
   *  the stage (docs/prompts/call-layout-plan.md, stage 1). */
  staged: string | null;
  /** This call is running on the webview engine because the person asked
   *  for video this shell's own engine cannot capture or show. Cleared on
   *  teardown; the `nativeMedia` preference is never touched. */
  engineOverride: "webview" | null;
  /** This call is running on the shell's own media engine, so the switch
   *  above has somewhere to go. `rules.ts`'s `videoNeedsSwitch` reads it:
   *  since stage W3 a shell can render everybody else's video and still
   *  be unable to open a camera, which no combination of `capabilities`
   *  distinguishes from a phone. */
  nativeEngine: boolean;
};

/** Who is asking for a video track: a tile on the call page, or the call
 *  bar's thumbnail. See `setTileVisible`. */
export type TileKind = "full" | "preview" | "pip";

const NO_CAPABILITIES: TransportCapabilities = {
  camera: false,
  screen: false,
  renderVideo: false,
  pictureInPicture: false,
  popOut: false,
};

const IDLE: VoiceState = {
  phase: "idle",
  conversationId: null,
  kind: null,
  call: null,
  e2ee: false,
  keyEpoch: null,
  micMuted: false,
  playbackBlocked: false,
  participants: [],
  quality: "unknown",
  error: null,
  connectedAt: null,
  ringing: false,
  encryptionErrors: 0,
  lastEncryptionError: null,
  grant: null,
  capabilities: NO_CAPABILITIES,
  camera: { on: false, paused: false },
  screen: { on: false },
  staged: null,
  engineOverride: null,
  nativeEngine: false,
};

/** One peer's row in the call details: the SFU's view of their signal,
 *  and this device's inbound stats for their track. */
export type PeerDiagnostics = {
  identity: string;
  name: string;
  /** 0..1 as the SFU reports it: the RTP audio-level extension, which
   *  their encoder sets from the raw audio before any frame encryption,
   *  so it reads true for a peer this device cannot decrypt. */
  level: number;
  speaking: boolean;
  encrypted: boolean;
  bytesReceived: number | null;
  /** inbound-rtp totalAudioEnergy: energy of the *decoded* audio. */
  audioEnergy: number | null;
  concealedSamples: number | null;
  /** Playback for them is running; null when nothing is attached. */
  playing: boolean | null;
};

/** One sample of where the sound is. rules.ts turns two into words. */
export type VoiceDiagnostics = {
  at: number;
  mic: MicStatus;
  /** 0..1, the SFU's reading of this device's signal. */
  micLevel: number;
  packetsSent: number | null;
  roundTripMs: number | null;
  /**
   * The echo canceller's own reading from the audio source stats
   * (`media-source`): ERL and ERLE in dB on Chromium, both null on
   * WebKit, which reports neither. rules.ts turns them into words.
   */
  echo: EchoReport;
  peers: PeerDiagnostics[];
  encryptionErrors: number;
  lastEncryptionError: string | null;
  keyEpoch: number | null;
  e2ee: boolean;
  /** How this transport applies the frame transform (the webview SDK
   *  picks encoded streams on Chromium and the script transform elsewhere). */
  transform: FrameTransformKind;
  playbackBlocked: boolean;
  quality: VoiceQuality;
  /** What this call would allow this device to send, in one sentence. */
  grant: string;
  /** What this transport can actually do with video. In the readout
   *  because "the camera button is disabled" and "this call does not allow
   *  a camera" are different answers and only one of them is fixable from
   *  here -- and because the desktop shell relays no console, so this is
   *  the only place its answer can be read. */
  capabilities: TransportCapabilities;
  /** One row per video track, sent or received, already worded. */
  video: { label: string; line: string }[];
  /** The transport's reading of the media path, passed through unworded
   *  (route.ts's `routeLabel` words it); null where it had none. */
  route: RouteRaw | null;
  /** The audio sample rates on this device; null from the native engine. */
  rates: AudioRates | null;
};

const LOCK_NAME = "messenger.voice";
/** A join where the browser has no Web Locks. The same words as the sync
 *  engine's, which will not start there either. */
const NO_WEB_LOCKS = "This browser is too old for calls. Update it to Safari 15.4 or later.";
/** How long a page picking up a call waits for the reloaded page's hold on
 *  the voice lock to drain. A document's locks go with the document, but
 *  the new one can be running before that has happened. */
const ORPHAN_LOCK_WAIT_MS = 3_000;
/** How long a takeover waits for the server's answer about the call's status
 *  before going ahead without it (the call is already running). */
const ADOPT_STATUS_WAIT_MS = 5_000;
/** When the load's check could not take the lock: how often, and how many
 *  times, it asks again (`#retryOrphanLater`). */
const ORPHAN_RETRY_MS = 10_000;
const ORPHAN_RETRIES = 3;
const EPOCH_POLL_MS = 2_000;
const KEY_WAIT_MS = 20_000;

/** Shown while that wait lasts, and taken down when it ends well. */
const WAITING_FOR_KEY = "Setting up encryption…";
/** How often a frame that would not open may trigger a group reconcile. */
const KEY_NUDGE_MS = 10_000;
/** Speaker changes arrive several times a second while anyone talks; the
 *  roster re-renders at most this often. Power, on the phones. */
const SPEAKER_REFRESH_MS = 250;

/**
 * Whether this device's platform stops camera capture in the background on
 * its own -- which is the only reason the background pause exists
 * (rules.ts's `cameraOnVisibility`).
 *
 * A phone does: WKWebView mutes capture when an iOS app leaves the
 * foreground, and Android blocks it without a foreground service. A
 * desktop does not, and pausing there turned somebody's camera off for the
 * whole call the moment they looked at another tab -- which is exactly
 * what a person does while watching a shared screen.
 *
 * Two ways of asking, because neither is sufficient alone. `SHELL` is
 * baked at build time and is definitive for the two phone bundles. Mobile
 * *web* has no such marker, so it is sensed by the absence of any fine
 * pointer -- `any-pointer` rather than `pointer` for the reason
 * ui/viewport.ts spells out: a touchscreen laptop reports a coarse
 * *primary* pointer while still having a mouse, and gating on the primary
 * pointer would put that machine back on the phone rule it does not need.
 * A device with no fine pointer anywhere is a phone or a tablet.
 *
 * Erring towards *not* pausing is the safe direction: the cost of a wrong
 * "desktop" is a frozen tile the platform was going to freeze anyway, and
 * the cost of a wrong "phone" is a camera that dies on every tab switch.
 */
function capturePausesInBackground(): boolean {
  if (SHELL === "ios" || SHELL === "android") return true;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return !window.matchMedia("(any-pointer: fine)").matches;
}

type JoinPlan = {
  kind: CallKind;
  conversation: VoiceTarget;
  obtain: () => Promise<JoinResult>;
};

/**
 * One run of `#join`, checked after every await in it. `live` goes false
 * when a teardown (a hang-up, the call ending, a room switch, the engine
 * switch) or a newer join supersedes it; the join then stops where it is
 * and undoes only what the teardown could not have known about.
 * `leaveOnAbandon` is whether the superseding teardown meant to tell the
 * server this device left: a join abandoned just after `obtain` holds a
 * participant row that teardown never saw.
 */
type JoinAttempt = { live: boolean; leaveOnAbandon: boolean };

class VoiceSession {
  #state: VoiceState = IDLE;
  #listeners = new Set<() => void>();
  /** The transport for the call in progress; null between calls. */
  #transport: VoiceTransport | null = null;
  #releaseLock: (() => void) | null = null;
  #epochTimer: ReturnType<typeof setInterval> | null = null;
  #unsubscribeSync: (() => void) | null = null;
  #unsubscribeBroadcasts: (() => void) | null = null;
  #ringback: { stop: () => void } | null = null;
  #volumes = new Map<string, { userId: string; kind: AudioKind; volume: number }>();
  #leaving = false;
  /** The join in progress (`JoinAttempt`); null once it finished or was
   *  superseded. */
  #attempt: JoinAttempt | null = null;
  /** Bumped by every `leave()`. A join reads it at its start and gives up if
   *  it moved before the join has an attempt a teardown could supersede:
   *  `#join` awaits the orphan check (and a room switch's teardown) first, and
   *  a leave in that gap found no attempt, so the join carried on into a live
   *  call with the microphone published (mac-1001 F3). */
  #leaves = 0;
  /** Bumped by every setCameraEnabled, the background pause and resume, and
   *  a change the transport reported; see setCameraEnabled. */
  #cameraAsked = 0;
  /** What the latest `setCameraEnabled` asked for while it is still
   *  settling; null once it has, or once something else said what the camera
   *  is. The button toggles this rather than the rendered state, which moves
   *  only when a request settles: pressed twice before the first "on" had
   *  published, it sent "on" twice, and the shell opened the device twice at
   *  once (rig-1001 finding 2). */
  #cameraWanted: boolean | null = null;
  /** The microphone's twin of `#cameraAsked`: bumped by every mute or
   *  unmute, and by a change the transport reported. */
  #micAsked = 0;
  /** Whether the person wants the microphone muted: the latest wish, which
   *  the button toggles (`toggleMic`) rather than the rendered state, since
   *  that moves only once a request settles. */
  #micWanted = false;
  /** The join whose first microphone publish is in flight. A mute pressed
   *  meanwhile is recorded in `#micWanted` and applied by the join once the
   *  publish lands, rather than sent alongside it (client-voice-3). */
  #micStarting: JoinAttempt | null = null;
  /** The screen's ticket, bumped by every start that goes ahead, every stop
   *  and a change the transport reported; and the request in flight, which a
   *  second start waits out rather than racing (client-voice-5). */
  #screenAsked = 0;
  #screenPending: Promise<void> | null = null;
  /** Requests of the page's own in flight, per source: a transport's
   *  `localChanged` reading is left to them (`localMediaPatch`). */
  #busy = { mic: 0, camera: 0, screen: 0 };
  /** How getUserMedia failed, if it did, for the details' mic row. */
  #micFailure: MicFailure | null = null;
  /** When a frame last sent the group to reconcile (see #nudgeGroup). */
  #lastNudge = 0;
  #refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Frames that failed to open, counted here and flushed to state on the
   *  roster's throttle: a mismatch fails every frame, fifty a second. */
  #encryptionErrors = 0;
  #lastEncryptionError: string | null = null;
  /** Set once at import: another tab's "I hold the session" claim. */
  #watchingTabs = false;
  /** The join that is running, kept so the engine switch can re-run it. */
  #plan: JoinPlan | null = null;
  /** A call that ended with nobody told, whose room is still being asked
   *  about after the call left the screen (`#followUpRoom`). One at a time:
   *  a newer end replaces it. */
  #followUp: { callId: string; run: RoomFollowUp } | null = null;
  /** Which tiles are on screen, keyed `identity/source` -- the input to
   *  `subscriptionFor`, held here rather than in state because it changes
   *  on every scroll and must not re-render the roster. */
  #visibleTiles = new Map<string, Set<TileKind>>();
  /** How big each asker draws a track, keyed `identity/source` then by
   *  kind (`setTileSize`). Kept apart from `#visibleTiles` because a tile
   *  scrolled out of view keeps its size: only the visible askers' sizes
   *  are read. */
  #tileSizes = new Map<string, Map<TileKind, TileSize>>();
  /** What was last sent per `identity/source`, and any wait `paceSubscription`
   *  asked for. */
  #paced = new Map<
    string,
    {
      sent: VideoQualityRequest | null;
      sentAt: number | null;
      offWantedSince: number | null;
      timer: ReturnType<typeof setTimeout> | null;
    }
  >();
  /** The live remote sources at the last roster read, for the chime. */
  #liveVideo: string[] = [];
  #onVisibility: (() => void) | null = null;
  /** The reload check (`resumeAfterReload`): run once per page, and waited on
   *  by a join, so a call started in the first moments of a page load cannot
   *  race the shell's call from before it. */
  #orphanCheck: Promise<void> | null = null;
  /** The account a call found in the shell may be handed to: the latest
   *  `resumeAfterReload` was told, read when a check decides. */
  #callHolder: string | null = null;
  /** The tail of the orphan checks, which run one at a time (`#checkOrphan`). */
  #orphanRuns: Promise<unknown> = Promise.resolve();

  getState = (): VoiceState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    this.#watchTabs();
    return () => this.#listeners.delete(listener);
  };

  // -- public actions ------------------------------------------------------

  async startCall(conversation: VoiceTarget): Promise<void> {
    await this.#join({
      kind: "call",
      conversation,
      obtain: () => startCall(conversation.id),
    });
  }

  async answerCall(callId: string, conversation: VoiceTarget): Promise<void> {
    await this.#join({
      kind: "call",
      conversation,
      obtain: () => answerCall(callId),
    });
  }

  async joinRoom(conversation: VoiceTarget): Promise<void> {
    await this.#join({
      kind: "room",
      conversation,
      obtain: () => joinVoiceRoom(conversation.id),
    });
  }

  /** Leave, telling the server; also the starter's cancel while ringing. */
  async leave(): Promise<void> {
    this.#leaves += 1;
    await this.#teardown({ tellServer: true, error: null });
  }

  /**
   * Once per page load: pick up a call this page's predecessor left running
   * in the shell, or close it (`handoff.ts`'s `orphanDecision` says which).
   *
   * `userId` is the account that may take a call over -- null while nobody
   * is signed in, or the page cannot hold a call (unverified, below the
   * version floor), in which case a running call is closed rather than left
   * playing with nothing on screen to hang it up. Only the first call runs
   * the check; later ones record the account (a sign-in while the check is
   * still waiting for a connect to land is honoured) and return the same
   * promise. Every join then checks again (`#join`), for a call that reached
   * the shell after this answered.
   */
  resumeAfterReload(userId: string | null): Promise<void> {
    this.#callHolder = userId;
    this.#orphanCheck ??= this.#checkOrphan(ORPHAN_LOCK_WAIT_MS).then(
      (outcome) => {
        if (outcome === "lock-busy") this.#retryOrphanLater(ORPHAN_RETRIES);
      },
      () => {
        // Never throws into a caller; a failed check leaves the page as it was.
      },
    );
    return this.#orphanCheck;
  }

  async setMicMuted(muted: boolean): Promise<void> {
    if (this.#micStarting?.live) {
      // A join is under way and has not published the microphone yet. On the
      // native engine a mute sent now found no publication, did nothing, and
      // the publish then went live; the join applies this wish when it
      // publishes instead (client-voice-3).
      this.#micAsked += 1;
      this.#micWanted = muted;
      this.#set({ micMuted: muted, error: null });
      blip(muted ? "mute" : "unmute");
      return;
    }
    const transport = this.#transport;
    if (!transport) return;
    // Only the latest request says what the microphone is, as for the camera:
    // two quick presses used to both mute, and a mute that settled after the
    // unmute pressed after it won.
    const ticket = ++this.#micAsked;
    this.#micWanted = muted;
    this.#busy.mic += 1;
    try {
      await transport.setMicrophoneEnabled(!muted);
      if (ticket !== this.#micAsked) return;
      this.#micFailure = null;
      this.#set({ micMuted: muted, error: null });
      blip(muted ? "mute" : "unmute");
    } catch (error) {
      if (ticket !== this.#micAsked) return;
      this.#micFailure = micFailure(error);
      this.#micWanted = true;
      this.#set({ micMuted: true, error: micError(error) });
    } finally {
      this.#busy.mic -= 1;
    }
  }

  toggleMic(): Promise<void> {
    return this.setMicMuted(!this.#micWanted);
  }

  /** `deviceId` null: "Default", chosen mid-call, which moves the live call
   *  to the platform's default input as a named choice does (Connor's
   *  decision, 2026-10-01). */
  async setMicDevice(deviceId: string | null): Promise<void> {
    const transport = this.#transport;
    if (!transport) return;
    try {
      await transport.setInputDevice(deviceId);
    } catch (error) {
      this.#set({ error: micError(error) });
    }
  }

  /** `deviceId` null: "Default", chosen mid-call. */
  async setSpeakerDevice(deviceId: string | null): Promise<void> {
    const transport = this.#transport;
    if (!transport) return;
    try {
      await transport.setOutputDevice(deviceId);
    } catch {
      // No setSinkId here (Safari): the picker is hidden there anyway.
    }
  }

  /** `kind` defaults to the microphone, which is what every caller before
   *  screen audio existed meant. */
  setVolume(userId: string, volume: number, kind: AudioKind = "microphone"): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.#volumes.set(volumeKey(userId, kind), { userId, kind, volume: clamped });
    this.#transport?.setParticipantVolume(userId, clamped, kind);
    this.#refreshParticipants();
  }

  // -- video ---------------------------------------------------------------

  async setCameraEnabled(on: boolean): Promise<void> {
    // Only the latest request may say what the camera is. A device switch
    // is slow (the new device opens first) and a mute is fast, so a mute
    // pressed mid-switch finishes first; the switch finishing after it used
    // to set `on: true` over it -- the button reading "on" while the shell,
    // which applies the same latest-wins rule (`video.rs`, `camera_asked`),
    // kept the camera muted. Read on the macOS shell, 2026-09-30.
    const ticket = ++this.#cameraAsked;
    this.#cameraWanted = on;
    // The camera button is the engine switch on a native engine that
    // cannot open a camera (rules.ts's `videoNeedsSwitch`): one press
    // rejoins through the browser engine and *then* turns the camera on,
    // rather than two.
    if (on && videoNeedsSwitch(this.#state, "camera")) await this.switchEngineForThisCall();
    const transport = this.#transport;
    if (!transport) {
      if (ticket === this.#cameraAsked) this.#cameraWanted = null;
      return;
    }
    this.#busy.camera += 1;
    try {
      await transport.setCameraEnabled(on, loadVoicePrefs().cameraDeviceId);
      if (ticket !== this.#cameraAsked) return;
      // `paused` is cleared either way: turning the camera off by hand is
      // a decision the background resume must not undo.
      this.#set({ camera: { on, paused: false }, error: null });
    } catch (error) {
      if (ticket !== this.#cameraAsked) return;
      this.#set({ camera: { on: false, paused: false }, error: publishError(error) });
    } finally {
      this.#busy.camera -= 1;
      if (ticket === this.#cameraAsked) this.#cameraWanted = null;
    }
  }

  toggleCamera(): Promise<void> {
    return this.setCameraEnabled(
      cameraToggleTarget({ pending: this.#cameraWanted, rendered: this.#state.camera.on }),
    );
  }

  /** Switch camera without stopping: a republish on the new device. */
  async setCameraDevice(deviceId: string): Promise<void> {
    saveVoicePrefs({ cameraDeviceId: deviceId });
    if (!this.#state.camera.on) return;
    await this.setCameraEnabled(true);
  }

  /**
   * Front to back on a phone. There is no `facingMode` switch on a
   * publication, so this is the device picker under another name: the
   * cameras are enumerated and the next one after the current is chosen,
   * which is what a two-camera phone means by "flip" and degrades sanely
   * on a laptop with one.
   */
  async flipCamera(): Promise<void> {
    // The live engine's list: during an engine-override call the webview
    // opens the camera, whatever the preference says (client-voice-13).
    const devices = await listVideoDevices(this.#state.nativeEngine);
    const next = nextCameraId(
      devices.map((device) => device.deviceId),
      loadVoicePrefs().cameraDeviceId,
    );
    if (next) await this.setCameraDevice(next);
  }

  /**
   * What this transport can share, or empty where it opens its own picker.
   *
   * Forwarded rather than handing the transport out, like every other
   * method here, so nothing outside `index.ts` learns which engine it got.
   */
  async screenSources(): Promise<ScreenSource[]> {
    const transport = this.#transport;
    if (!transport) return [];
    try {
      return await transport.screenSources();
    } catch {
      return [];
    }
  }

  /**
   * One screen request at a time, and a stop always wins.
   *
   * A start can wait a long time -- the macOS sheet for as long as the person
   * looks at it, the Windows capturer for its first frame -- and the button
   * still reads "Share screen" meanwhile. A second start pressed then used to
   * start a second share on the native engine, and whichever finished second
   * overwrote the first, which went on being sent with nothing able to stop
   * it; a stop pressed then found nothing to stop, and the start then stored
   * its share (client-voice-5). So: a start while another request is in
   * flight is ignored, and a stop waits for it and then stops whatever it
   * left. livekit-client already behaves this way (`pendingPublishing`);
   * this makes the native engine behave the same from the page's side, and
   * the shell guards itself as well (`video.rs`, `screen_asked`).
   */
  async setScreenShareEnabled(on: boolean, choice?: ScreenChoice | null): Promise<void> {
    if (on && this.#screenPending) return;
    const ticket = ++this.#screenAsked;
    if (!on) {
      const pending = this.#screenPending;
      if (pending) await pending;
      // A later stop, or a change the transport reported, has it now.
      if (ticket !== this.#screenAsked) return;
    }
    if (on && videoNeedsSwitch(this.#state, "screen")) await this.switchEngineForThisCall();
    const transport = this.#transport;
    if (!transport) return;
    this.#busy.screen += 1;
    const request = transport.setScreenShareEnabled(
      on,
      this.#state.participants.length + 1,
      choice ?? null,
      // The size and frame rate last chosen (the picker or the share
      // button's menu), read at each start; the transport lowers it to the
      // grant.
      loadVoicePrefs().screenQuality,
    );
    const settled = request.then(
      () => undefined,
      () => undefined,
    );
    this.#screenPending = settled;
    try {
      await request;
      // Nor does an answer from a call that has since been hung up say
      // anything about the one on the screen now.
      if (ticket !== this.#screenAsked || this.#transport !== transport) return;
      this.#set({ screen: { on }, error: null });
    } catch (error) {
      if (ticket !== this.#screenAsked || this.#transport !== transport) return;
      // A cancelled picker is not a failure worth a red line, but it is
      // the same DOMException a refusal raises, so the message covers
      // both and the state goes back to off either way.
      this.#set({ screen: { on: false }, error: on ? publishError(error) : null });
    } finally {
      this.#busy.screen -= 1;
      if (this.#screenPending === settled) this.#screenPending = null;
    }
  }

  /**
   * A "Share screen" press from anywhere -- the call controls' button, the
   * keyboard shortcut -- decided once (rules.ts `decideScreenPress`).
   *
   * Stops, or starts where the transport picks for itself, and answers
   * null: the press was the whole gesture. Answers the sources where it
   * does not, and the caller draws `ScreenPicker` over them and calls
   * `setScreenShareEnabled(true, choice)`; a caller that cannot draw one
   * just now (Chat under a ring) drops the press. A press while a start is
   * waiting on its picker is the same button pressed again, and is ignored
   * there (setScreenShareEnabled). Replaces `toggleScreenShare`, which on
   * Windows asked the shell to share nothing in particular.
   */
  async pressScreenShare(): Promise<ScreenSource[] | null> {
    const press = await decideScreenPress(this.#state.screen.on, () => this.screenSources());
    if (press.action === "pick") return press.sources;
    await this.setScreenShareEnabled(press.action === "start");
    return null;
  }

  /**
   * Hand a tile's `<video>` to the transport, and get the detach back.
   *
   * The session forwards rather than handing the transport out, so nothing
   * outside `index.ts` ever learns which engine it got -- the same reason
   * `startPlayback` survives as a concept the native side answers with a
   * no-op. A transport that cannot render answers with a no-op detach and
   * the tile draws its placeholder.
   */
  attachVideo(
    identity: string,
    source: VideoSource,
    element: HTMLVideoElement,
    surface: VideoSurface = "page",
  ): () => void {
    return this.#transport?.attachVideo(identity, source, element, surface) ?? (() => {});
  }

  /**
   * A remote track in a window of its own, where the transport has one
   * (`capabilities.popOut`; call-layout-plan.md stage 5). Forwarded like
   * `attachVideo`; the subscription stays the caller's, through
   * `setTileVisible(..., "pip")` and `setTileSize`. Rejects with no call.
   */
  popOut(
    identity: string,
    source: VideoSource,
    options: PopOutOptions,
    events: PopOutEvents,
  ): Promise<PopOut> {
    const transport = this.#transport;
    if (!transport) return Promise.reject(new Error("no call"));
    return transport.popOut(identity, source, options, events);
  }

  /**
   * Something is drawn over a video surface, or no longer is. Decided by
   * the surface itself from ui/back.ts's overlay depth (the call page and
   * the bar each know their own position); only the native transport,
   * whose tiles sit above the page, acts on it.
   */
  setSurfaceCovered(surface: VideoSurface, covered: boolean): void {
    this.#transport?.setSurfaceCovered(surface, covered);
  }

  /**
   * A tile came on or off screen. Drives subscribe/unsubscribe and layer.
   *
   * `kind` says what is asking. A `preview` is the call bar's thumbnail,
   * which never wants more than the low layer however big the sender's
   * picture is; a `full` tile is one somebody is actually looking at, and a
   * `pip` one is in the picture-in-picture window. The strongest asker
   * wins, so a face that is both previewed in the bar and drawn large on
   * the call page gets the large tile's layer -- `full` last-write would
   * otherwise let a preview quietly downgrade a tile. How large is
   * `setTileSize`'s.
   */
  setTileVisible(
    identity: string,
    source: VideoSource,
    visible: boolean,
    kind: TileKind = "full",
  ): void {
    const key = `${identity}/${source}`;
    const asking = this.#visibleTiles.get(key) ?? new Set<TileKind>();
    if (visible) asking.add(kind);
    else asking.delete(kind);
    if (asking.size === 0) this.#visibleTiles.delete(key);
    else this.#visibleTiles.set(key, asking);
    this.#applySubscription(identity, source);
  }

  /**
   * How big one asker draws a track, from `ui/voice/tile-size.ts` (already
   * settled and with its hysteresis applied), or null when that asker is
   * gone. Several tiles of one track can exist -- the call page's, the PiP
   * window -- and the largest visible one decides the layer.
   */
  setTileSize(
    identity: string,
    source: VideoSource,
    kind: TileKind,
    size: TileSize | null,
  ): void {
    const key = `${identity}/${source}`;
    const sizes = this.#tileSizes.get(key) ?? new Map<TileKind, TileSize>();
    if (sizes.get(kind) === (size ?? undefined)) return;
    if (size === null) sizes.delete(kind);
    else sizes.set(kind, size);
    if (sizes.size === 0) this.#tileSizes.delete(key);
    else this.#tileSizes.set(key, sizes);
    // Our own tiles are local previews: there is nothing to subscribe to.
    if (identity !== "self") this.#applySubscription(identity, source);
  }

  /** Put a tile on the call page's stage (`identity/source`), or null to
   *  let the page choose. Layout only since stage 4 of
   *  call-layout-plan.md: the layer follows the size the stage draws the
   *  tile at (`setTileSize`), not the staging itself. */
  stage(key: string | null): void {
    if (this.#state.staged === key) return;
    this.#set({ staged: key });
  }

  /**
   * Rejoin this one call through the webview engine.
   *
   * For a shell whose native engine cannot capture the source asked for,
   * or cannot put a received frame on screen at all
   * (docs/prompts/video-execution-handoff.md §0): somebody who wants video
   * on this device pays one reconnect -- a second or two of silence -- and
   * gets it. When this was written that was every desktop shell. Since
   * stage 3N on macOS and W4 on Windows the native engine does all of video
   * there, so only a shell whose probe says otherwise still needs this:
   * Linux, or an installed Windows shell built between W3 and W4, which
   * renders and shares but has no camera. The `nativeMedia` preference is
   * deliberately untouched: they did not change their mind about audio,
   * and the next call starts on their engine again.
   *
   * `tellServer: false` on the way out: the participant row is about to be
   * re-taken by the same device, and telling the server we left would end
   * a one-person call underneath us.
   */
  async switchEngineForThisCall(): Promise<void> {
    const plan = this.#plan;
    if (!plan || this.#state.engineOverride === "webview") return;
    // Read before the teardown: a hang-up while it runs ends the switch too.
    const leaves = this.#leaves;
    await this.#teardown({ tellServer: false, error: null, keepPlan: true });
    this.#set({ engineOverride: "webview" });
    await this.#join(plan, "webview", leaves);
  }

  /** From a tap: the browser's autoplay policy needs one. */
  async startAudio(): Promise<void> {
    const transport = this.#transport;
    if (!transport) return;
    try {
      await transport.startPlayback();
      this.#set({ playbackBlocked: transport.playbackBlocked() });
    } catch {
      this.#set({ playbackBlocked: true });
    }
  }

  /**
   * One reading of where the sound is, for the bar's details. The numbers
   * are the transport's; the mic's permission failure and the encryption
   * counters are this session's. Null when there is no call to read.
   */
  async sampleDiagnostics(): Promise<VoiceDiagnostics | null> {
    const transport = this.#transport;
    if (!transport) return null;
    const state = this.#state;
    const stats = await transport.sampleStats();
    if (!stats) return null;

    const roster = new Map(transport.participants().map((p) => [p.identity, p]));
    const peers: PeerDiagnostics[] = stats.peers.map((peer) => {
      const known = roster.get(peer.identity);
      return {
        identity: peer.identity,
        name: known?.name ?? peer.identity,
        level: known?.audioLevel ?? 0,
        speaking: known?.speaking ?? false,
        encrypted: known?.encrypted ?? false,
        bytesReceived: peer.bytesReceived,
        audioEnergy: peer.audioEnergy,
        concealedSamples: peer.concealedSamples,
        playing: peer.playing,
      };
    });
    peers.sort((a, b) => a.name.localeCompare(b.name));

    return {
      at: Date.now(),
      mic: micStatus({ ...stats.mic, failure: this.#micFailure }),
      micLevel: transport.localAudioLevel(),
      packetsSent: stats.packetsSent,
      roundTripMs: stats.roundTripMs,
      echo: stats.echo,
      peers,
      encryptionErrors: this.#encryptionErrors,
      lastEncryptionError: this.#lastEncryptionError,
      keyEpoch: state.keyEpoch,
      e2ee: state.e2ee,
      transform: transport.frameTransform(),
      playbackBlocked: state.playbackBlocked,
      quality: state.quality,
      grant: grantLine(state.grant),
      capabilities: state.capabilities,
      video: [
        ...stats.video.map((track) => ({
          label:
            track.identity === "self"
              ? `Your ${track.source === "camera" ? "camera" : "screen"}`
              : `${roster.get(track.identity)?.name ?? track.identity}'s ${
                  track.source === "camera" ? "camera" : "screen"
                }`,
          line: videoLine(track),
        })),
        // The native engine's own counters, as one more row: whether the
        // camera is delivering, and whether tiles are bound and drawing
        // (docs/regression/desktop.md's D-30 reads it).
        ...(stats.native ? [{ label: "Native tiles", line: nativeVideoLine(stats.native) }] : []),
      ],
      route: stats.route ?? null,
      rates: stats.rates ? { ...stats.rates, sounds: soundsSampleRate() } : null,
    };
  }

  // -- joining -------------------------------------------------------------

  /** `leaves`: `#leaves` when the join was asked for; a `leave()` since then
   *  and before this join has its `JoinAttempt` ends it. */
  async #join(
    plan: JoinPlan,
    engineOverride: "webview" | null = null,
    leaves = this.#leaves,
  ): Promise<void> {
    if (this.#orphanCheck) {
      await this.#orphanCheck;
      // And again now (a no-op while this page holds a call, including
      // through an engine switch, which keeps the lock). The load's check
      // answered once, and a call can reach the shell after it: the old
      // page's connect outlasting the check's wait, or a check that could not
      // take the lock. Found here, before the server is told anything, it is
      // adopted or closed as at load -- rather than left playing while this
      // join's connect is refused as `already_connected`, after the server
      // has already been told this device is joining.
      await this.#checkOrphan(0).catch(() => {
        // As at load: a failed check leaves things as they were.
      });
      // Hung up while the checks ran, with no attempt yet to supersede.
      if (this.#leaves !== leaves) return;
    }
    if (this.#state.phase !== "idle" && this.#state.phase !== "elsewhere") {
      if (this.#state.conversationId === plan.conversation.id) return;
      // Switching rooms: out of the old one first, then in.
      await this.#teardown({ tellServer: true, error: null });
    }
    // And after that teardown, or the engine switch's before this join: the
    // last point where a leave can have found no attempt.
    if (this.#leaves !== leaves) return;
    // From here every await is followed by a check that nothing superseded
    // this join (`JoinAttempt`) -- the pattern `#adopt` already had. Without
    // it a hang-up during "Connecting…" only looked like one: the join woke up
    // afterwards and carried on into the call, which on the native engine
    // meant a live room and a published microphone that nothing on the page
    // could end (client-voice-1).
    this.#supersedeJoin(false);
    const attempt: JoinAttempt = { live: true, leaveOnAbandon: false };
    this.#attempt = attempt;
    // The microphone is "starting" for the whole join: a press before its
    // publish is recorded and applied by it (setMicMuted).
    this.#micStarting = attempt;
    const micAskedAtStart = this.#micAsked;
    const lock = await this.#acquireLock();
    if (lock !== true) {
      if (!attempt.live) return;
      this.#supersedeJoin(false);
      this.#set(
        lock === "unsupported"
          ? { ...IDLE, error: NO_WEB_LOCKS }
          : { ...IDLE, phase: "elsewhere", error: "You are in a call in another window." },
      );
      return;
    }
    if (!attempt.live) return;
    this.#leaving = false;
    this.#plan = plan;
    // Sealed unless the conversation says the server may read it: a
    // public or invite-only hub channel relays media in the clear, the
    // media half of the readable-hub exception (CLAUDE.md rule 1).
    const e2ee = !isServerReadable(plan.conversation.hubVisibility ?? null);
    this.#set({
      ...IDLE,
      phase: "connecting",
      conversationId: plan.conversation.id,
      kind: plan.kind,
      e2ee,
      engineOverride,
      nativeEngine: transportIsNative(engineOverride),
    });

    let result: JoinResult;
    try {
      result = await plan.obtain();
    } catch (error) {
      if (!attempt.live) return;
      await this.#teardown({ tellServer: false, error: joinError(error) });
      return;
    }
    if (!attempt.live) {
      // The server has made this device a participant (and, for a new call,
      // is ringing), and the teardown that superseded this join did not know
      // the call yet. A hang-up is a hang-up: say we left.
      if (attempt.leaveOnAbandon) await leaveAbandoned(plan, result.call.id);
      return;
    }
    this.#set({ call: result.call });
    // Listening from here rather than from the end of the join: a callee who
    // answers while this device is still deriving the key or connecting sends
    // their `active` frame now, and a frame nobody heard is repaired only by
    // the next transition -- often the hang-up (row W-58). Until `joined()`
    // the handler records what it hears and acts on none of it but the
    // ringing; the join reads the record once it is in the room.
    const joined = this.#watchSync(result.call.id);

    let derived: { epoch: number; secret: Uint8Array } | null = null;
    if (e2ee) {
      derived = await this.#deriveKeyWithPatience(plan.conversation.id, result.call, attempt);
      // Superseded while waiting: the teardown knew the call and told the
      // server; nothing here to undo.
      if (!attempt.live) return;
      if (!derived) {
        await this.#teardown({
          tellServer: true,
          error: "Encryption for this conversation is not ready on this device yet. Try again in a moment.",
        });
        return;
      }
    }

    const prefs = loadVoicePrefs();
    const grant = result.video ?? null;
    const transport = createTransport(engineOverride);
    this.#transport = transport;
    const account = loadSession();
    const handoff: Handoff | null = account
      ? {
          v: 1,
          userId: account.user.id,
          callId: result.call.id,
          conversationId: plan.conversation.id,
          hubVisibility: plan.conversation.hubVisibility ?? null,
          kind: plan.kind,
          e2ee,
          // The connect's start rather than its end, a second or so early:
          // the note has to be handed over with the connect.
          connectedAt: Date.now(),
          grant,
          call: result.call,
        }
      : null;
    try {
      await transport.connect(
        {
          url: result.url,
          token: result.token,
          e2ee,
          maxBitrate: audioPresetFor(prefs.audioQuality).maxBitrate,
          processing: {
            echoCancellation: prefs.echoCancellation,
            noiseSuppression: prefs.noiseSuppression,
            autoGainControl: prefs.autoGainControl,
          },
          micDeviceId: prefs.micDeviceId,
          speakerDeviceId: prefs.speakerDeviceId,
          key: derived,
          video: videoOptionsFor(grant, e2ee, prefs.videoQuality),
          handoff: handoff ? encodeHandoff(handoff) : null,
        },
        this.#events(),
      );
    } catch (error) {
      // A hang-up during the connect rejects it ("Client initiated
      // disconnect" in the browser, an abort natively), and the hang-up's
      // teardown has already done everything: a second one here was a
      // second leave and, sometimes, a red error after a deliberate hang-up.
      if (!attempt.live) {
        await transport.disconnect();
        return;
      }
      await this.#teardown({ tellServer: true, error: connectError(error) });
      return;
    }
    if (!attempt.live) {
      // Connected after all, into a call already left: the teardown closed
      // this transport while it connected, and closing it again is how a
      // transport that could not tell finds out (idempotent otherwise).
      await transport.disconnect();
      return;
    }
    // Back in the call whose room was being asked about: the room exists
    // after all (a gone room refuses the connect), and this device's row is
    // live again, which a late leave must not close.
    if (this.#followUp?.callId === result.call.id) {
      this.#followUp.run.cancel();
      this.#followUp = null;
    }
    for (const set of this.#volumes.values()) {
      transport.setParticipantVolume(set.userId, set.volume, set.kind);
    }

    this.#set({
      phase: "connected",
      connectedAt: Date.now(),
      keyEpoch: derived?.epoch ?? null,
      playbackBlocked: transport.playbackBlocked(),
      // From what is true now, not the join answer's snapshot: the callee
      // may have answered during the connect, and be in the room already --
      // which no participant-joined event reports on either engine.
      ringing: callerIsRinging({
        kind: plan.kind,
        status: this.#state.call?.status ?? result.call.status,
        othersInRoom: transport.participants().length,
      }),
      grant,
      // Read after connect, never guessed from a platform: the same
      // transport answers differently on a browser without
      // getDisplayMedia.
      capabilities: transport.capabilities(),
    });
    this.#refreshParticipants();
    this.#announce();
    if (this.#state.ringing) this.#ringback = startRingback();

    // The microphone last, so a refused permission leaves a listen-only
    // participant rather than no call at all. Published muted when joining
    // muted: never unmuted first, not even for the round trip a publish then
    // a mute took (Connor's decision on client-voice-15).
    // A press during the join is the person's own answer and wins over the
    // room's default.
    const startMuted =
      this.#micAsked !== micAskedAtStart
        ? this.#micWanted
        : shouldJoinMuted({
            kind: plan.kind,
            preference: prefs.joinMute,
            serverJoinMuted: result.joinMuted,
          });
    this.#micWanted = startMuted;
    this.#busy.mic += 1;
    try {
      await transport.startMicrophone(startMuted);
      if (!attempt.live) return;
      this.#micFailure = null;
      // A mute or unmute pressed while the publish was in flight was only
      // recorded (setMicMuted); apply the latest now, and any pressed while
      // that was being applied after it.
      let applied = startMuted;
      while (this.#micWanted !== applied) {
        const wanted = this.#micWanted;
        await transport.setMicrophoneEnabled(!wanted);
        if (!attempt.live) return;
        applied = wanted;
      }
      this.#set({ micMuted: applied });
    } catch (error) {
      if (!attempt.live) return;
      this.#micFailure = micFailure(error);
      this.#micWanted = true;
      this.#set({ micMuted: true, error: micError(error) });
    } finally {
      this.#busy.mic -= 1;
      if (this.#micStarting === attempt) this.#micStarting = null;
    }
    if (!attempt.live) return;
    this.#attempt = null;

    // Seed the chime's baseline before the first roster read that could
    // fire it: joining a call somebody is already on camera in is not an
    // event, it is the state you arrived in.
    this.#liveVideo = liveVideoKeys(this.#transport?.participants() ?? []);

    if (e2ee) this.#watchEpoch(plan.conversation.id, result.call.id);
    this.#watchVisibility();
    joined();
    blip("join");
  }

  // -- a call from before a reload --------------------------------------------

  /**
   * Adopt or close a call the shell is running that this page did not join
   * (`orphanDecision`). Runs one at a time -- the load's check, a join's and
   * a background retry can overlap, and two takeovers of one call would each
   * believe they held the lock -- and does nothing while this page holds a
   * call of its own, since then the shell's call is that one.
   *
   * `lockWaitMs`: how long to queue for the voice lock -- at load, long
   * enough for the reloaded page's hold to drain; afterwards, not at all,
   * since by then a held lock is another window's.
   */
  #checkOrphan(lockWaitMs: number): Promise<"settled" | "lock-busy"> {
    const run = this.#orphanRuns.then(() => {
      const holdsNothing = this.#state.phase === "idle" || this.#state.phase === "elsewhere";
      if (!holdsNothing || this.#releaseLock) return "settled" as const;
      return this.#checkOrphanNow(lockWaitMs);
    });
    this.#orphanRuns = run.catch(() => undefined);
    return run;
  }

  async #checkOrphanNow(lockWaitMs: number): Promise<"settled" | "lock-busy"> {
    const found = await findOrphanedCall();
    if (!found) return "settled";
    // The shell's call belongs to whichever page of this profile holds the
    // voice lock. Not this one yet: the reloaded page's hold drains with its
    // document. A lock that stays held is another window's, and so is the
    // call -- nothing here touches it.
    const lock = await this.#acquireLock(lockWaitMs);
    // Unsupported: nothing here can tell whose call it is, so it is left
    // alone, and not retried -- asking again will not add the API.
    if (lock === "unsupported") return "settled";
    if (!lock) return "lock-busy";
    const decision = orphanDecision({ orphan: found.call, userId: this.#callHolder });
    if (decision.kind === "adopt") {
      await this.#adopt(found, decision.handoff);
      return "settled";
    }
    await found.discard();
    this.#releaseLock?.();
    this.#releaseLock = null;
    if (decision.kind === "drop" && decision.followUp) {
      this.#followUpRoom(decision.followUp.callId, decision.followUp.unsettled);
    }
    return "settled";
  }

  /**
   * The load's check found a call but not the lock within its wait. Usually
   * that is another window's call, and asking again finds the same; but a
   * reloaded page whose hold is slow to drain would otherwise leave its call
   * playing with nothing on screen until the next join. So ask again a few
   * times, in the background -- a join does not wait on these -- and only
   * while this page holds no call of its own.
   */
  #retryOrphanLater(triesLeft: number): void {
    if (triesLeft <= 0) return;
    setTimeout(() => {
      void this.#checkOrphan(0).then(
        (outcome) => {
          if (outcome === "lock-busy") this.#retryOrphanLater(triesLeft - 1);
        },
        () => {
          // As at load.
        },
      );
    }, ORPHAN_RETRY_MS);
  }

  /**
   * Take over the shell's running call as if this page had joined it: the
   * same state, watchers and events as the end of `#join`, from the handoff
   * and the shell's reading instead of a join answer. No token is fetched and
   * nothing reconnects, so nobody in the call hears a gap.
   *
   * The key epoch is left unknown on purpose: the first epoch tick then
   * derives the group's current key and hands it over, which is the key the
   * shell already has unless the group turned while no page was watching --
   * and then it is the repair.
   */
  async #adopt(found: OrphanedTransport, handoff: Handoff): Promise<void> {
    this.#leaving = false;
    const conversation: VoiceTarget = {
      id: handoff.conversationId,
      hubVisibility: handoff.hubVisibility,
    };
    this.#plan = {
      kind: handoff.kind,
      conversation,
      // The engine switch re-runs this: the call by id, which the server
      // takes as a join for the starter as well.
      obtain:
        handoff.kind === "room"
          ? () => joinVoiceRoom(handoff.conversationId)
          : () => answerCall(handoff.callId),
    };
    this.#set({
      ...IDLE,
      phase: "connecting",
      conversationId: handoff.conversationId,
      kind: handoff.kind,
      call: handoff.call,
      e2ee: handoff.e2ee,
      nativeEngine: true,
    });
    const joined = this.#watchSync(handoff.callId);
    // The call's status now, asked of the server alongside the takeover: the
    // handoff's snapshot is the join answer, never updated, and for whoever
    // started the call it says `ringing` for good (`adoptedCallStatus`).
    // Bounded, because the call is already running and the page should show
    // it; a status not known in time is simply not known.
    const fetching = new Promise<Call | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ADOPT_STATUS_WAIT_MS);
      fetchCall(handoff.callId).then(
        ({ call }) => {
          clearTimeout(timer);
          resolve(call.id === handoff.callId ? call : null);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
    const prefs = loadVoicePrefs();
    let adopted: Awaited<ReturnType<OrphanedTransport["adopt"]>>;
    try {
      adopted = await found.adopt(
        {
          video: videoOptionsFor(handoff.grant, handoff.e2ee, prefs.videoQuality),
          speakerDeviceId: prefs.speakerDeviceId,
        },
        this.#events(),
      );
    } catch {
      // Could not be taken over: out the way a hang-up goes -- the shell's
      // room closed, then the server told. By the call's id, which the
      // handoff always has (the join-time snapshot `teardown` reads may not
      // have survived decoding). The room was there a moment ago, so this
      // device still holds the call's row and the leave cannot take out
      // another device's.
      await found.discard();
      await this.#teardown({ tellServer: false, error: "The call ended when the page reloaded." });
      try {
        await leaveCall(handoff.callId);
      } catch {
        // The SFU's departure webhook heals a lost leave.
      }
      return;
    }
    const { transport, call } = adopted;
    const fetched = await fetching;
    if (this.#leaving) {
      // The room ended while the takeover was being wired, and an event
      // replayed inside it already tore this session down -- with no
      // transport to close yet, so it is closed here.
      await transport.disconnect();
      return;
    }
    this.#transport = transport;
    if (call.state === "disconnected") {
      // Ended between the two readings: what the transport would have said.
      await this.#teardown({ tellServer: false, error: "The call ended" });
      const unsettled = transportEndFor(call.reason, call.endpoint).unsettled;
      if (unsettled) this.#followUpRoom(handoff.callId, unsettled);
      return;
    }
    // A frame heard during the takeover replaced the snapshot in the state
    // (`#watchSync` writes a new record); the snapshot itself is no reading.
    const current = this.#state.call;
    const status = adoptedCallStatus({
      heard: current !== handoff.call ? (current?.status ?? null) : null,
      fetched: fetched?.status ?? null,
    });
    if (status === "ended") {
      // The server ended the call while no page listened: what its `ended`
      // frame would have done had one been here to hear it.
      await this.#teardown({ tellServer: false, error: null });
      return;
    }
    if (fetched) this.#set({ call: { ...fetched, status: status ?? fetched.status } });
    // The chime's baseline, before the first roster read that could fire it.
    this.#liveVideo = liveVideoKeys(transport.participants());
    this.#set({
      phase: call.state === "reconnecting" ? "reconnecting" : "connected",
      quality: transport.quality(),
      connectedAt: handoff.connectedAt,
      keyEpoch: null,
      playbackBlocked: transport.playbackBlocked(),
      // Never from the handoff's snapshot: an answered call with nobody else
      // in it now would read "Calling…" with the ringback looping.
      ringing: adoptedRinging({
        kind: handoff.kind,
        status,
        othersInRoom: transport.participants().length,
      }),
      grant: handoff.grant,
      capabilities: transport.capabilities(),
      micMuted: !call.micOpen,
      camera: { on: call.camera, paused: false },
      screen: { on: call.screen },
    });
    this.#micWanted = !call.micOpen;
    this.#refreshParticipants();
    this.#announce();
    if (this.#state.ringing) this.#ringback = startRingback();
    if (handoff.e2ee) {
      this.#watchEpoch(handoff.conversationId, handoff.callId);
      void this.#refreshKey(handoff.conversationId, handoff.callId);
    }
    this.#watchVisibility();
    joined();
  }

  async #acquireLock(waitMs = 0): Promise<boolean | "unsupported"> {
    // Already held by this session, so do not ask again.
    //
    // The engine switch (`switchEngineForThisCall`) tears the transport
    // down with `keepPlan` and rejoins, and that teardown deliberately does
    // *not* let the lock go -- the call never left this window. Asking a
    // second time from the context that already holds it is answered "not
    // available" like any other conflict, so the rejoin reported the call as
    // happening in another window and the switch failed every time. Found by
    // D-28 on 2026-09-08, the first run of that row.
    if (this.#releaseLock) return true;
    // Web Locks are a hard requirement (Safari and iOS 15.4+; the sync
    // engine will not start without them either, `hasWebLocks`). Without
    // one there is no telling whether another window of this profile holds
    // a call, so a join fails plainly rather than running uncoordinated.
    if (typeof navigator === "undefined" || !navigator.locks) return "unsupported";
    // `waitMs`: queue for the lock that long, rather than asking once.
    const options: LockOptions =
      waitMs > 0 && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(waitMs) }
        : { ifAvailable: true };
    return await new Promise<boolean>((resolve) => {
      void navigator.locks
        .request(LOCK_NAME, options, (lock) => {
          if (!lock) {
            resolve(false);
            return Promise.resolve();
          }
          return new Promise<void>((release) => {
            this.#releaseLock = release;
            resolve(true);
          });
        })
        .catch(() => resolve(false));
    });
  }

  async #deriveKeyWithPatience(
    conversationId: string,
    call: Call,
    attempt: JoinAttempt,
  ): Promise<{ epoch: number; secret: Uint8Array } | null> {
    const handshake = e2e.handshake;
    if (!handshake) return null;
    const started = Date.now();
    const deadline = started + KEY_WAIT_MS;
    const startedByMe = call.startedByUserId === loadSession()?.user.id;
    for (;;) {
      try {
        const derived = await deriveCallKey(handshake, conversationId, call.id);
        if (derived) {
          if (this.#state.error === WAITING_FOR_KEY) this.#set({ error: null });
          return derived;
        }
      } catch {
        // Treated as "not yet": the sweep may be mid-join.
      }
      // Superseded: the caller checks and stops, and "Setting up
      // encryption…" must not land on the idle state the teardown left.
      if (Date.now() >= deadline || !attempt.live) return null;
      this.#set({ error: WAITING_FOR_KEY });
      // Nothing else is about to make the group: a conversation nobody has
      // written in yet has none, and the background sweep is in no hurry.
      sync.wantGroup(
        conversationId,
        mayCreateForCall({ startedByMe, waitedMs: Date.now() - started }),
      );
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  // -- the transport's events ------------------------------------------------

  #events(): Parameters<VoiceTransport["connect"]>[1] {
    return {
      participantJoined: () => {
        this.#stopRingback();
        this.#set({ ringing: false });
        this.#refreshParticipants();
        blip("join");
      },
      participantLeft: () => {
        this.#refreshParticipants();
        blip("leave");
      },
      rosterChanged: () => this.#refreshParticipants(),
      speakersChanged: () => this.#refreshParticipantsSoon(),
      videoChanged: () => {
        this.#refreshParticipants();
        // A publication that appeared after its tile mounted has to be
        // told what that tile wants; a tile that is already visible would
        // otherwise sit unsubscribed until the next scroll.
        this.#applyAllSubscriptions();
      },
      connection: (state, quality, end) => {
        if (this.#leaving) return;
        if (state === "reconnecting") this.#set({ phase: "reconnecting", quality });
        else if (state === "connected") this.#set({ phase: "connected", quality });
        else {
          // The SFU ended it (a moderator, the room closing, the call
          // ending, or a network the transport gave up on). Usually nothing
          // to tell the server: it either did this or the SFU's
          // `participant_left` webhook tells it.
          //
          // Except when the room itself is gone (`end.roomGone`, the SFU's
          // own answer): an SFU that restarted forgot the room and everyone
          // in it and sends no webhook for anybody, so without this leave
          // the call stayed open with every `left_at` null (rig,
          // 2026-09-27) until the sweep's hour for a room it cannot see.
          // Leaving is safe only because the room is gone: `leaveCall` acts
          // on this *user's* row, and while the room exists that row may
          // be this account's other device, which took the call over.
          //
          // And when nobody could say yet (`end.unsettled`), the call leaves
          // the screen now and the question keeps being asked: a client
          // gives up on an SFU exactly when it cannot reach it.
          const call = this.#state.call;
          void this.#teardown({ tellServer: end?.roomGone === true, error: "The call ended" });
          if (call && end?.unsettled) this.#followUpRoom(call.id, end.unsettled);
        }
      },
      playbackChanged: (blocked) => this.#set({ playbackBlocked: blocked }),
      encryptionError: (reason) => {
        // Counted, not surfaced as an error: a few are expected at an
        // epoch turn. The details panel shows the count, which is how a
        // key mismatch is told apart from a silent microphone.
        this.#encryptionErrors += 1;
        this.#lastEncryptionError = reason;
        this.#refreshParticipantsSoon();
        this.#nudgeGroup();
      },
      localChanged: () => this.#onLocalChanged(),
    };
  }

  /**
   * The transport says this device's own media changed. For a change the page
   * made, the request's own settle already says so (`localMediaPatch` leaves
   * a busy source alone); this is for the ones it did not -- a moderator's
   * mute or stop-video, the browser's "Stop sharing" -- which before this
   * left the buttons saying the opposite of what everybody else saw
   * (client-voice-2). Each ticket is bumped so a request still settling
   * cannot write over the reading.
   */
  #onLocalChanged(): void {
    const transport = this.#transport;
    if (!transport || this.#leaving) return;
    const reading = transport.localMedia();
    const patch = localMediaPatch({
      reading,
      state: this.#state,
      busy: {
        mic: this.#busy.mic > 0 || this.#micStarting?.live === true,
        camera: this.#busy.camera > 0,
        screen: this.#busy.screen > 0 || this.#screenPending !== null,
      },
    });
    if (patch) {
      if (patch.micMuted !== undefined) {
        this.#micAsked += 1;
        this.#micWanted = patch.micMuted;
      }
      if (patch.camera) {
        this.#cameraAsked += 1;
        this.#cameraWanted = null;
      }
      if (patch.screen) this.#screenAsked += 1;
      this.#set(patch);
    }
    if (reading.screenStopped) this.#releaseScreen();
  }

  /**
   * The server stopped this device's share, by muting it. The capture behind
   * it is still running, with the browser's or the system's "sharing your
   * screen" sign up, and its sound is still published. Closing it is what the
   * person would have to press Stop for.
   *
   * Only ever on the server's word (`LocalMedia.screenStopped`, or its
   * VIDEO_OVER_GRANT frame), never on a reading of `screen: false`: a share
   * reads off for a moment as it starts, and taking that for an end stopped
   * one healthy share in ten on Windows (rig, 2026-12-22).
   *
   * Not `setScreenShareEnabled(false)`: that would clear the line saying why
   * the share stopped. It is held as the pending request all the same, so a
   * new share pressed meanwhile cannot be the one this stops.
   */
  #releaseScreen(): void {
    const transport = this.#transport;
    if (!transport) return;
    const pending = this.#screenPending;
    if (pending) {
      // Stopped while it was still starting: look again once it has.
      void pending.then(() => {
        if (this.#transport === transport) this.#onLocalChanged();
      });
      return;
    }
    this.#busy.screen += 1;
    const settled: Promise<void> = transport.setScreenShareEnabled(false).then(
      () => undefined,
      (error: unknown) => console.warn("could not release a stopped share", error),
    );
    this.#screenPending = settled;
    void settled.then(() => {
      this.#busy.screen -= 1;
      if (this.#screenPending === settled) this.#screenPending = null;
    });
  }

  /**
   * A frame that would not open is the one signal that this device may be
   * behind on the group's epoch when the socket is down (the `mls_commit`
   * frame is the fast path). Ask the sweep to reconcile this conversation
   * now, at most once per KEY_NUDGE_MS -- a mismatch fails fifty frames a
   * second, and the reconcile is a network round trip.
   */
  #nudgeGroup(): void {
    const now = Date.now();
    if (now - this.#lastNudge < KEY_NUDGE_MS) return;
    this.#lastNudge = now;
    const conversationId = this.#state.conversationId;
    const session = loadSession();
    if (!conversationId || !session || !this.#state.e2ee || this.#leaving) return;
    void mlsSync
      .reconcileConversation(conversationId, {
        userId: session.user.id,
        deviceId: session.device.id,
      })
      .catch(() => {
        // The sweep will try again on its own cadence.
      });
  }

  #refreshParticipantsSoon(): void {
    if (this.#refreshTimer) return;
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      this.#refreshParticipants();
    }, SPEAKER_REFRESH_MS);
  }

  #refreshParticipants(): void {
    const transport = this.#transport;
    if (!transport) return;
    const participants: VoiceParticipant[] = transport.participants().map((p) => ({
      userId: p.userId,
      identity: p.identity,
      name: p.name,
      speaking: p.speaking,
      micMuted: p.micMuted,
      encrypted: p.encrypted,
      volume: this.#volumes.get(volumeKey(p.userId, "microphone"))?.volume ?? 1,
      screenAudio: p.screenAudio,
      screenVolume: this.#volumes.get(volumeKey(p.userId, "screen"))?.volume ?? 1,
      camera: p.camera,
      screen: p.screen,
      cameraMuted: p.cameraMuted,
    }));
    participants.sort((a, b) => a.name.localeCompare(b.name));
    this.#set({
      participants,
      encryptionErrors: this.#encryptionErrors,
      lastEncryptionError: this.#lastEncryptionError,
    });
    this.#settleRinging();
    this.#chimeForNewVideo(participants);
  }

  /**
   * A short sound when somebody else's video comes on.
   *
   * Here rather than on a transport event because this is the one place
   * every path -- a publish, a subscribe, a mute, a roster refresh --
   * converges, and the decision is a transition rather than a state
   * (`rules.ts`'s `videoJustStarted`). Silent while this device is still
   * joining, or the first read of a call joined in progress would announce
   * everybody who was already on camera.
   */
  #chimeForNewVideo(participants: readonly VoiceParticipant[]): void {
    const live = liveVideoKeys(participants);
    const previous = this.#liveVideo;
    this.#liveVideo = live;
    if (this.#state.phase !== "connected") return;
    if (videoJustStarted(previous, live).length === 0) return;
    blip("video");
  }

  // -- video subscriptions ---------------------------------------------------

  /**
   * What this viewer asks the SFU for, for one remote track. The decision
   * is `rules.ts`'s `subscriptionFor`; this is the plumbing around it.
   *
   * Skipped entirely where the transport cannot render video: the native
   * engine has no tiles, so nothing is visible, so nothing is asked for --
   * and asking would be a no-op anyway.
   */
  #applySubscription(identity: string, source: VideoSource): void {
    const transport = this.#transport;
    if (!transport || !this.#state.capabilities.renderVideo) return;
    const asking = this.#visibleTiles.get(`${identity}/${source}`);
    const quality = subscriptionFor({
      visible: asking !== undefined && asking.size > 0,
      // Only a preview is asking: the bar's thumbnail, which is 96 pixels
      // wide and must not pull a screen share's full resolution.
      preview:
        asking !== undefined && asking.size > 0 && !asking.has("full") && !asking.has("pip"),
      // The biggest any visible asker draws it (call-layout-plan.md stage
      // 4). A tile that has not measured itself yet reads as small.
      size: this.#drawnSize(`${identity}/${source}`, asking),
      source,
      // Everybody in the room, this device included: the layer cutoff is
      // about how many streams the SFU is fanning out, not how many other
      // people there are.
      participants: this.#state.participants.length + 1,
      topLayerCallSize: this.#state.grant?.topLayerCallSize ?? null,
    });
    // When, not what: `paceSubscription` keeps an off and an on from
    // reaching the SDK close together, which leaves a tile black for good.
    const key = `${identity}/${source}`;
    const paced = this.#paced.get(key) ?? {
      sent: null,
      sentAt: null,
      offWantedSince: null,
      timer: null,
    };
    this.#paced.set(key, paced);
    const now = Date.now();
    if (quality !== "off") paced.offWantedSince = null;
    else paced.offWantedSince ??= now;
    if (paced.timer) clearTimeout(paced.timer);
    paced.timer = null;
    const pace = paceSubscription({
      want: quality,
      sent: paced.sent,
      sentAt: paced.sentAt,
      offWantedSince: paced.offWantedSince,
      now,
    });
    if (!pace.send) {
      paced.timer = setTimeout(() => {
        paced.timer = null;
        this.#applySubscription(identity, source);
      }, pace.waitMs);
      return;
    }
    paced.sent = quality;
    paced.sentAt = now;
    if (quality === "off") paced.offWantedSince = null;
    transport.setVideoSubscription(identity, source, quality);
  }

  /** The largest size reported by an asker that is currently visible. */
  #drawnSize(key: string, asking: Set<TileKind> | undefined): TileSize | null {
    const sizes = this.#tileSizes.get(key);
    if (!sizes || !asking) return null;
    const visible: TileSize[] = [];
    for (const [kind, size] of sizes) if (asking.has(kind)) visible.push(size);
    return largestTileSize(visible);
  }

  #clearPacing(): void {
    for (const paced of this.#paced.values()) if (paced.timer) clearTimeout(paced.timer);
    this.#paced.clear();
  }

  #applyAllSubscriptions(): void {
    for (const participant of this.#state.participants) {
      for (const source of ["camera", "screen"] as const) {
        this.#applySubscription(participant.identity, source);
      }
    }
  }

  /**
   * The background pause (`docs/prompts/video-plan.md` §2). Both phones
   * stop capture when the app leaves the foreground -- iOS forbids it even
   * natively -- so a camera left published while hidden is a frozen frame
   * on everybody else's screen, which is worse than an honest "camera
   * paused" tile. Screen share is not paused: it is desktop-only, and a
   * covered window still has content worth sending.
   *
   * Installed with the call and torn down with it, so nothing listens
   * between calls.
   */
  #watchVisibility(): void {
    if (this.#onVisibility || typeof document === "undefined") return;
    const handler = (): void => {
      const decision = cameraOnVisibility({
        hidden: document.visibilityState === "hidden",
        cameraOn: this.#state.camera.on,
        paused: this.#state.camera.paused,
        platformPausesCapture: capturePausesInBackground(),
      });
      if (decision === "nothing") return;
      const transport = this.#transport;
      if (!transport) return;
      // A request like any other: only the latest may say what the camera
      // is. A press made while the resume opened the device used to be
      // overwritten by the resume's settle, and a press still in flight when
      // the pause landed by the pause's (client-voice-12).
      const ticket = ++this.#cameraAsked;
      this.#cameraWanted = null;
      this.#busy.camera += 1;
      const done = (): void => {
        this.#busy.camera -= 1;
      };
      if (decision === "pause") {
        void transport
          .setCameraEnabled(false, null)
          .then(() => {
            if (ticket === this.#cameraAsked) this.#set({ camera: { on: true, paused: true } });
          })
          .catch(() => {})
          .finally(done);
        return;
      }
      void transport
        .setCameraEnabled(true, loadVoicePrefs().cameraDeviceId)
        .then(() => {
          if (ticket === this.#cameraAsked) this.#set({ camera: { on: true, paused: false } });
        })
        .catch(() => {
          if (ticket === this.#cameraAsked) this.#set({ camera: { on: false, paused: false } });
        })
        .finally(done);
    };
    document.addEventListener("visibilitychange", handler);
    this.#onVisibility = () => document.removeEventListener("visibilitychange", handler);
  }

  // -- keys over time --------------------------------------------------------

  #watchEpoch(conversationId: string, callId: string): void {
    this.#stopEpochWatch();
    this.#epochTimer = setInterval(() => {
      void this.#refreshKey(conversationId, callId);
    }, EPOCH_POLL_MS);
  }

  async #refreshKey(conversationId: string, callId: string): Promise<void> {
    const handshake = e2e.handshake;
    const transport = this.#transport;
    if (!handshake || !transport || !this.#state.e2ee || this.#leaving) return;
    try {
      const epoch = await handshake.epoch(conversationId);
      if (epoch === null || epoch === this.#state.keyEpoch) return;
      const derived = await deriveCallKey(handshake, conversationId, callId);
      if (!derived) return;
      await transport.setEpochKey(derived.secret, derived.epoch);
      this.#set({ keyEpoch: derived.epoch });
    } catch {
      // Next tick tries again; a stale key drops frames, never the call.
    }
  }

  #stopEpochWatch(): void {
    if (this.#epochTimer) clearInterval(this.#epochTimer);
    this.#epochTimer = null;
  }

  // -- the server's view -----------------------------------------------------

  /**
   * Follows the server's `call_state` frames for this call. Returns
   * `joined`, which the join calls once it has finished: before that a frame
   * is recorded (the status, and the ringing it may settle) but an `ended` is
   * held rather than acted on, because tearing down under a join that is
   * still awaiting the transport or the microphone would let the join carry
   * on into a session that no longer exists.
   */
  #watchSync(callId: string): () => void {
    let settled = false;
    let endedWhileJoining = false;
    const handle = (event: SyncEvent): void => {
      if (event.type !== "call_state" || event.callId !== callId) return;
      if (event.error === "VIDEO_OVER_GRANT") {
        // The SFU muted the track; there is nothing to undo locally except
        // the button, which must not keep saying it is on -- and a request
        // still settling must not say it again. Only the source the server
        // muted: the other is still published and still seen
        // (client-voice-6). No source is an older server's frame, and both.
        const stops = overGrantStops(event.source);
        if (stops.camera) {
          this.#cameraAsked += 1;
          this.#cameraWanted = null;
        }
        if (stops.screen) this.#screenAsked += 1;
        this.#set({
          ...(stops.camera ? { camera: { on: false, paused: false } } : {}),
          ...(stops.screen ? { screen: { on: false } } : {}),
          error: stops.line,
        });
        if (stops.screen) this.#releaseScreen();
        return;
      }
      const call = this.#state.call;
      if (call) this.#set({ call: { ...call, status: event.status, endReason: event.reason } });
      if (event.status === "ended" && !this.#leaving) {
        if (settled) void this.#teardown({ tellServer: false, error: null });
        else endedWhileJoining = true;
      } else {
        this.#settleRinging();
      }
    };
    this.#unsubscribeSync = sync.subscribe(handle);
    this.#unsubscribeBroadcasts = subscribeToBroadcasts((message) => {
      if (message.type === "call_state") handle(message);
    });
    return () => {
      settled = true;
      if (endedWhileJoining && !this.#leaving) void this.#teardown({ tellServer: false, error: null });
    };
  }

  /** Stops the caller's ringing -- the bar's "Calling…" and the ringback --
   *  once `callerIsRinging` no longer holds. Called wherever either of its
   *  inputs can move: a `call_state` frame and every roster read. */
  #settleRinging(): void {
    if (!this.#state.ringing) return;
    const status = this.#state.call?.status;
    if (!status || !this.#state.kind) return;
    const othersInRoom = this.#transport?.participants().length ?? 0;
    if (callerIsRinging({ kind: this.#state.kind, status, othersInRoom })) return;
    this.#stopRingback();
    this.#set({ ringing: false });
  }

  // -- tabs ------------------------------------------------------------------

  #announce(): void {
    const active = this.#state.phase === "connected" || this.#state.phase === "connecting" || this.#state.phase === "reconnecting";
    broadcast({
      type: "voice-state",
      phase: active ? "active" : "idle",
      callId: this.#state.call?.id ?? null,
      conversationId: this.#state.conversationId,
    });
  }

  #watchTabs(): void {
    if (this.#watchingTabs) return;
    this.#watchingTabs = true;
    subscribeToBroadcasts((message) => {
      if (message.type !== "voice-state") return;
      if (this.#state.phase !== "idle" && this.#state.phase !== "elsewhere") return;
      if (message.phase === "active") {
        this.#set({ ...IDLE, phase: "elsewhere", conversationId: message.conversationId });
      } else if (this.#state.phase === "elsewhere") {
        this.#set({ ...IDLE });
      }
    });
  }

  // -- leaving ---------------------------------------------------------------

  async #teardown(input: {
    tellServer: boolean;
    error: string | null;
    /** The engine switch: the same call is about to be rejoined, so the
     *  plan and the override must survive this teardown. */
    keepPlan?: boolean;
  }): Promise<void> {
    this.#leaving = true;
    // A join still under way stops at its next check (`JoinAttempt`).
    this.#supersedeJoin(input.tellServer);
    // A mute still settling against the transport going away must not write
    // into whatever state comes next. (Not the camera's or the screen's
    // ticket: the engine switch tears down *inside* a camera or screen
    // press, which then carries on into the rejoined call.)
    this.#micAsked += 1;
    this.#micWanted = false;
    this.#micFailure = null;
    this.#encryptionErrors = 0;
    this.#lastEncryptionError = null;
    const { call, kind, conversationId } = this.#state;
    this.#stopRingback();
    this.#stopEpochWatch();
    if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
    this.#refreshTimer = null;
    this.#unsubscribeSync?.();
    this.#unsubscribeSync = null;
    this.#unsubscribeBroadcasts?.();
    this.#unsubscribeBroadcasts = null;
    this.#onVisibility?.();
    this.#onVisibility = null;
    this.#visibleTiles.clear();
    this.#tileSizes.clear();
    this.#clearPacing();
    if (!input.keepPlan) this.#plan = null;

    const transport = this.#transport;
    this.#transport = null;
    if (transport) await transport.disconnect();

    if (input.tellServer && call) {
      try {
        if (kind === "room" && conversationId) await leaveVoiceRoom(conversationId);
        else await leaveCall(call.id);
      } catch {
        // The SFU's departure webhook heals a lost leave.
      }
    }

    if (!input.keepPlan) {
      this.#releaseLock?.();
      this.#releaseLock = null;
    }
    this.#set({ ...IDLE, error: input.error });
    if (!input.keepPlan) {
      this.#announce();
      if (transport) blip("leave");
    }
  }

  /**
   * Keeps asking the SFU the ended call's token names whether its room still
   * exists, on `followUpRoom`'s bounded schedule, and tells the server this
   * device left once the SFU says the room is gone.
   *
   * The leave is `leaveCall` by the call's id for both kinds, never
   * `leaveVoiceRoom`: this answer can arrive minutes later, and the room
   * leave acts on whichever call the channel has open by then, which may be
   * a new one this account has joined since. The call id is the one the
   * probed room belongs to (a room is named after its call), and a room the
   * SFU has forgotten is never recreated for that call, so nobody can be in
   * it for this leave to take out.
   */
  #followUpRoom(callId: string, unsettled: NonNullable<TransportEnd["unsettled"]>): void {
    this.#followUp?.run.cancel();
    const run = followUpRoom(unsettled.endpoint, unsettled.sfuStopping, {
      onGone: async () => {
        try {
          await leaveCall(callId);
        } catch {
          // Nothing left to heal it but the server's sweep.
        }
      },
    });
    const entry = { callId, run };
    this.#followUp = entry;
    void run.done.finally(() => {
      if (this.#followUp === entry) this.#followUp = null;
    });
  }

  #stopRingback(): void {
    this.#ringback?.stop();
    this.#ringback = null;
  }

  /** Stop the join under way, if any, at its next check. `tellServer` is the
   *  superseding teardown's: whether a participant row the join obtained
   *  after that teardown read the state should be left too. */
  #supersedeJoin(tellServer: boolean): void {
    const attempt = this.#attempt;
    this.#attempt = null;
    if (this.#micStarting === attempt) this.#micStarting = null;
    if (!attempt) return;
    attempt.live = false;
    attempt.leaveOnAbandon = tellServer;
  }

  #set(patch: Partial<VoiceState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }
}

/** The leave for a join abandoned right after the server admitted it: the
 *  call by its id, or the room by its channel, as `#teardown` would have. */
async function leaveAbandoned(plan: JoinPlan, callId: string): Promise<void> {
  try {
    if (plan.kind === "room") await leaveVoiceRoom(plan.conversation.id);
    else await leaveCall(callId);
  } catch {
    // The SFU's departure webhook cannot heal this one (nothing connected);
    // the server's sweep does.
  }
}

function micFailure(error: unknown): MicFailure {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "refused";
  if (name === "NotFoundError") return "missing";
  return "failed";
}

function micError(error: unknown): string {
  switch (micFailure(error)) {
    case "refused":
      return "Microphone access was refused. You can listen, but nobody can hear you.";
    case "missing":
      return "No microphone was found.";
    case "failed":
      return "The microphone could not be started.";
  }
}

/** transport-rules.ts already worded it; this only unwraps the Error. */
function publishError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function joinError(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "VOICE_UNAVAILABLE":
        return "Calls are not available on this server yet.";
      case "CALL_ENDED":
        return "That call has already ended.";
      case "RATE_LIMITED":
        return "Too many attempts. Try again in a minute.";
      default:
        return error.message;
    }
  }
  return "Could not reach the server.";
}

function connectError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Could not connect to the voice server (${message}).`;
}

export const voice = new VoiceSession();
