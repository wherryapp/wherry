// Settings → Voice: the join-mute preference, the ringtone switch (and, on
// an Android phone without the full-screen grant, what that does to a ring),
// the microphone's processing switches, default devices, and a microphone meter
// that proves the device works before a call depends on it. All device-local
// (voice/prefs.ts).

import { useEffect, useRef, useState } from "react";
import { Button, Select } from "../kit";
import {
  listAudioDevices,
  listVideoDevices,
  mediaSupported,
  onDeviceChange,
  supportsSpeakerSelection,
  type AudioDevices,
  type VideoDevice,
} from "../../voice/devices";
import { useNativeMediaAvailable, useVoicePrefs } from "../../voice/hooks";
import { nativeMediaProbe, nativeMediaSelected, nativeVideoAvailable } from "../../voice/native-media";
import { usePhoneCapabilities } from "../../voice/phone-bridge";
import { ringIsHeadsUpOnly } from "../../voice/phone-rules";
import {
  saveVoicePrefs,
  type VideoPreviewMode,
  type VideoQualityTier,
  type VoicePrefs,
} from "../../voice/prefs";
import {
  AUDIO_QUALITY_KBPS,
  isAudioQuality,
  type AudioQuality,
  type JoinMutePreference,
} from "../../voice/rules";

/**
 * The three processing switches (docs/prompts/native-media-plan.md §6),
 * with the words the checkboxes show. One setting each; which engine
 * applies it is the transport's business and is named beneath them.
 */
const PROCESSING: readonly {
  key: keyof Pick<VoicePrefs, "echoCancellation" | "noiseSuppression" | "autoGainControl">;
  label: string;
}[] = [
  { key: "echoCancellation", label: "Echo cancellation" },
  { key: "noiseSuppression", label: "Noise suppression" },
  { key: "autoGainControl", label: "Automatic gain control" },
];

/**
 * Who applies the switches -- the honest half of "one echo canceller on
 * every desktop". The shell's probe names its implementation (WebRTC's
 * software module, on every desktop); a browser names nothing and each one
 * has its own.
 */
function processingEngine(native: boolean): string {
  if (!native) return "Applied by the browser, with its own canceller, suppressor and gain control.";
  const probe = nativeMediaProbe();
  const software = probe?.aec === "Software" || probe?.aec === undefined;
  return software
    ? "Applied by the app's own audio engine: WebRTC's software processing, the same on every desktop."
    : `Applied by the app's own audio engine (${probe?.aec ?? "unknown"} echo canceller).`;
}

/** The tiers in ascending order, with the words the picker shows. */
const QUALITY_LABELS: Readonly<Record<AudioQuality, string>> = {
  telephone: "Telephone",
  speech: "Speech",
  music: "Music",
  musicHighQuality: "High quality (default)",
  studio: "Studio",
};

/** The camera tiers, in ascending order, with the words the picker shows. */
const VIDEO_QUALITY_LABELS: Readonly<Record<VideoQualityTier, string>> = {
  standard: "Standard — 360p, easiest on battery and data",
  auto: "Automatic — up to 720p (default)",
  hd: "High — whatever this call allows",
};

