// Device-local voice preferences: which microphone and speaker, whether
// to join rooms muted, whether rings make a sound. localStorage rather
// than the store's meta table because these are per-device hardware
// choices read synchronously at join time, never synced anywhere.

import { SHELL } from "../api/shell";
import { nativeMediaDefault, readNativeMediaPref } from "./native-media-rules";
import {
  DEFAULT_AUDIO_QUALITY,
  readAudioQualityPref,
  type AudioQuality,
  type JoinMutePreference,
} from "./rules";
import { DEFAULT_SCREEN_QUALITY, readScreenQuality, type ScreenQuality } from "./transport-rules";
import { DEFAULT_CALL_LAYOUT, readCallLayout, type CallLayoutPrefs } from "../ui/voice/layout";

const KEY = "messenger.voice.prefs.v1";

export type VoicePrefs = {
  joinMute: JoinMutePreference;
  ringtone: boolean;
  /** `deviceId`s from enumerateDevices; null = the browser's default. */
  micDeviceId: string | null;
  speakerDeviceId: string | null;
  /**
   * The uplink bitrate tier (rules.ts). Read once at join, so a change
   * applies to the next call. Device-local like the rest, and the control
   * that writes it is flag-gated (Settings → Voice) -- but the value is
   * honoured regardless of the flag, because the flag is advisory the way
   * every other feature flag here is; see the 0021 migration's note.
   */
  audioQuality: AudioQuality;
  /** True once the picker has written `audioQuality` (rules.ts's `readAudioQualityPref`). */
  audioQualityChosen: boolean;
  /**
   * The microphone's three processing switches (docs/prompts/native-media-
   * plan.md §6). One setting, two implementations behind the transport seam:
   * the webview hands them to the browser as getUserMedia constraints, the
   * desktop engine to WebRTC's software audio processing module. Read at
   * join, so a change applies to the next call. All on by default -- what
   * both paths always did; the switches exist for the two honest reasons to
   * turn one off (headphones leave the echo canceller nothing to remove and
   * it can only degrade the signal; noise suppression eats music).
   */
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  /**
   * Run calls through the shell's own media engine rather than the
   * webview (docs/prompts/native-media-plan.md §5). **On by default since
   * 2026-09-07 (evening)**, the maintainer's decision once both of the
   * plan's §5.1 gates were answered; it shipped dark on 2026-09-07 morning
   * and was turned on per device until then. Honoured only where the engine
   * exists (native-media.ts's probe -- the desktop shell), so on the web
   * and the phones the value is stored and ignored and this default changes
   * nothing there. A device that unticks the box keeps its choice. Read at
   * join, so it applies to the next call.
   *
   * **The phones are the other way round** (phone-calls-plan.md §8.2,
   * decision M-4, 2026-09-29): a phone build that carries the engine ships it
   * dark, so the default there is false and a stored true counts only beside
   * `nativeMediaChosen` (native-media-rules.ts says why).
   */
  nativeMedia: boolean;
  /** `nativeMedia` was set by a person or a dev switch, not defaulted.
   *  Written by `saveVoicePrefs` whenever it is handed a `nativeMedia`; it
   *  decides only on the phones, where a stored true proves nothing without
   *  it. */
  nativeMediaChosen: boolean;
  /** A camera id; null = the platform default. In whichever engine's id
   *  space Settings listed it -- the shell's (`voice_video_devices`) where
   *  the native engine opens the camera, the browser's elsewhere -- and,
   *  unlike the microphone's, passed through unchecked: each engine falls
   *  back to its default camera on an id it does not know. */
  cameraDeviceId: string | null;
  /**
   * How much camera this device would like to send, capped by the grant at
   * publish time -- so a person on a fast machine can ask for HD and a
   * person on a laptop battery can ask for less, and neither can exceed
   * what the server allowed. `auto` is the grant's own ceiling.
   */
  videoQuality: VideoQualityTier;
  /**
   * What the call bar shows while somebody's video is live and the call
   * page is closed: a moving thumbnail, or a badge that costs nothing.
   *
   * `thumbnail` is the default because it answers a question a badge
   * cannot -- whether their camera is actually working -- and because it
   * is the affordance that gets people to the call page at all. It holds
   * one low-layer subscription (a couple of hundred kbit/s) for as long as
   * it is on screen; `badge` is for a metered connection, and is the
   * switch to reach for when that matters more than the glance.
   */
  videoPreview: VideoPreviewMode;
  /**
   * The screen-share size and frame rate last chosen, in the share picker or
   * the share button's menu (docs/prompts/av-quality-plan.md, D4). Read at
   * each share's start and lowered to the grant there, so it can name more
   * than a given call allows. A stored value counts only beside
   * `screenQualityChosen`, as with `audioQuality`: a whole-object save of
   * another setting writes the default of the day, and that must not pin
   * it when the default moves.
   */
  screenQuality: ScreenQuality;
  screenQualityChosen: boolean;
  /**
   * How the call page lays out video on this device: Focus or Grid, which
   * side the strip goes, its size, and whether your own tiles are drawn or
   * collapsed to a chip (docs/prompts/call-layout-plan.md, decision L4).
   * Read field by field (`readCallLayout`), so a newer client's value never
   * breaks an older one's page.
   */
  callLayout: CallLayoutPrefs;
  /**
   * The desktop pop-out window (call-layout-plan.md stage 5) stays above
   * other applications' windows. On by default, as the browser's own
   * picture-in-picture window is.
   */
  popOutOnTop: boolean;
};

