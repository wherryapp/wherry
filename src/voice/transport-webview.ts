// The webview media transport: livekit-client's Room, the microphone, the
// remote audio elements and the E2EE worker. The only file in the client
// that imports livekit-client's `Room` (docs/prompts/native-media-plan.md
// §4) -- everything that used to be spread through session.ts about the
// SDK now lives here, behind `VoiceTransport`, and session.ts holds only
// the decisions: when to join, which key, what to tell the server.
//
// Every platform uses this today. On desktop the native transport in the
// Tauri shell replaces it (stage 2 of the plan); the web, the PWA and
// both phones keep it.

import {
  ConnectionQuality,
  ConnectionState,
  BaseKeyProvider,
  DisconnectReason,
  EngineEvent,
  createKeyMaterialFromBuffer,
  isInsertableStreamSupported,
  isScriptTransformSupported,
  Room,
  RoomEvent,
  VideoPreset,
  Track,
  VideoPresets,
  VideoQuality,
  type LocalAudioTrack,
  type LocalVideoTrack,
  type Participant,
  type RemoteAudioTrack,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type RemoteVideoTrack,
  type TrackPublication,
  type VideoCodec,
  type VideoEncoding,
} from "livekit-client";
import { devRelayOnly } from "./relay";
import { parseRoute, type RouteRaw } from "./route";
import {
  keyIndexFor,
  KEYRING_SIZE,
  type EchoReport,
  type LocalMedia,
  type VideoQualityRequest,
  type VideoSource,
} from "./rules";
import {
  defaultInputId,
  publishErrorMessage,
  screenAudioCapture,
  screenAudioPublish,
  screenCeilingFor,
  screenEncodingFor,
  screenRungFor,
  transportEndFor,
  userIdFromMetadata,
  volumeKey,
  webviewVideoSubscription,
  type ScreenQuality,
  screenLive,
} from "./transport-rules";
import type {
  FrameTransformKind,
  PopOut,
  ScreenChoice,
  ScreenSource,
  TransportCapabilities,
  TransportConnectOptions,
  TransportEvents,
  TransportParticipant,
  TransportPeerStats,
  TransportStats,
  TransportVideoOptions,
  AudioKind,
  TransportVideoStats,
  VideoSurface,
  VoiceQuality,
  VoiceTransport,
} from "./transport";

/**
 * A shared key set by index. The SDK's own ExternalE2EEKeyProvider takes
 * no index (one passphrase for the room's life), which is one key short of
 * what an epoch turn needs; this subclass uses the same shared-key mode
 * and reaches the protected setter with the epoch's index. Ratcheting is
 * off -- MLS is the ratchet -- and failure tolerance is disabled so a frame
 * under a key this device does not (yet) hold is dropped rather than
 * triggering a blind ratchet attempt. The buffer goes through HKDF inside
 * the SDK (`createKeyMaterialFromBuffer`); the native transport must set
 * the same derivation explicitly, see the plan's §1.2.
 */
class CallKeyProvider extends BaseKeyProvider {
  constructor() {
    super({
      sharedKey: true,
      ratchetWindowSize: 0,
      failureTolerance: -1,
      keyringSize: KEYRING_SIZE,
    });
  }

  async setEpochKey(secret: Uint8Array, epoch: number): Promise<void> {
    // A copy, so the SDK owns a buffer that is exactly the key and nothing
    // else shares it.
    const material = new Uint8Array(secret);
    const key = await createKeyMaterialFromBuffer(material.buffer);
    this.onSetEncryptionKey(key, undefined, keyIndexFor(epoch));
  }
}

/**
 * The E2EE worker, one per call, terminated by disconnect.
 *
 * livekit-client never terminates it: the single `terminate()` in the
 * bundle belongs to a different manager, and the E2EE manager binds no
 * Disconnected handler -- so a room that ends leaves its worker running,
 * and whether an engine reclaims an unreferenced dedicated worker is not
 * something to rely on. Idle it costs no CPU, but a thread and its
 * context per call is exactly the kind of accumulation a phone in a long
 * session does not need. Owning the reference makes it one line to close.
 */
function makeWorker(): Worker {
  return new Worker(new URL("livekit-client/e2ee-worker", import.meta.url), {
    type: "module",
  });
}

function userIdOf(participant: Participant): string {
  return userIdFromMetadata(participant.metadata, participant.identity);
}

function sourceOf(source: VideoSource): Track.Source {
  return source === "camera" ? Track.Source.Camera : Track.Source.ScreenShare;
}

/**
 * The camera resolution asked for at publish. The SDK's presets are named
 * by height, so the ceiling picks the tallest one that fits rather than
 * inventing a constraint -- an exact `height` the camera cannot produce is
 * an OverconstrainedError, a preset is a request.
 */
function presetFor(ceiling: { maxHeight: number; maxFps: number }): VideoPreset {
  const ladder: VideoPreset[] = [
    VideoPresets.h180,
    VideoPresets.h360,
    VideoPresets.h540,
    VideoPresets.h720,
    VideoPresets.h1080,
  ];
  let chosen = ladder[0]!;
  for (const preset of ladder) {
    if (preset.height <= ceiling.maxHeight) chosen = preset;
  }
  return chosen;
}