export function VoiceSettings({
  canChooseQuality,
  cameraLimit,
}: {
  /**
   * The `voice_quality` flag: off for everyone by default, on per account.
   * The first plan-gated control -- a future paid tier is the flag with an
   * entitlement behind it -- so the picker is hidden rather than disabled
   * when it is off; nobody is shown a setting they cannot change.
   */
  canChooseQuality: boolean;
  /**
   * This account's camera ceiling outside any hub, from
   * `/account/settings`'s `videoLimits`. Null means no camera anywhere --
   * the flag is off, or a policy row withheld it -- and the whole camera
   * section is hidden rather than shown failing. Advisory in exactly the
   * way the flag is: the per-call token is what actually decides.
   */
  cameraLimit: { maxHeight: number; maxFps: number } | null;
}) {
  const prefs = useVoicePrefs();
  const nativeAvailable = useNativeMediaAvailable();
  /** The engine is here and this device chose it: the lists below come
   *  from the shell, and the browser's microphone test does not apply. */
  const native = nativeAvailable && prefs.nativeMedia;
  /** Android's ring without the full-screen grant: said beside the
   *  ringtone switch, the one place a person looks for how calls ring. */
  const headsUpOnly = ringIsHeadsUpOnly(usePhoneCapabilities());
  const [devices, setDevices] = useState<AudioDevices>({ inputs: [], outputs: [] });

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      void listAudioDevices().then((list) => {
        if (!cancelled) setDevices(list);
      });
    };
    load();
    const off = onDeviceChange(load);
    return () => {
      cancelled = true;
      off();
    };
    // Re-read when the engine flips: the two id spaces do not overlap.
  }, [native]);

  if (!mediaSupported()) {
    return (
      <p className="text-sm text-neutral-500 dark:text-neutral-400">
        This browser does not expose a microphone to web apps, so calls are not available here.
      </p>
    );
  }

  return (
    <div className="grid gap-4">
      <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
        Joining a voice room
        <Select
          value={prefs.joinMute}
          onChange={(e) => saveVoicePrefs({ joinMute: e.target.value as JoinMutePreference })}
        >
          <option value="auto">Automatic — follow the room's threshold</option>
          <option value="unmuted">Always join unmuted</option>
          <option value="muted">Always join muted</option>
        </Select>
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          Calls you start or answer always join unmuted.
        </span>
      </label>

      {canChooseQuality && (
        <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
          Call audio quality
          <Select
            value={prefs.audioQuality}
            onChange={(e) => {
              const value = e.target.value;
              if (isAudioQuality(value)) saveVoicePrefs({ audioQuality: value });
            }}
          >
            {(Object.keys(AUDIO_QUALITY_KBPS) as AudioQuality[]).map((tier) => (
              <option key={tier} value={tier}>
                {QUALITY_LABELS[tier]} — {AUDIO_QUALITY_KBPS[tier]} kbps
              </option>
            ))}
          </Select>
          <span className="text-xs text-neutral-500 dark:text-neutral-400">
            What this device sends; each person hears the other's choice.
            Applies to the next call you join. Higher tiers use more data and
            battery.
          </span>
        </label>
      )}

      <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
        <input
          type="checkbox"
          checked={prefs.ringtone}
          onChange={(e) => saveVoicePrefs({ ringtone: e.target.checked })}
          className="h-4 w-4"
        />
        Play a sound for incoming calls
      </label>

      {headsUpOnly && (
        // phone-calls-plan §6.2: where Android 14+ withholds full-screen
        // intents the ring degrades, and the person should hear it here
        // rather than from a missed call (row A-59c).
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          Android has not allowed the app to show calls full screen on this
          phone, so an incoming call rings as a notification at the top of the
          screen rather than as a call screen, and a phone that is asleep rings
          without lighting its screen.
        </p>
      )}

      {nativeAvailable && (
        <label className="flex items-start gap-2 text-sm text-neutral-700 dark:text-neutral-200">
          <input
            type="checkbox"
            checked={prefs.nativeMedia}
            // The saved device ids go with the engine, because the two engines
            // do not share an id space: the shell's are the platform's own
            // (a WASAPI endpoint string on Windows, a UID on macOS) and the web
            // view's are `enumerateDevices` hashes. Keeping one across the
            // switch is an id this side cannot resolve -- `getUserMedia` with
            // `deviceId: { exact: … }` then throws OverconstrainedError and the
            // panel reads "The microphone could not be started" on a machine
            // whose microphone is fine, while the picker shows a value matching
            // no option. Clearing them falls back to the platform default,
            // which is the right answer for a device list this side has not
            // seen yet.
            onChange={(e) =>
              saveVoicePrefs({
                nativeMedia: e.target.checked,
                micDeviceId: null,
                speakerDeviceId: null,
              })
            }
            className="mt-0.5 h-4 w-4"
          />
          <span className="grid gap-1">
            <span>Use the app's own audio engine</span>
            <span className="text-xs text-neutral-500 dark:text-neutral-400">
              Captures and plays call audio in the app itself rather than in the
              web view: one echo canceller on every desktop, devices by name, and
              a microphone the app owns. Applies to the next call you join.
            </span>
          </span>
        </label>
      )}

      <fieldset className="grid gap-2 text-sm text-neutral-700 dark:text-neutral-200">
        <legend className="mb-1">Microphone processing</legend>
        {PROCESSING.map(({ key, label }) => (
          <label key={key} className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={prefs[key]}
              onChange={(e) => saveVoicePrefs({ [key]: e.target.checked })}
              className="h-4 w-4"
            />
            {label}
          </label>
        ))}
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          {processingEngine(native)} Applies to the next call you join. With
          headphones there is no echo to cancel and cancellation can only colour
          your voice, so turn it off; turn noise suppression off for music.
        </span>
      </fieldset>

      <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
        Microphone
        <Select
          value={prefs.micDeviceId ?? ""}
          onChange={(e) => saveVoicePrefs({ micDeviceId: e.target.value || null })}
        >
          <option value="">Default</option>
          {devices.inputs.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label}
            </option>
          ))}
        </Select>
      </label>

      {supportsSpeakerSelection() && (
        <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
          Speaker
          <Select
            value={prefs.speakerDeviceId ?? ""}
            onChange={(e) => saveVoicePrefs({ speakerDeviceId: e.target.value || null })}
          >
            <option value="">Default</option>
            {devices.outputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
          </Select>
        </label>
      )}

      {cameraLimit && (
        <CameraSection
          tier={prefs.videoQuality}
          deviceId={prefs.cameraDeviceId}
          limit={cameraLimit}
          preview_={prefs.videoPreview}
        />
      )}

      {native ? (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">
          The microphone test belongs to the web view. With the app's audio engine
          on, the microphone is only captured for a call, so the call bar's
          Details panel is where its level reads.
        </p>
      ) : (
        <MicMeter deviceId={prefs.micDeviceId} onDevicesNamed={() => void listAudioDevices().then(setDevices)} />
      )}
    </div>
  );
}

