// Picture-in-picture's state and its open/close (call-layout-plan.md stage 2);
// the element and why it lives where it does are PipHost.tsx's.

import { useSyncExternalStore } from "react";
import { loadVoicePrefs } from "../../voice/prefs";
import type { VideoSource } from "../../voice/rules";
import { voice } from "../../voice/session";
import type { PopOut } from "../../voice/transport";
import { createTileSizeReporter, devicePixelRatioNow } from "./tile-size";

export type PipTarget = { identity: string; source: VideoSource; name: string };

let current: PipTarget | null = null;
let host: HTMLVideoElement | null = null;
let detach: (() => void) | null = null;
let stopResize: (() => void) | null = null;
/** The open PiP window, kept so that a swap of what it shows (no new
 *  `requestPictureInPicture`, so no new window object) still follows it. */
let pipWindow: PictureInPictureWindow | null = null;
/** The desktop engine's window instead, where the pictures are native and
 *  the browser has nothing to show (call-layout-plan.md stage 5). */
let popOut: PopOut | null = null;
const listeners = new Set<() => void>();

function publish(next: PipTarget | null): void {
  current = next;
  for (const listener of listeners) listener();
}

/** Who is in the PiP window, or null. */
export function usePictureInPicture(): PipTarget | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => current,
  );
}

/** Drop the track from the host element and stop asking for it. */
export function releasePictureInPicture(): void {
  stopResize?.();
  stopResize = null;
  pipWindow = null;
  popOut?.close();
  popOut = null;
  detach?.();
  detach = null;
  if (current) {
    voice.setTileVisible(current.identity, current.source, false, "pip");
    voice.setTileSize(current.identity, current.source, "pip", null);
  }
  publish(null);
}

/** Close the window, if it is ours, and let go of the track. */
export function closePictureInPicture(): void {
  if (host && typeof document !== "undefined" && document.pictureInPictureElement === host) {
    // `leavepictureinpicture` follows and releases; release now as well, so
    // a browser that never fires it cannot leave the track held.
    void document.exitPictureInPicture().catch(() => {});
  }
  releasePictureInPicture();
}

/**
 * Keep the host element at the PiP window's size (adaptive stream measures
 * the element), and report that size to the session, which picks the layer
 * from it (call-layout-plan.md stage 4) through the same hysteresis and
 * settle as a tile on the page (`tile-size.ts`). A PiP window is small by
 * default on most systems -- often under 360 device px tall on a 1x screen
 * -- so it is not assumed large: it gets the layer its height deserves.
 */
function followWindow(
  element: HTMLVideoElement,
  window: PictureInPictureWindow,
  target: PipTarget,
): void {
  stopResize?.();
  const reporter = createTileSizeReporter((size) =>
    voice.setTileSize(target.identity, target.source, "pip", size),
  );
  const size = (): void => {
    if (window.width > 0 && window.height > 0) {
      element.style.width = `${window.width}px`;
      element.style.height = `${window.height}px`;
      reporter.measure(window.height * devicePixelRatioNow());
    }
  };
  size();
  window.addEventListener("resize", size);
  stopResize = () => {
    window.removeEventListener("resize", size);
    reporter.dispose();
  };
}

/** How long to wait for the first frame's metadata before giving up. The
 *  browser refuses PiP on an element with none, and the person's click only
 *  counts as a gesture for a few seconds. */
const METADATA_WAIT_MS = 3000;

function metadata(element: HTMLVideoElement): Promise<void> {
  if (element.readyState >= 1) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      element.removeEventListener("loadedmetadata", done);
      reject(new Error("no video yet"));
    }, METADATA_WAIT_MS);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    element.addEventListener("loadedmetadata", done, { once: true });
  });
}

/**
 * Put somebody's video in the PiP window, replacing whoever is there. Called
 * from a click: the browser requires the gesture, which is why this is a
 * function the button calls rather than state a component reacts to.
 */
export async function openPictureInPicture(target: PipTarget): Promise<void> {
  // One entry, two mechanisms: the transport's capability decides.
  const capabilities = voice.getState().capabilities;
  if (!capabilities.pictureInPicture && capabilities.popOut) {
    await openPopOut(target);
    return;
  }
  const element = host;
  if (!element) return;
  if (current && current.identity === target.identity && current.source === target.source) {
    return;
  }
  // One window at a time, as the browser allows: swap what it shows.
  stopResize?.();
  stopResize = null;
  detach?.();
  if (current) {
    voice.setTileVisible(current.identity, current.source, false, "pip");
    voice.setTileSize(current.identity, current.source, "pip", null);
  }
  publish(target);
  detach = voice.attachVideo(target.identity, target.source, element, "pip");
  voice.setTileVisible(target.identity, target.source, true, "pip");
  try {
    await metadata(element);
    const window =
      document.pictureInPictureElement === element && pipWindow
        ? pipWindow
        : await element.requestPictureInPicture();
    pipWindow = window;
    // Swapped while waiting: the newer call owns the window. Closed while
    // waiting: nobody does, and the window that has just opened is empty.
    if (current !== target) {
      if (current === null) closePictureInPicture();
      return;
    }
    followWindow(element, window, target);
  } catch {
    // Refused (no gesture left, no frame yet, the browser said no): nothing
    // is shown, so nothing may stay held -- unless a newer call has taken
    // over, whose track this would drop.
    if (current === target) releasePictureInPicture();
  }
}

/** The host element, registered by `PipHost` on mount. */
export function setPictureInPictureHost(node: HTMLVideoElement | null): void {
  if (node === null && host) closePictureInPicture();
  host = node;
}

/**
 * The native engine's picture-in-picture: a window the shell makes and
 * draws into (`voice.popOut`). Everything else is the browser path's: one
 * window at a time, the `pip` tile kind for the subscription, the window's
 * height for the layer, and PipHost closing it when the track or the call
 * goes. No gesture is needed, and no element: the picture is the shell's.
 */
async function openPopOut(target: PipTarget): Promise<void> {
  if (current && current.identity === target.identity && current.source === target.source) {
    return;
  }
  releasePictureInPicture();
  publish(target);
  voice.setTileVisible(target.identity, target.source, true, "pip");
  const reporter = createTileSizeReporter((size) =>
    voice.setTileSize(target.identity, target.source, "pip", size),
  );
  stopResize = () => reporter.dispose();
  try {
    const opened = await voice.popOut(
      target.identity,
      target.source,
      { title: `${target.name} · ${target.source}`, onTop: loadVoicePrefs().popOutOnTop },
      {
        resized: (height) => {
          if (current === target) reporter.measure(height);
        },
        closed: () => {
          if (current !== target) return;
          // The shell has already let the window go.
          popOut = null;
          releasePictureInPicture();
        },
      },
    );
    // Swapped or closed while the window opened: the newer call owns it.
    if (current !== target) {
      opened.close();
      return;
    }
    popOut = opened;
  } catch {
    if (current === target) releasePictureInPicture();
  }
}

/** The *Keep on top* setting changed: apply it to the open window. */
export function setPopOutOnTop(onTop: boolean): void {
  popOut?.setOnTop(onTop);
}
