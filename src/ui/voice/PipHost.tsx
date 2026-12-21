// Picture-in-picture for somebody's video (docs/prompts/call-layout-plan.md,
// stage 2).
//
// **The element handed to the browser lives here, not in the tile.** PiP
// exists so that you can leave the call page, and unmounting the element in
// PiP ends it. So this host is rendered by Chat.tsx's `withChrome`, which
// survives every screen, and owns one `<video>` of its own: the tile's button
// attaches the track to *this* element and asks for PiP on it. Close the call
// page, change conversation, open Settings, and the window stays.
//
// Three more things it has to get right:
//
// - **Subscription.** The call page's tile reports itself invisible the
//   moment the page closes, which would unsubscribe the track under the PiP
//   window. The host reports its own `pip` kind (session.ts's `TileKind`)
//   for as long as the window is open.
// - **Layer.** The layer follows the PiP window's height in device pixels,
//   classified like any tile (`tile-size.ts`, call-layout-plan.md stage 4):
//   a PiP window is not assumed large. And livekit-client's adaptive stream
//   sizes a track by its element's `clientWidth`, even in PiP. So the
//   element is kept, off screen, at the PiP window's size, and follows its
//   `resize` (`pip.ts`'s `followWindow`, which also reports the size).
// - **It ends by itself** when the track goes (the share stopped, the person
//   left) and when the call ends, as well as when the person closes it.
//
// Nothing leaves the device: the window shows frames this device already
// decrypted, so rule 1 is untouched.

import { useEffect, useRef } from "react";
import { useVoice } from "../../voice/hooks";
import { pipVerdict } from "./pip-rules";
import {
  closePictureInPicture,
  releasePictureInPicture,
  setPictureInPictureHost,
  usePictureInPicture,
} from "./pip";

/**
 * The one element, off screen, and the duty to close the window when what
 * it shows is gone. Rendered once, in Chat.tsx's `withChrome`.
 */
export function PipHost() {
  const element = useRef<HTMLVideoElement | null>(null);
  const state = useVoice();
  const target = usePictureInPicture();

  useEffect(() => {
    const node = element.current;
    if (!node) return;
    setPictureInPictureHost(node);
    const onLeave = (): void => releasePictureInPicture();
    node.addEventListener("leavepictureinpicture", onLeave);
    return () => {
      node.removeEventListener("leavepictureinpicture", onLeave);
      setPictureInPictureHost(null);
    };
  }, []);

  // When the last reconnect finished, for the grace below.
  const reconnectedAt = useRef<number | null>(null);
  const lastPhase = useRef(state.phase);
  useEffect(() => {
    if (lastPhase.current === "reconnecting" && state.phase === "connected") {
      reconnectedAt.current = Date.now();
    }
    lastPhase.current = state.phase;
  }, [state.phase]);

  // The track went, or the call did: the window has nothing left to show. A
  // dropped connection is neither (pip-rules.ts).
  useEffect(() => {
    if (!target) return;
    const participant = state.participants.find((p) => p.identity === target.identity);
    // A camera turned off stays published, muted: nothing more is coming,
    // so it counts as gone, as a stopped share does.
    const live =
      participant !== undefined &&
      participant[target.source] &&
      !(target.source === "camera" && participant.cameraMuted);
    const verdict = pipVerdict({
      phase: state.phase,
      live,
      now: Date.now(),
      reconnectedAt: reconnectedAt.current,
    });
    if (verdict === "keep") return;
    if (verdict === "close") {
      closePictureInPicture();
      return;
    }
    // Anything arriving meanwhile re-runs this effect and drops the timer.
    const timer = setTimeout(closePictureInPicture, verdict.recheckIn);
    return () => clearTimeout(timer);
  }, [target, state.phase, state.participants]);

  return (
    <video
      ref={element}
      muted
      playsInline
      autoPlay
      aria-hidden="true"
      tabIndex={-1}
      // Off screen rather than hidden: `display: none` measures 0x0, and
      // adaptive stream would ask for the smallest layer.
      style={{
        position: "fixed",
        left: -100000,
        top: 0,
        width: 640,
        height: 360,
        pointerEvents: "none",
      }}
    />
  );
}
