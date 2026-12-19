// A tile's measurement of itself, for the layer it asks for
// (docs/prompts/call-layout-plan.md, stage 4). The decisions are
// tile-size.ts's; this is the ResizeObserver and the session call.

import { useEffect, type RefObject } from "react";
import type { VideoSource } from "../../voice/rules";
import { voice, type TileKind } from "../../voice/session";
import { createTileSizeReporter, devicePixelRatioNow, drawnHeight } from "./tile-size";

/**
 * Report how big this tile's `<video>` is drawn to the session, which asks
 * for the layer that size deserves. Measures with a ResizeObserver; on
 * unmount (or a change of track) the size is withdrawn.
 *
 * Our own tiles (`identity` "self") are local previews with nothing to
 * subscribe to, and the session ignores them; calling this for them is
 * harmless.
 */
export function useTileSize(
  videoRef: RefObject<HTMLVideoElement | null>,
  identity: string,
  source: VideoSource,
  kind: TileKind = "full",
): void {
  useEffect(() => {
    const node = videoRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const reporter = createTileSizeReporter((size) =>
      voice.setTileSize(identity, source, kind, size),
    );
    // The element's box, narrowed to the picture inside it (`object-contain`
    // letterboxes), in device pixels. Re-measured when the box changes and
    // when the picture's own size does (a camera rotated, a share resized),
    // which a ResizeObserver does not see.
    const measure = (): void =>
      reporter.measure(
        drawnHeight(node.clientWidth, node.clientHeight, node.videoWidth, node.videoHeight) *
          devicePixelRatioNow(),
      );
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      node.removeEventListener("resize", measure);
      reporter.dispose();
      voice.setTileSize(identity, source, kind, null);
    };
  }, [videoRef, identity, source, kind]);
}
