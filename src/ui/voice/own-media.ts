// What this device is showing the call, in words. Pure, so it is tested bare.
//
// The camera button's icon and tint were the only sign that your own camera
// was live, which the maintainer called "a huge problem" (2026-12-22): a
// slash in a 20px glyph is not an answer to "can they see me?".

export type OwnMedia = {
  camera: { on: boolean; paused: boolean };
  screen: { on: boolean };
};

export type OwnMediaChip = { key: "camera" | "screen"; label: string; live: boolean };

/** One chip per source of yours the call can see, the screen first: it is
 *  the one that shows people more than you meant. Empty when you show
 *  nothing, so a chip's presence is itself the answer. */
export function ownMediaChips(own: OwnMedia): OwnMediaChip[] {
  const chips: OwnMediaChip[] = [];
  if (own.screen.on) chips.push({ key: "screen", label: "Sharing your screen", live: true });
  if (own.camera.on) {
    chips.push(
      own.camera.paused
        ? { key: "camera", label: "Camera paused", live: false }
        : { key: "camera", label: "Camera on", live: true },
    );
  }
  return chips;
}
