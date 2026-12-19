// Whether this build can run calls through the shell's own media engine
// (docs/prompts/native-media-plan.md §5), and whether this device has
// chosen to.
//
// Feature detection, not platform sniffing: the shell's `voice_probe`
// command exists exactly where the `livekit` crate is compiled in
// (src-tauri/src/voice/): the desktop shell, and a phone shell built with the
// `phone-media` feature (stage N1, iOS). On the web there is no shell and the
// probe resolves false without a round trip; a phone build without the engine
// has no such command, so it is not asked either (`shouldProbeNativeMedia`:
// the bundle says it carries one with `VITE_PHONE_MEDIA`). Asked once at
// startup (main.tsx) and cached, because `createTransport` and the Settings
// toggle both need a synchronous answer.
//
// The choice itself is a device-local preference (`nativeMedia` in
// prefs.ts). It shipped dark and has been **on by default since
// 2026-09-07 evening**, once the cryptor-thread leak and the hidden-page
// stall both closed; a device that unticks the box in Settings keeps that
// choice. The web has no shell and is untouched either way. The phones are
// dark: their default is off (M-4; native-media-rules.ts).

import { isTauriShell, SHELL } from "../api/shell";
import { shouldProbeNativeMedia } from "./native-media-rules";
import { loadVoicePrefs } from "./prefs";

export type NativeMediaProbe = {
  available: boolean;
  /** The SDK revision the shell carries, for the details readout. */
  livekitRev?: string;
  recordingDevices?: number;
  playoutDevices?: number;
  /** Which echo canceller, gain control and noise suppressor are active. */
  aec?: string;
  agc?: string;
  ns?: string;
  /** The shell does *all* of video natively — camera, screen and render.
   *  macOS since 2026-09-08, Windows since stage W4 opened its camera
   *  (2026-09-14). Absent from an older shell, which reads as false. */
  video?: boolean;
  /** The shell can capture a screen or window through a picker of its own
   *  (macOS, and Windows since 2026-09-09; stage W1). Split from `video`
   *  because Windows came apart: it captured a screen before it could draw
   *  a received tile or open a camera. */
  screenCapture?: boolean;
  /** The shell can draw received tiles natively: macOS since 2026-09-08
   *  (stage 3N), Windows since 2026-09-10 (stage W3, a child HWND over
   *  WebView2). A Windows shell built between W3 and W4 answers this true
   *  with `video` false — the mixed answer `rules.ts`'s `nativeEngine`
   *  exists to tell from a phone, and one an installed shell can still
   *  give. */
  videoRender?: boolean;
  /** The shell can carry a screen share's own sound: Windows since W2
   *  (2026-09-09), macOS 14 and later since stage M (2026-12-19, its own
   *  ScreenCaptureKit stream). Absent from an older shell, which reads as
   *  false — and the page then never asks for sound it cannot carry
   *  (transport-rules.ts's `screenShareAudioAsk`). */
  screenAudio?: boolean;
  /** The shell can put a received track in a window of its own
   *  (`voice_popout_open`; call-layout-plan.md stage 5): macOS and Windows
   *  since 2026-12-19. Absent from an older shell, which reads as false. */
  popOut?: boolean;
};

let probe: NativeMediaProbe | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** True once the probe has answered yes; false before it answers. */
export function nativeMediaAvailable(): boolean {
  return probe?.available === true;
}

/**
 * The engine is here *and* it does video end to end — a camera it can open
 * and a tile it can draw.
 *
 * Deliberately still the undivided `video` field: both callers are about
 * the **camera** (the device list, and the settings preview), and Windows
 * capturing a screen says nothing about either. `capabilities()` in
 * transport-native.ts is where the three answers come apart.
 */
export function nativeVideoAvailable(): boolean {
  return probe?.available === true && probe.video === true;
}

export function nativeMediaProbe(): NativeMediaProbe | null {
  return probe;
}

/**
 * Set at build time by whoever builds a phone shell with the `phone-media`
 * cargo feature (`VITE_PHONE_MEDIA=1`, beside it): the one thing a bundle
 * cannot learn without asking the shell, and what keeps a phone build
 * without the engine from asking at all. `?.` as everywhere a tsx test
 * imports this (no Vite there).
 */
const PHONE_MEDIA_BUILD = import.meta.env?.VITE_PHONE_MEDIA === "1";

export async function probeNativeMedia(): Promise<boolean> {
  if (probe) return probe.available;
  if (!isTauriShell() || !shouldProbeNativeMedia(SHELL, PHONE_MEDIA_BUILD)) {
    probe = { available: false };
    notify();
    return false;
  }
  try {
    const core = await import("@tauri-apps/api/core");
    const answer = await core.invoke<Omit<NativeMediaProbe, "available">>("voice_probe");
    probe = { ...answer, available: true };
  } catch {
    probe = { available: false };
  }
  notify();
  return probe.available;
}

/** For useSyncExternalStore. */
export function subscribeNativeMedia(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The one predicate `index.ts` and `devices.ts` ask: the engine is here,
 * and this device turned it on.
 */
export function nativeMediaSelected(): boolean {
  return nativeMediaAvailable() && loadVoicePrefs().nativeMedia;
}