/** The call bar's two answers to "somebody is live". */
export type VideoPreviewMode = "thumbnail" | "badge";

/** Settings' three words for the camera tier; the numbers are in rules.ts. */
export type VideoQualityTier = "auto" | "standard" | "hd";

function isVideoQualityTier(value: unknown): value is VideoQualityTier {
  return value === "auto" || value === "standard" || value === "hd";
}

const DEFAULTS: VoicePrefs = {
  joinMute: "auto",
  ringtone: true,
  micDeviceId: null,
  speakerDeviceId: null,
  audioQuality: DEFAULT_AUDIO_QUALITY,
  audioQualityChosen: false,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  nativeMedia: nativeMediaDefault(SHELL),
  nativeMediaChosen: false,
  cameraDeviceId: null,
  videoQuality: "auto",
  videoPreview: "thumbnail",
  screenQuality: DEFAULT_SCREEN_QUALITY,
  screenQualityChosen: false,
  callLayout: DEFAULT_CALL_LAYOUT,
  popOutOnTop: true,
};

export function loadVoicePrefs(): VoicePrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<VoicePrefs>;
    return {
      joinMute:
        parsed.joinMute === "unmuted" || parsed.joinMute === "muted"
          ? parsed.joinMute
          : "auto",
      ringtone: parsed.ringtone !== false,
      micDeviceId: typeof parsed.micDeviceId === "string" ? parsed.micDeviceId : null,
      speakerDeviceId:
        typeof parsed.speakerDeviceId === "string" ? parsed.speakerDeviceId : null,
      audioQuality: readAudioQualityPref(parsed),
      audioQualityChosen: parsed.audioQualityChosen === true,
      echoCancellation: parsed.echoCancellation !== false,
      noiseSuppression: parsed.noiseSuppression !== false,
      autoGainControl: parsed.autoGainControl !== false,
      nativeMedia: readNativeMediaPref(SHELL, parsed),
      nativeMediaChosen: parsed.nativeMediaChosen === true,
      cameraDeviceId: typeof parsed.cameraDeviceId === "string" ? parsed.cameraDeviceId : null,
      videoQuality: isVideoQualityTier(parsed.videoQuality) ? parsed.videoQuality : "auto",
      videoPreview: parsed.videoPreview === "badge" ? "badge" : "thumbnail",
      screenQuality:
        (parsed.screenQualityChosen === true ? readScreenQuality(parsed.screenQuality) : null) ??
        DEFAULT_SCREEN_QUALITY,
      screenQualityChosen: parsed.screenQualityChosen === true,
      callLayout: readCallLayout(parsed.callLayout),
      popOutOnTop: parsed.popOutOnTop !== false,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

const listeners = new Set<() => void>();

export function saveVoicePrefs(patch: Partial<VoicePrefs>): VoicePrefs {
  const next = { ...loadVoicePrefs(), ...patch };
  // Handing over a `nativeMedia` is choosing it, whatever the value.
  if ("nativeMedia" in patch) next.nativeMediaChosen = true;
  // Likewise the audio tier: only the picker hands one over.
  if ("audioQuality" in patch) next.audioQualityChosen = true;
  if ("screenQuality" in patch) next.screenQualityChosen = true;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the in-memory value still applies this session.
  }
  for (const listener of listeners) listener();
  return next;
}

/** For useSyncExternalStore in the Settings section. */
export function subscribeVoicePrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