/**
 * The simulcast ladder under a camera ceiling. Under 720 the SDK's own
 * default table would publish layers taller than the grant, so the two
 * low rungs are named explicitly; at 720 and above its defaults are
 * already right and are left alone (an empty array means "use them").
 */
function simulcastLayersFor(
  ceiling: { maxHeight: number; maxFps: number } | null,
): VideoPreset[] {
  if (!ceiling || ceiling.maxHeight > 720) return [];
  return [VideoPresets.h180, VideoPresets.h360].filter(
    (preset) => preset.height <= ceiling.maxHeight,
  );
}

/**
 * The capture preset for a screen ceiling: `screenRungFor`'s height (16:9,
 * as the SDK's own `ScreenSharePresets` are) and frame rate, with the one
 * bitrate table's answer (transport-rules.ts's `screenEncodingFor`). Built
 * rather than picked from `ScreenSharePresets`, which has no 1440p rung.
 * The preset's size and frame rate become `getDisplayMedia`'s constraints;
 * a smaller display is captured at its own size, never scaled up.
 */
function screenPresetFor(ceiling: { maxHeight: number; maxFps: number }): VideoPreset {
  const rung = screenRungFor(ceiling);
  const width = Math.round((rung.height * 16) / 9 / 2) * 2;
  const encoding = screenEncodingFor(ceiling);
  return new VideoPreset(width, rung.height, encoding.maxBitrate, rung.fps, "medium");
}

/**
 * A screen's encoding: the one table's bitrate at the ceiling's rung, with
 * the ceiling's frame rate on top. The frame rate is the cap that matters --
 * a still screen costs almost nothing at any rate and a video playing in a
 * shared window costs all of it, so the cap is what bounds the worst case
 * rather than what shapes the common one.
 */
function screenVideoEncodingFor(
  ceiling: { maxHeight: number; maxFps: number } | null,
): VideoEncoding | undefined {
  if (!ceiling) return undefined;
  // `medium` is what the SDK's own share presets carry and the table does not:
  // without it the sender is `low`, level with the camera, and on a tight
  // uplink the text being shared gets no preference over a face.
  return { ...screenEncodingFor(ceiling), priority: "medium" };
}

function qualityOf(quality: ConnectionQuality): VoiceQuality {
  switch (quality) {
    case ConnectionQuality.Excellent:
      return "excellent";
    case ConnectionQuality.Good:
      return "good";
    case ConnectionQuality.Poor:
      return "poor";
    case ConnectionQuality.Lost:
      return "lost";
    default:
      return "unknown";
  }
}

/**
 * Tells the SDK that nobody is watching a track no tile has taken.
 *
 * A subscribed track starts out *visible*, and `adaptiveStream` only thinks
 * again when an element is attached or detached. So with the call page closed
 * (or a preview that draws one source of three) a new camera or share streamed
 * at full size for the whole call with nothing showing it: `off` no longer
 * unsubscribes (transport-rules.ts's `webviewVideoSubscription`) and relies on
 * that second thought. Attaching and detaching an element nobody sees is what
 * prompts it; the first real tile to attach turns the picture back on.
 */
function pauseUnwatched(track: RemoteVideoTrack): void {
  if (track.attachedElements.length > 0) return;
  const element = document.createElement("video");
  track.attach(element);
  track.detach(element);
}

export class WebviewTransport implements VoiceTransport {
  #room: Room | null = null;
  #keys: CallKeyProvider | null = null;
  #worker: Worker | null = null;
  #audioHost: HTMLDivElement | null = null;
  #volumes = new Map<string, number>();
  #speakerDeviceId: string | null = null;
  #quality: VoiceQuality = "unknown";
  #events: TransportEvents = {};
  /** Whether this call asked the browser for echo cancellation. */
  #echoCancellation = true;
  /** The publish ceilings this call was connected with. */
  #video: TransportVideoOptions = { codec: "h264", camera: null, screen: null };
  /**
   * Every element a tile has handed over, keyed `identity/source`.
   *
   * Attaching is not a one-shot: a tile mounts as soon as it knows a
   * publication *exists*, and the track itself arrives one subscribe
   * later -- so an attach that only looked once would bind nothing and
   * the tile would sit black with no error anywhere. It is also what
   * makes a republish work: a camera turned off and on again, which is
   * exactly what the background pause does, is a NEW track, and the
   * element the tile handed over on mount is still the right element.
   */
  #elements = new Map<string, Set<HTMLVideoElement>>();
  /** The call's SFU URL and its latest token, handed to the session with an
   *  end nobody reported (`TransportEnd.unsettled`). */
  #endpoint: { url: string; token: string } | null = null;

