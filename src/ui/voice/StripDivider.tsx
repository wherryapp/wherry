// The divider between the call page's stage and its strip (call-layout-plan.md
// stage 3). It sits exactly in the 8px gap between the two, so it is never
// over a tile's video: on the desktop apps a tile is a native window above
// the page and would hide anything drawn over it.
//
// Pointer-captured drag, measured from the press (layout.ts's
// `stripSizeAfterDrag`); the size is held by the page while dragging and
// saved once, on release, so a drag never writes storage per move. A real
// separator to the keyboard: arrows, Page Up/Down, Home/End, each press
// saved. A double-click resets to the default. Thresholds are px and text
// scale does not touch them, as with every gesture here. One unconditional
// class list: pointer-events is never decided here (CLAUDE.md).

import { useEffect, useRef } from "react";
import {
  STRIP_SIZE_DEFAULT,
  STRIP_SIZE_MAX,
  STRIP_SIZE_MIN,
  stripSizeAfterDrag,
  stripSizeForKey,
} from "./layout";

type DragState = { pointerId: number; start: number; startSize: number };

export function StripDivider({
  side,
  size,
  axisPx,
  gap,
  onLive,
  onCommit,
  onDragging,
}: {
  /** Where the strip is: the divider is vertical beside a strip on the
   *  right, horizontal above a strip below. */
  side: "right" | "bottom";
  /** The size drawn now (the live one while dragging). */
  size: number;
  /** The stage axis's length in px: the box's width or height. */
  axisPx: number;
  gap: number;
  /** Per move while dragging; null when a drag is abandoned. */
  onLive: (size: number | null) => void;
  /** Once per release, key press or reset: the size to save. */
  onCommit: (size: number) => void;
  /** A drag began (true) or ended either way (false). */
  onDragging?: (dragging: boolean) => void;
}) {
  const drag = useRef<DragState | null>(null);
  const vertical = side === "right";

  const sizeAt = (d: DragState, event: { clientX: number; clientY: number }): number =>
    stripSizeAfterDrag(
      d.startSize,
      (vertical ? event.clientX : event.clientY) - d.start,
      axisPx,
      gap,
    );

  const end = (): void => {
    drag.current = null;
    document.body.style.cursor = "";
    onDragging?.(false);
  };

  // The strip can go mid-drag (the last other tile left, the call page
  // closed), and an unmounted element gets no pointerup or lost capture:
  // without this the whole app keeps the resize cursor and the page keeps
  // the abandoned size.
  const abandon = useRef<() => void>(() => {});
  abandon.current = () => {
    if (!drag.current) return;
    end();
    onLive(null);
  };
  useEffect(() => () => abandon.current(), []);

  return (
    <div
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label="Resize the strip"
      aria-valuenow={Math.round(size * 100)}
      aria-valuemin={Math.round(STRIP_SIZE_MIN * 100)}
      aria-valuemax={Math.round(STRIP_SIZE_MAX * 100)}
      aria-valuetext={`Strip ${Math.round(size * 100)}%`}
      tabIndex={0}
      // Exactly the gap: `gap`-wide, with that much negative margin on both
      // sides, so stage and strip stay one gap apart and the divider covers
      // it and nothing else.
      style={
        vertical
          ? { width: gap, marginLeft: -gap, marginRight: -gap }
          : { height: gap, marginTop: -gap, marginBottom: -gap }
      }
      className={`group/divider flex shrink-0 touch-none select-none items-center justify-center rounded outline-none focus-visible:bg-accent-500/40 ${
        vertical ? "cursor-col-resize self-stretch" : "cursor-row-resize"
      }`}
      onPointerDown={(event) => {
        if (drag.current || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          start: vertical ? event.clientX : event.clientY,
          startSize: size,
        };
        // Capture routes the events here, but the cursor follows whatever
        // the pointer crosses unless the page says otherwise.
        document.body.style.cursor = vertical ? "col-resize" : "row-resize";
        onDragging?.(true);
      }}
      onPointerMove={(event) => {
        const d = drag.current;
        if (!d || event.pointerId !== d.pointerId) return;
        onLive(sizeAt(d, event));
      }}
      onPointerUp={(event) => {
        const d = drag.current;
        if (!d || event.pointerId !== d.pointerId) return;
        end();
        const next = sizeAt(d, event);
        onLive(null);
        onCommit(next);
      }}
      onPointerCancel={() => {
        if (!drag.current) return;
        end();
        onLive(null);
      }}
      onLostPointerCapture={() => {
        // After pointerup too, but `end` has cleared the state by then; this
        // catches only a capture lost mid-drag.
        if (!drag.current) return;
        end();
        onLive(null);
      }}
      onDoubleClick={() => onCommit(STRIP_SIZE_DEFAULT)}
      onKeyDown={(event) => {
        const next = stripSizeForKey(size, event.key, side);
        if (next === null) return;
        event.preventDefault();
        onCommit(next);
      }}
    >
      {/* The visible grip: a short bar in the middle of the gap. */}
      <span
        aria-hidden="true"
        className={`rounded-full bg-neutral-600 transition-colors group-hover/divider:bg-neutral-300 group-focus-visible/divider:bg-white ${
          vertical ? "h-10 w-1" : "h-1 w-10"
        }`}
      />
    </div>
  );
}
