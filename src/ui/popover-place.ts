// Which side of its trigger a desktop Popover opens on, and how tall it may
// be there. Pure, so it is tested bare; kit.tsx's Popover applies it.

export const POPOVER_GAP_PX = 6;
export const POPOVER_MARGIN_PX = 8;

/** Room enough below that nothing is gained by opening upwards. */
export const POPOVER_COMFORT_PX = 320;

export type PopoverSide =
  | { side: "below"; top: number; maxHeight: number }
  /** `bottom` is measured from the viewport's bottom edge, so a card whose
   *  content loads late grows away from its trigger rather than over it. */
  | { side: "above"; bottom: number; maxHeight: number };

/**
 * Below the trigger, unless there is little room there and more above. A
 * trigger at the bottom of the window (the call page's controls) used to get
 * a card a few pixels tall: everything below it was the margin.
 */
export function popoverSide(
  anchor: { top: number; bottom: number } | null,
  viewportHeight: number,
): PopoverSide {
  const top = anchor ? anchor.bottom + POPOVER_GAP_PX : POPOVER_MARGIN_PX;
  const below = viewportHeight - top - POPOVER_MARGIN_PX;
  const above = anchor ? anchor.top - POPOVER_GAP_PX - POPOVER_MARGIN_PX : 0;
  if (below >= POPOVER_COMFORT_PX || below >= above) {
    return { side: "below", top, maxHeight: Math.max(below, 0) };
  }
  return {
    side: "above",
    bottom: viewportHeight - anchor!.top + POPOVER_GAP_PX,
    maxHeight: above,
  };
}