  async connect(options: TransportConnectOptions, events: TransportEvents): Promise<void> {
    this.#events = events;
    this.#endpoint = { url: options.url, token: options.token };
    this.#speakerDeviceId = options.speakerDeviceId;
    this.#echoCancellation = options.processing.echoCancellation;
    // Built before the Room so disconnect can terminate exactly the one
    // this call used, even if constructing the Room throws.
    const keys = options.e2ee ? new CallKeyProvider() : null;
    const worker = keys ? makeWorker() : null;
    this.#video = options.video;
    const room = new Room({
      // Both true since video (they were false while calls were audio and
      // neither did anything): adaptiveStream is what makes a tile scrolled
      // out of view stop costing anybody bandwidth, and dynacast is what
      // turns "nobody asked for the top layer" into "the sender stops
      // encoding it" -- which is the whole enforcement of
      // topLayerCallSize, at no cost to the publisher.
      //
      // `pixelDensity: "screen"` because the page picks its layer in device
      // pixels (ui/voice/tile-size.ts) and the SDK's default counts CSS ones
      // up to a 2x display, then lowers our request to match: a 640x360 tile
      // on a Retina Mac asked for the top layer and was sent 360p.
      adaptiveStream: { pixelDensity: "screen" },
      dynacast: true,
      audioCaptureDefaults: {
        echoCancellation: options.processing.echoCancellation,
        noiseSuppression: options.processing.noiseSuppression,
        autoGainControl: options.processing.autoGainControl,
        ...(options.micDeviceId ? { deviceId: options.micDeviceId } : {}),
      },
      ...(options.speakerDeviceId ? { audioOutput: { deviceId: options.speakerDeviceId } } : {}),
      // dtx and red stay on at every tier -- silence suppression and the
      // redundant frame are about loss, not fidelity. Fixed for the life
      // of the publication: the SDK sets encodings at publish time.
      publishDefaults: {
        dtx: true,
        red: true,
        audioPreset: { maxBitrate: options.maxBitrate },
        // H.264, always, and never a backupCodec. The backup exists for a
        // VP9 or AV1 primary; H.264 has no shipped browser that cannot
        // decode it, and a backup is inert under encryption anyway (the
        // plan's §10.1). AV1 is not merely unsupported here, it is refused
        // -- see transport-rules.ts's videoCodecFor.
        videoCodec: options.video.codec satisfies "h264" as VideoCodec,
        simulcast: true,
        videoSimulcastLayers: simulcastLayersFor(options.video.camera),
        screenShareEncoding: screenVideoEncodingFor(options.video.screen),
      },
      ...(keys && worker ? { e2ee: { keyProvider: keys, worker } } : {}),
    });
    this.#room = room;
    this.#keys = keys;
    this.#worker = worker;
    this.#wire(room);
    try {
      if (keys && options.key) await keys.setEpochKey(options.key.secret, options.key.epoch);
      // `?devrelay=1` on a dev server only (relay.ts; turn-relay-plan.md
      // §5.1): relay-only ICE, so a relay row can be read where a direct
      // path works. The policy and nothing else -- never `iceServers`: the
      // SDK takes the SFU's TURN list from the join response only while the
      // caller passed none, so any list here would drop the one under test.
      await room.connect(
        options.url,
        options.token,
        devRelayOnly() ? { rtcConfig: { iceTransportPolicy: "relay" } } : undefined,
      );
      // The SFU refreshes the token every few minutes and the join token
      // expires after 15, so a room probe at the end of a longer call needs
      // the refreshed one. The Room re-emits nothing of it; its engine, which
      // `connect` created, does (a public field and an exported event).
      room.engine.on(EngineEvent.TokenRefreshed, (token: string) => {
        if (this.#endpoint) this.#endpoint = { ...this.#endpoint, token };
      });
      if (keys) await room.setE2EEEnabled(true);
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const room = this.#room;
    const worker = this.#worker;
    this.#room = null;
    this.#keys = null;
    this.#worker = null;
    this.#events = {};
    this.#endpoint = null;
    if (room) {
      try {
        await room.disconnect();
      } catch {
        // Already gone.
      }
    }
    // After the disconnect, never before: the teardown's own last frames
    // still go through the transform.
    worker?.terminate();
    this.#audioHost?.replaceChildren();
    this.#elements.clear();
  }

  async startMicrophone(muted: boolean): Promise<void> {
    const room = this.#room;
    if (!room) return;
    if (!muted) {
      await room.localParticipant.setMicrophoneEnabled(true);
      return;
    }
    // Muted from the first frame: the track is created (the permission
    // prompt, the device, the room's capture defaults), muted, and only then
    // published, so its AddTrackRequest says muted and no unmuted audio ever
    // leaves. The SDK's own `setMicrophoneEnabled(true)` publishes first and
    // mutes after. A later unmute finds this publication by its source and
    // unmutes it in place.
    const [track] = await room.localParticipant.createTracks({ audio: true });
    if (!track) return;
    try {
      await track.mute();
      if (this.#room !== room) throw new Error("the call ended while the microphone was starting");
      await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
    } catch (error) {
      track.stop();
      throw error;
    }
  }

  async setMicrophoneEnabled(on: boolean): Promise<void> {
    const room = this.#room;
    if (!room) return;
    await room.localParticipant.setMicrophoneEnabled(on);
  }

  async setInputDevice(deviceId: string | null): Promise<void> {
    const room = this.#room;
    if (!room) return;
    let id = deviceId;
    if (id === null) {
      // "Default" mid-call moves the live call, as a named device does. The
      // browser has no "the default" handle outside Chromium's `default`
      // entry, so the enumeration says which (transport-rules.ts).
      const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(
        (device) => device.kind === "audioinput",
      );
      id = defaultInputId({ inputs, firstIsDefault: true });
      if (id === null) return;
    }
    await room.switchActiveDevice("audioinput", id);
  }

  async setOutputDevice(deviceId: string | null): Promise<void> {
    // "Default" mid-call changes nothing here, as before the native engine
    // learned to follow the default (transport.ts).
    if (deviceId === null) return;
    this.#speakerDeviceId = deviceId;
    await this.#room?.switchActiveDevice("audiooutput", deviceId);
  }

  async setEpochKey(secret: Uint8Array, epoch: number): Promise<void> {
    const keys = this.#keys;
    if (!keys) throw new Error("frame encryption is off for this transport");
    await keys.setEpochKey(secret, epoch);
  }

  capabilities(): TransportCapabilities {
    return {
      camera:
        typeof navigator !== "undefined" &&
        typeof navigator.mediaDevices?.getUserMedia === "function",
      // Feature detection, never a platform name. The phone webviews lack
      // getDisplayMedia (docs/prompts/video-plan.md §8). The macOS shell's
      // WKWebView does not: it has the function (measured 2026-09-08), but
      // wry answers none of WebKit's display-capture requests, which WebKit
      // takes as a denial, so on this engine there the check answers true
      // for a button believed not to work. That is on
      // docs/regression/desktop.md's known-broken list and waits on
      // src-tauri/patches/wry-display-capture.md; the native engine, the
      // default on macOS, captures a screen through the shell instead.
      screen:
        typeof navigator !== "undefined" &&
        typeof navigator.mediaDevices?.getDisplayMedia === "function",
      renderVideo: true,
      // Chrome, Edge and desktop Safari; not Firefox, which has its own
      // toggle and no API, and not (believed) Android's WebView.
      pictureInPicture:
        typeof document !== "undefined" && document.pictureInPictureEnabled === true,
      // The browser's own window is this engine's picture-in-picture
      // (ui/voice/pip.ts); nothing here makes windows.
      popOut: false,
    };
  }

  async setCameraEnabled(on: boolean, deviceId: string | null): Promise<void> {
    const room = this.#room;
    if (!room) return;
    const ceiling = this.#video.camera;
    try {
      // A camera already published keeps its device through the SDK's
      // `setCameraEnabled`, which then only unmutes and ignores `deviceId`.
      // A different camera asked for mid-call -- the flip, which is how a
      // phone reaches its back camera -- is a device switch first.
      const published = room.localParticipant.getTrackPublication(Track.Source.Camera);
      if (on && deviceId && published?.track && room.getActiveDevice("videoinput") !== deviceId) {
        await room.switchActiveDevice("videoinput", deviceId);
      }
      await room.localParticipant.setCameraEnabled(on, {
        ...(deviceId ? { deviceId } : {}),
        ...(ceiling ? { resolution: presetFor(ceiling) } : {}),
      });
    } catch (error) {
      throw new Error(publishErrorMessage(error, "camera"));
    }
    this.#reattach("self", "camera");
  }

  /**
   * Always empty, on every platform this transport runs on: the picker is
   * inside `getDisplayMedia` and there is nothing for a list to add. That
   * includes the Windows 11 shell, where WebView2 opens its own chooser and
   * the call settles on Share and on Cancel (row S-00, re-checked
   * 2026-09-26). The one negative is a bare wry window on Windows 10
   * (2026-09-09, still unexplained); the native engine's own capture is the
   * path there.
   */
  async screenSources(): Promise<ScreenSource[]> {
    return [];
  }

  async setScreenShareEnabled(
    on: boolean,
    audience = 1,
    _choice?: ScreenChoice | null,
    quality: ScreenQuality | null = null,
  ): Promise<void> {
    const room = this.#room;
    if (!room) return;
    // The person's choice under the grant and the audience step, read now
    // and never re-applied: see transport-rules.ts's screenOptionsFor for
    // why a republish mid-share would be worse than the bandwidth it saved.
    const ceiling = screenCeilingFor(this.#video.screen, audience, quality);
    const audioPublish = screenAudioPublish();
    try {
      await room.localParticipant.setScreenShareEnabled(
        on,
        {
        // Audio is **always requested**, so the option to share it is
        // always in front of the person sharing (the maintainer,
        // 2026-09-09). Asking is not taking: on Chromium the request is
        // what puts the "also share audio" checkbox in the system picker,
        // and the person ticks it or does not. Asking for nothing is what
        // would remove the choice.
        //
        // The three processing switches are off by requirement, not
        // preference -- see transport-rules.ts's screenAudioCapture.
        //
        // REQUIREMENT 3 IS MET HERE ONLY IN CHROMIUM ON WINDOWS 11. Since
        // 2026-09-09 it is measured that Chromium's plain loopback capture
        // takes the render endpoint's whole mix, our own playback with it,
        // so a share on this transport returns the far end their own voice
        // (regression rows S-01 and S-11, the second of which watched both
        // engines do opposite things in one sitting). `restrictOwnAudio`,
        // which screenAudioCapture now asks for, fixes that on Windows 11
        // (row S-01b, 2026-09-15) and is dropped by Chromium before it.
        //
        // Everywhere else it ships anyway, by the maintainer's decision of 2026-09-09: the
        // people on the system are testing rather than relying on it. An
        // earlier version of this comment said the dark `video` flag was
        // what made that harmless -- the flag has been ON globally in
        // production since some unrecorded date, so it was never the
        // reason. What actually closes this is capturing in the shell,
        // which Windows has (voice/screen_audio.rs) and macOS 14+ has since
        // stage M (voice/screen_sck.rs, 2026-12-19; row S-17 unmeasured).
        audio: screenAudioCapture(),
        // "detail" is what tells the encoder this is text and not motion;
        // it is the difference between a readable shared window and a
        // smear.
          contentHint: "detail",
          ...(ceiling ? { resolution: screenPresetFor(ceiling) } : {}),
        },
        // Publish options for the *audio* track that share carries. The
        // room's defaults are speech settings and wrong for a soundtrack;
        // transport-rules.ts's screenAudioPublish says why each one moves.
        // livekit-client hands these one set of options to both tracks it
        // publishes, so the picture's encoding rides here too: the room's
        // `screenShareEncoding` was chosen at connect from the grant alone,
        // and this share's choice may be lower.
        //
        // The encoding also sets where the share's bandwidth estimate
        // starts: the SDK seeds 90% of its layers' total through
        // `x-google-start-bitrate`. Unpatched that seed did nothing (it was
        // written into the offer, and libwebrtc reads it from the answer)
        // and a camera spent the connection's only one, so the 1440p layer
        // was not encoded until the estimate had climbed for 3 to 5 s and
        // a browser viewer sat on the 720p layer meanwhile.
        // client/patches/livekit-client@2.25.0.patch carries it into the
        // answer and lets a share re-seed upward; the reading is
        // docs/voice-efficiency.md's "A share that starts sharp", the
        // harness scripts/regress/share-start.mjs.
        {
          dtx: audioPublish.dtx,
          red: audioPublish.red,
          forceStereo: audioPublish.forceStereo,
          audioPreset: { maxBitrate: audioPublish.maxBitrate },
          ...(ceiling ? { screenShareEncoding: screenVideoEncodingFor(ceiling) } : {}),
        },
      );
    } catch (error) {
      throw new Error(publishErrorMessage(error, "screen"));
    }
    this.#reattach("self", "screen");
  }

  attachVideo(
    identity: string,
    source: VideoSource,
    element: HTMLVideoElement,
    _surface: VideoSurface,
  ): () => void {
    const key = `${identity}/${source}`;
    const set = this.#elements.get(key) ?? new Set();
    set.add(element);
    this.#elements.set(key, set);
    // Now if there is a track, and again from #reattach whenever one
    // appears -- see the field's comment for why once is not enough.
    this.#videoTrack(identity, source)?.attach(element);
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.#elements.get(key)?.delete(element);
      // Read the track again rather than closing over the one attached: a
      // republish between mount and unmount would otherwise leave the new
      // track attached to an element that is going away.
      this.#videoTrack(identity, source)?.detach(element);
    };
  }

  async popOut(): Promise<PopOut> {
    // `capabilities().popOut` is false: the page uses the browser's
    // picture-in-picture on this engine (ui/voice/pip.ts).
    throw new Error("this engine has no pop-out window");
  }

  setSurfaceCovered(): void {
    // The `<video>` is in the document, under whatever the document draws
    // over it; nothing to hide.
  }

  setVideoSubscription(
    identity: string,
    source: VideoSource,
    quality: VideoQualityRequest,
  ): void {
    const room = this.#room;
    if (!room) return;
    const participant = room.remoteParticipants.get(identity);
    const publication = participant?.getTrackPublication(sourceOf(source)) as
      | RemoteTrackPublication
      | undefined;
    if (!publication) return;
    // `off` leaves the track subscribed for adaptiveStream to pause: an
    // unsubscribe costs a WebKit client a media section for good
    // (transport-rules.ts's webviewVideoSubscription says why).
    const step = webviewVideoSubscription(quality, publication.isDesired);
    if (step.subscribe) publication.setSubscribed(true);
    if (step.layer === null) return;
    // MEDIUM is deliberately never asked for: two tiers keep the sender's
    // three encodings meaningful (a request for a layer nobody publishes
    // is silently rounded), and "the pinned one and everything else" is
    // the only distinction the stage actually draws.
    publication.setVideoQuality(step.layer === "high" ? VideoQuality.HIGH : VideoQuality.LOW);
  }

  setParticipantVolume(userId: string, volume: number, kind: AudioKind): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.#volumes.set(volumeKey(userId, kind), clamped);
    const room = this.#room;
    if (!room) return;
    const source =
      kind === "screen" ? Track.Source.ScreenShareAudio : Track.Source.Microphone;
    for (const participant of room.remoteParticipants.values()) {
      if (userIdOf(participant) !== userId) continue;
      // That source only: their voice and the sound of what they are
      // sharing are two controls (transport.ts's `AudioKind`).
      const publication = participant.getTrackPublication(source);
      (publication?.track as RemoteAudioTrack | undefined)?.setVolume(clamped);
    }
  }

  async startPlayback(): Promise<void> {
    await this.#room?.startAudio();
  }

  playbackBlocked(): boolean {
    const room = this.#room;
    return room ? !room.canPlaybackAudio : false;
  }

  participants(): TransportParticipant[] {
    const room = this.#room;
    if (!room) return [];
    const speaking = new Set(room.activeSpeakers.map((p) => p.identity));
    const list: TransportParticipant[] = [];
    for (const participant of room.remoteParticipants.values()) {
      // The *microphone*, not "any audio": a screen share's soundtrack is
      // an audio publication too, and counting it here would report
      // somebody as unmuted because a video they are sharing has sound.
      const mic = participant.getTrackPublication(Track.Source.Microphone);
      // Published *and* unmuted: the native engine keeps a share's sound
      // published but muted once the share stops (video.rs, row S-18), and a
      // muted one is nothing to offer a slider for.
      const shareSound = participant.getTrackPublication(Track.Source.ScreenShareAudio);
      list.push({
        identity: participant.identity,
        userId: userIdOf(participant),
        name: participant.name || userIdOf(participant),
        speaking: speaking.has(participant.identity),
        micMuted: mic === undefined || mic.isMuted,
        encrypted: participant.isEncrypted,
        screenAudio: shareSound !== undefined && !shareSound.isMuted,
        audioLevel: participant.audioLevel,
        camera: participant.getTrackPublication(Track.Source.Camera) !== undefined,
        screen: screenLive(participant.getTrackPublication(Track.Source.ScreenShare)),
        cameraMuted: participant.getTrackPublication(Track.Source.Camera)?.isMuted ?? false,
      });
    }
    return list;
  }

  localMedia(): LocalMedia {
    const local = this.#room?.localParticipant;
    if (!local) return { micOpen: false, camera: false, screen: false };
    const mic = local.getTrackPublication(Track.Source.Microphone);
    const camera = local.getTrackPublication(Track.Source.Camera);
    const screen = local.getTrackPublication(Track.Source.ScreenShare);
    return {
      micOpen: mic !== undefined && !mic.isMuted,
      // A camera turned off is a muted publication (see TransportParticipant).
      camera: camera !== undefined && !camera.isMuted,
      screen: screenLive(screen),
      screenStopped: screen !== undefined && !screenLive(screen),
    };
  }

  localAudioLevel(): number {
    return this.#room?.localParticipant.audioLevel ?? 0;
  }

  quality(): VoiceQuality {
    return this.#quality;
  }

  frameTransform(): FrameTransformKind {
    return isInsertableStreamSupported()
      ? "encoded-streams"
      : isScriptTransformSupported()
        ? "script-transform"
        : "none";
  }

  /**
   * Stats come from the SDK's per-track getStats wrappers where they
   * exist; the echo canceller's numbers live on the media-source entry of
   * the sender's own report, which the wrapper skips, so that is read
   * straight off the sender. That report also carries the transport and
   * candidate entries (the spec's stats selection follows the RTP stream to
   * its transport and on to the selected pair), which is where the route
   * comes from. Never throws: a stats call that fails leaves its numbers
   * null.
   */
  async sampleStats(): Promise<TransportStats | null> {
    const room = this.#room;
    if (!room) return null;
    const publication = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const local = publication?.track as LocalAudioTrack | undefined;
    const mediaTrack = local?.mediaStreamTrack;
    const mic = {
      published: local !== undefined,
      muted: publication?.isMuted ?? true,
      systemMuted: mediaTrack?.muted ?? false,
      ended: mediaTrack?.readyState === "ended",
    };
    let packetsSent: number | null = null;
    let roundTripMs: number | null = null;
    const echo: EchoReport = {
      echoReturnLoss: null,
      echoReturnLossEnhancement: null,
      ...(this.#echoCancellation ? {} : { disabled: true }),
    };
    let route: RouteRaw | null = null;
    if (local) {
      try {
        const stats = await local.getSenderStats();
        packetsSent = stats?.packetsSent ?? null;
        roundTripMs =
          stats?.roundTripTime !== undefined ? Math.round(stats.roundTripTime * 1000) : null;
      } catch {
        // Stats are a reading, never a requirement.
      }
      try {
        const report = await local.sender?.getStats();
        if (report) route = parseRoute(report.values());
        report?.forEach(
          (entry: RTCStats & { kind?: string; echoReturnLoss?: number; echoReturnLossEnhancement?: number }) => {
            if (entry.type !== "media-source" || entry.kind !== "audio") return;
            echo.echoReturnLoss = typeof entry.echoReturnLoss === "number" ? entry.echoReturnLoss : null;
            echo.echoReturnLossEnhancement =
              typeof entry.echoReturnLossEnhancement === "number" ? entry.echoReturnLossEnhancement : null;
          },
        );
      } catch {
        // As above.
      }
    }

    const peers: TransportPeerStats[] = [];
    for (const participant of room.remoteParticipants.values()) {
      // No fallback to "whatever audio track is first": with a screen
      // share carrying sound that is a coin flip, and this readout exists
      // to answer "is their *voice* reaching me".
      const audio = participant.getTrackPublication(Track.Source.Microphone);
      const track = audio?.track as RemoteAudioTrack | undefined;
      let bytesReceived: number | null = null;
      let audioEnergy: number | null = null;
      let concealedSamples: number | null = null;
      if (track) {
        try {
          const stats = await track.getReceiverStats();
          bytesReceived = stats?.bytesReceived ?? null;
          audioEnergy = stats?.totalAudioEnergy ?? null;
          // Less the silent ones: a muted track's silence counts as
          // concealed too, and would read as a broken call.
          concealedSamples =
            stats?.concealedSamples === undefined
              ? null
              : Math.max(0, stats.concealedSamples - (stats.silentConcealedSamples ?? 0));
        } catch {
          // As above.
        }
      }
      // Nothing published, or no selected pair on the sending side yet: the
      // first voice arriving has a transport too, and its report says how
      // this device is reached. The same PeerConnection when the SDK runs a
      // single one; the subscriber's when it runs two.
      if (route === null && track?.receiver) {
        try {
          route = parseRoute((await track.receiver.getStats()).values());
        } catch {
          // As above.
        }
      }
      const element = track?.attachedElements[0];
      peers.push({
        identity: participant.identity,
        bytesReceived,
        audioEnergy,
        concealedSamples,
        playing: element ? !element.paused : null,
      });
    }
    // The SDK's playback context is not in its typings (Room keeps it
    // private); read defensively, it is a readout and nothing depends on it.
    const playbackContext = (room as unknown as { audioContext?: { sampleRate?: unknown } }).audioContext;
    const micRate = mediaTrack?.getSettings?.().sampleRate;
    const rates = {
      mic: typeof micRate === "number" ? micRate : null,
      playback: typeof playbackContext?.sampleRate === "number" ? playbackContext.sampleRate : null,
    };
    return { mic, packetsSent, roundTripMs, echo, peers, video: await this.#videoStats(room), route, rates };
  }

  /**
   * Per video track: what the encoder or decoder is doing with it. Read
   * straight off the RTCPeerConnection reports rather than the SDK's
   * per-track wrappers, which carry the audio fields only.
   *
   * Every number here is a courtesy and several came back null from the
   * Chromium the stage-0 spike ran in -- both implementation strings, in
   * particular -- so nothing may be required for the row to say something
   * useful (rules.ts's `videoLine` degrades to what it has).
   */
  async #videoStats(room: Room): Promise<TransportVideoStats[]> {
    const out: TransportVideoStats[] = [];
    const read = async (
      identity: string,
      source: VideoSource,
      direction: "sent" | "received",
      report: RTCStatsReport | undefined,
    ): Promise<void> => {
      if (!report) return;
      const codecs = new Map<string, string>();
      report.forEach((entry: RTCStats & { mimeType?: string }) => {
        if (entry.type === "codec" && typeof entry.mimeType === "string") {
          codecs.set(entry.id, entry.mimeType.replace(/^video\//i, ""));
        }
      });
      const wanted = direction === "sent" ? "outbound-rtp" : "inbound-rtp";
      report.forEach(
        (
          entry: RTCStats & {
            kind?: string;
            frameWidth?: number;
            frameHeight?: number;
            framesPerSecond?: number;
            codecId?: string;
            rid?: string;
            encoderImplementation?: string;
            decoderImplementation?: string;
            qualityLimitationReason?: string;
          },
        ) => {
          if (entry.type !== wanted || entry.kind !== "video") return;
          out.push({
            identity,
            source,
            direction,
            width: entry.frameWidth ?? null,
            height: entry.frameHeight ?? null,
            fps: entry.framesPerSecond ?? null,
            codec: (entry.codecId ? codecs.get(entry.codecId) : undefined) ?? null,
            layer: entry.rid ?? null,
            implementation:
              (direction === "sent" ? entry.encoderImplementation : entry.decoderImplementation) ??
              null,
            limitedBy: direction === "sent" ? (entry.qualityLimitationReason ?? null) : null,
          });
        },
      );
    };

    for (const source of ["camera", "screen"] as const) {
      const local = room.localParticipant.getTrackPublication(sourceOf(source))?.track as
        | LocalVideoTrack
        | undefined;
      if (local?.sender) {
        try {
          await read("self", source, "sent", await local.sender.getStats());
        } catch {
          // A reading, never a requirement.
        }
      }
    }
    for (const participant of room.remoteParticipants.values()) {
      for (const source of ["camera", "screen"] as const) {
        const track = participant.getTrackPublication(sourceOf(source))?.track as
          | RemoteVideoTrack
          | undefined;
        if (!track?.receiver) continue;
        try {
          await read(participant.identity, source, "received", await track.receiver.getStats());
        } catch {
          // As above.
        }
      }
    }
    return out;
  }

  // -- the room's events -----------------------------------------------------

  #wire(room: Room): void {
    const ev = (): TransportEvents => this.#events;
    room
      .on(RoomEvent.ParticipantConnected, () => ev().participantJoined?.())
      .on(RoomEvent.ParticipantDisconnected, () => ev().participantLeft?.())
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, participant) => {
        // Video is deliberately NOT attached here: the tile owns its own
        // element, and adaptiveStream measures the element that is
        // attached -- an element this transport created and never showed
        // would read as 0x0 and ask for the lowest layer forever.
        if (track.kind !== Track.Kind.Audio) {
          // The track a tile has been waiting for since it mounted.
          this.#reattachAll();
          pauseUnwatched(track as RemoteVideoTrack);
          ev().videoChanged?.();
          return;
        }
        this.#attach(track as RemoteAudioTrack, participant);
        ev().rosterChanged?.();
      })
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        if (track.kind !== Track.Kind.Audio) {
          ev().videoChanged?.();
          return;
        }
        for (const element of track.detach()) element.remove();
        ev().rosterChanged?.();
      })
      .on(RoomEvent.TrackPublished, (publication: TrackPublication) => {
        if (publication.kind !== Track.Kind.Audio) {
          this.#reattachAll();
          ev().videoChanged?.();
        }
        ev().rosterChanged?.();
      })
      .on(RoomEvent.TrackUnpublished, (publication: TrackPublication) => {
        if (publication.kind !== Track.Kind.Audio) ev().videoChanged?.();
        ev().rosterChanged?.();
      })
      // A local mute is this device's own -- or a moderator's, which the SDK
      // applies to the local publication (`EngineEvent.RemoteMute`) and
      // which nothing else reports.
      .on(RoomEvent.TrackMuted, (_publication: TrackPublication, participant: Participant) => {
        if (participant.isLocal) ev().localChanged?.();
        ev().rosterChanged?.();
      })
      .on(RoomEvent.TrackUnmuted, (_publication: TrackPublication, participant: Participant) => {
        if (participant.isLocal) ev().localChanged?.();
        ev().rosterChanged?.();
      })
      // The browser's own "Stop sharing" ends the screen track, and the SDK
      // unpublishes it (`handleTrackEnded`) without the page asking.
      .on(RoomEvent.LocalTrackUnpublished, () => ev().localChanged?.())
      .on(RoomEvent.LocalTrackPublished, () => ev().localChanged?.())
      .on(RoomEvent.ActiveSpeakersChanged, () => ev().speakersChanged?.())
      .on(RoomEvent.ParticipantEncryptionStatusChanged, () => ev().rosterChanged?.())
      .on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (!participant.isLocal) return;
        this.#quality = qualityOf(quality);
        ev().connection?.("connected", this.#quality);
      })
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        ev().playbackChanged?.(!room.canPlaybackAudio);
      })
      .on(RoomEvent.ConnectionStateChanged, (state) => {
        if (state === ConnectionState.Reconnecting) ev().connection?.("reconnecting", this.#quality);
        else if (state === ConnectionState.Connected) ev().connection?.("connected", this.#quality);
      })
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => this.#ended(reason))
      .on(RoomEvent.EncryptionError, (error) => {
        ev().encryptionError?.(error instanceof Error ? error.message : String(error));
      });
  }

  /**
   * The room ended without this device asking (our own leave clears the
   * handlers before it disconnects, so it never lands here). livekit-client
   * already stops reconnecting at "requested room does not exist", but it
   * reports that end with no reason, the same as a network it gave up on.
   * So unless the reason says the server already knows, the end goes out at
   * once as unsettled (`transportEndFor`), and the session keeps asking the
   * SFU whether the room still exists: a room that is gone will never produce
   * this device's `participant_left`, and the session has to tell the server.
   */
  #ended(reason: DisconnectReason | undefined): void {
    const name = reason === undefined ? null : (DisconnectReason[reason] ?? null);
    this.#events.connection?.("disconnected", this.#quality, transportEndFor(name, this.#endpoint));
  }

  /** The live track for one tile, local or remote; null when not (yet)
   *  published or not subscribed. */
  #videoTrack(identity: string, source: VideoSource): RemoteVideoTrack | LocalVideoTrack | null {
    const room = this.#room;
    if (!room) return null;
    if (identity === "self") {
      const publication = room.localParticipant.getTrackPublication(sourceOf(source));
      return (publication?.track as LocalVideoTrack | undefined) ?? null;
    }
    const participant = room.remoteParticipants.get(identity);
    const publication = participant?.getTrackPublication(sourceOf(source));
    return (publication?.track as RemoteVideoTrack | undefined) ?? null;
  }

  /** Bind every element waiting on one track, if that track now exists. */
  #reattach(identity: string, source: VideoSource): void {
    const elements = this.#elements.get(`${identity}/${source}`);
    if (!elements || elements.size === 0) return;
    const track = this.#videoTrack(identity, source);
    if (!track) return;
    for (const element of elements) track.attach(element);
  }

  /** Every waiting element, after a subscribe or a publish. */
  #reattachAll(): void {
    for (const key of this.#elements.keys()) {
      const slash = key.lastIndexOf("/");
      const identity = key.slice(0, slash);
      const source = key.slice(slash + 1) as VideoSource;
      this.#reattach(identity, source);
    }
  }

  #attach(track: RemoteAudioTrack, participant: RemoteParticipant): void {
    const host = this.#host();
    const element = track.attach();
    element.setAttribute("data-voice-participant", participant.identity);
    host.appendChild(element);
    const kind: AudioKind =
      track.source === Track.Source.ScreenShareAudio ? "screen" : "microphone";
    const volume = this.#volumes.get(volumeKey(userIdOf(participant), kind));
    if (volume !== undefined) track.setVolume(volume);
    const speaker = this.#speakerDeviceId;
    if (speaker && "setSinkId" in element) {
      void (element as HTMLMediaElement & { setSinkId(id: string): Promise<void> })
        .setSinkId(speaker)
        .catch(() => {});
    }
  }

  #host(): HTMLDivElement {
    if (!this.#audioHost) {
      const host = document.createElement("div");
      host.setAttribute("data-voice-audio", "");
      host.hidden = true;
      // hidden would pause nothing -- audio elements play regardless of
      // display -- but keep the host out of layout and out of a11y.
      host.style.display = "none";
      document.body.appendChild(host);
      this.#audioHost = host;
    }
    return this.#audioHost;
  }
}