/**
 * The camera picker, its tier, and a live preview.
 *
 * The preview is its own `getUserMedia`, released on unmount and on stop --
 * deliberately not the call's track, because this is answered *before* a
 * call and because holding a camera open in Settings is exactly the kind of
 * light nobody wants left on. Where the app's own engine opens the
 * *camera* (a macOS shell since 2026-09-08, a Windows shell since stage
 * W4), the list is the shell's and the preview
 * is hidden with one sentence: the shell opens the camera into the call,
 * not into a page element, and a preview outside a call is its own later
 * piece of work (docs/prompts/video-next-stages-handoff.md §3.3).
 */
function CameraSection({
  tier,
  deviceId,
  limit,
  preview_,
}: {
  tier: VideoQualityTier;
  deviceId: string | null;
  limit: { maxHeight: number; maxFps: number };
  /** `videoPreview`: what the call bar shows while the call is minimised. */
  preview_: VideoPreviewMode;
}) {
  const [cameras, setCameras] = useState<VideoDevice[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const element = useRef<HTMLVideoElement | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  // Whether this section is still on screen. The unmount cleanup can only
  // stop a preview that has *started*; one still opening (a first-time
  // permission prompt, a slow device) resolved after Settings closed and
  // left the camera, and its light, on until a reload (client-voice-9).
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const load = (): void => {
      void listVideoDevices().then((list) => {
        if (!cancelled) setCameras(list);
      });
    };
    load();
    const off = onDeviceChange(load);
    return () => {
      cancelled = true;
      mounted.current = false;
      off();
      stopRef.current?.();
    };
  }, []);

  const preview = async (): Promise<void> => {
    stopRef.current?.();
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId } } : true,
      });
      if (!mounted.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      // The first granted prompt unlocks the labels; re-read the list.
      void listVideoDevices().then(setCameras);
      if (element.current) element.current.srcObject = stream;
      setPreviewing(true);
      stopRef.current = () => {
        for (const track of stream.getTracks()) track.stop();
        if (element.current) element.current.srcObject = null;
        setPreviewing(false);
        stopRef.current = null;
      };
    } catch (e) {
      if (!mounted.current) return;
      const name = e instanceof Error ? e.name : "";
      setError(
        name === "NotAllowedError"
          ? "Camera access was refused. Allow it in the browser's site settings."
          : "The camera could not be started.",
      );
    }
  };

  return (
    <div className="grid gap-2">
      <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
        Camera
        <Select
          value={deviceId ?? ""}
          onChange={(e) => saveVoicePrefs({ cameraDeviceId: e.target.value || null })}
        >
          <option value="">Default</option>
          {cameras.map((camera) => (
            <option key={camera.deviceId} value={camera.deviceId}>
              {camera.label}
            </option>
          ))}
        </Select>
      </label>

      <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
        Video quality
        <Select
          value={tier}
          onChange={(e) => saveVoicePrefs({ videoQuality: e.target.value as VideoQualityTier })}
        >
          {(["standard", "auto", "hd"] as VideoQualityTier[]).map((value) => (
            <option key={value} value={value}>
              {VIDEO_QUALITY_LABELS[value]}
            </option>
          ))}
        </Select>
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          Calls on this account allow up to {limit.maxHeight}p, and this setting
          can only ask for less. Applies to the next call you join.
        </span>
      </label>

      <label className="grid gap-1 text-sm text-neutral-700 dark:text-neutral-200">
        While a call is minimised
        <Select
          value={preview_}
          onChange={(e) =>
            saveVoicePrefs({ videoPreview: e.target.value as VideoPreviewMode })
          }
        >
          <option value="thumbnail">Show a small live preview</option>
          <option value="badge">Show a badge only</option>
        </Select>
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          The preview is how you can tell somebody's camera is really working
          without opening the call, and it holds one low-quality video stream
          while it is on screen. On a metered connection, the badge costs
          nothing.
        </span>
      </label>

      {nativeVideoAvailable() && nativeMediaSelected() ? (
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          The app's own engine opens the camera straight into a call, so there is
          no preview here; your own tile on the call page is the preview.
        </span>
      ) : (
      <div className="flex items-start gap-3">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => (previewing ? stopRef.current?.() : void preview())}
        >
          {previewing ? "Stop preview" : "Preview camera"}
        </Button>
        <video
          ref={element}
          muted
          playsInline
          autoPlay
          // Mirrored, like every self-view: an unmirrored preview of your
          // own face reads as somebody else's.
          className={`aspect-video w-40 rounded bg-neutral-900 object-cover scale-x-[-1] ${
            previewing ? "" : "hidden"
          }`}
        />
      </div>
      )}
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

/** Five seconds of level, so "is my mic working?" has an answer here. */
function MicMeter({
  deviceId,
  onDevicesNamed,
}: {
  deviceId: string | null;
  onDevicesNamed: () => void;
}) {
  const [level, setLevel] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  // As the camera preview's: a test still opening when Settings closes is
  // stopped when it opens, not left for its five-second timer.
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopRef.current?.();
    };
  }, []);

  const test = async (): Promise<void> => {
    stopRef.current?.();
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
      });
      if (!mounted.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      // Labels are unlocked by the first granted prompt; refresh the lists.
      onDevicesNamed();
      const context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const buffer = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buffer);
        let sum = 0;
        for (const v of buffer) sum += v * v;
        setLevel(Math.min(1, Math.sqrt(sum / buffer.length) * 4));
      }, 80);
      // Idempotent, because both the unmount cleanup and the 5s auto-stop
      // below can reach it -- without the guard, the timer firing after an
      // unmount-triggered stop closed an already-closed AudioContext, which
      // rejects and was going unhandled.
      let stopped = false;
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        clearTimeout(timeout);
        for (const track of stream.getTracks()) track.stop();
        if (context.state !== "closed") void context.close().catch(() => {});
        setLevel(null);
        stopRef.current = null;
      };
      stopRef.current = stop;
      const timeout = setTimeout(stop, 5_000);
    } catch (e) {
      if (!mounted.current) return;
      const name = e instanceof Error ? e.name : "";
      setError(
        name === "NotAllowedError"
          ? "Microphone access was refused. Allow it in the browser's site settings."
          : "The microphone could not be started.",
      );
    }
  };

  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-3">
        <Button variant="secondary" size="sm" onClick={() => void test()} disabled={level !== null}>
          {level === null ? "Test microphone" : "Listening…"}
        </Button>
        <div
          role="meter"
          aria-label="Microphone level"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round((level ?? 0) * 100)}
          className="h-2 flex-1 overflow-hidden rounded bg-neutral-200 dark:bg-neutral-700"
        >
          <div
            className="h-full bg-emerald-500 transition-[width] duration-75"
            style={{ width: `${Math.round((level ?? 0) * 100)}%` }}
          />
        </div>
      </div>
      {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
