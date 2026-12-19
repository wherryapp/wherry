// Dragging a call tile by its caption to swap it with another or put it on
// the stage (call-layout-plan.md stage 3): the DOM half of layout.ts's
// `dropTargetAt` and `planDrop`.
//
// What is different from the sidebar's useReorder, and why:
//
//   * **Nothing moves while dragging.** On the desktop apps a tile is a
//     native window above the page, and two tiles must never overlap, so the
//     lifted tile stays where it is. The page draws a small label under the
//     pointer and outlines the target's caption -- outside the video rect,
//     never over it (CallPage and VideoTile do the drawing).
//   * **Hit testing is by rects snapshotted at the lift**, each clipped to
//     its nearest `[data-video-clip]` (the strip scrolls), not by
//     `elementFromPoint`: over a native tile the page's own hit test still
//     answers the `<video>` under it, but the rects are cheaper and say the
//     same thing.
//   * **A mouse lifts on movement, a finger on the hold** (layout.ts's
//     `dragStartsBy`, with reorder.ts's HOLD_MS and HOLD_CANCEL_PX, both
//     measured from the press). Before the lift nothing is prevented, so a
//     finger that moves at once scrolls the strip as it always did; after
//     it, a non-passive window `touchmove` stops the scroll, the one thing
//     that still can (CLAUDE.md, layout and gestures).
//   * **The pointer is captured at the lift, not the press**, so a plain
//     click on a caption is untouched, and the click a release fires after a
//     drag is swallowed once, capture-phase on the window.
//
// Over a native tile the drag is *believed* to keep arriving (Chromium holds
// the OS capture while a button is down on Windows; AppKit sends
// `mouseDragged` to the view that took the press). Row D-118 measures it.
// The fallback is CallPage's COVER_PAGE_WHILE_DRAGGING, fed by `onDragging`.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { HOLD_MS, movedPastHold } from "../sidebar/reorder";
import { dragStartsBy, dropTargetAt, type DropTarget, type DropZone } from "./layout";

export type TileDragView = {
  /** The tile being dragged. */
  key: string;
  x: number;
  y: number;
  target: DropTarget | null;
};

export type TileDragHandle = {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
};

export function useTileDrag({
  onDrop,
  onDragging,
}: {
  /** A release over something: the caller decides what that means. */
  onDrop: (from: string, target: DropTarget) => void;
  /** The lift (true) and the end of a lifted drag, either way (false). */
  onDragging?: (dragging: boolean) => void;
}): {
  drag: TileDragView | null;
  /** The tile being held, not yet lifted (a finger's hold). */
  holding: string | null;
  /** The ref for a tile's whole box, as a drop zone. */
  zone: (key: string, kind: DropTarget["kind"]) => (element: HTMLElement | null) => void;
  /** The handlers for a tile's caption, the drag handle. */
  handle: (key: string) => TileDragHandle;
} {
  // The latest callbacks, read by window listeners that outlive a render.
  const onDropRef = useRef(onDrop);
  const onDraggingRef = useRef(onDragging);
  useLayoutEffect(() => {
    onDropRef.current = onDrop;
    onDraggingRef.current = onDragging;
  });

  const zones = useRef(new Map<string, { element: HTMLElement; kind: DropTarget["kind"] }>());
  const [drag, setDrag] = useState<TileDragView | null>(null);
  const [holding, setHolding] = useState<string | null>(null);
  const session = useRef<{ cleanup: () => void } | null>(null);

  // Unmounting mid-drag (the call ends, the page closes) must not leave
  // window listeners or a covered surface behind.
  useEffect(() => () => session.current?.cleanup(), []);

  const zone = useCallback(
    (key: string, kind: DropTarget["kind"]) => (element: HTMLElement | null) => {
      if (element) zones.current.set(key, { element, kind });
      else if (zones.current.get(key)?.kind === kind) zones.current.delete(key);
    },
    [],
  );

  const handle = useCallback(
    (key: string): TileDragHandle => ({
      onPointerDown: (event) => {
        if (event.button !== 0 || session.current) return;
        // A button in the caption (pin, picture in picture, the menu) is
        // that button's press, never a drag (CLAUDE.md: `closest("button")`).
        if ((event.target as Element | null)?.closest?.("button")) return;

        const handleElement = event.currentTarget;
        const pointerId = event.pointerId;
        const startX = event.clientX;
        const startY = event.clientY;
        const by = dragStartsBy(event.pointerType);
        let lifted = false;
        let snapshot: DropZone[] = [];
        let timer: number | null = null;

        const preventTouchScroll = (e: TouchEvent): void => e.preventDefault();
        const preventMenu = (e: Event): void => e.preventDefault();

        const measure = (): DropZone[] => {
          const out: DropZone[] = [];
          for (const [zoneKey, { element, kind }] of zones.current) {
            const rect = element.getBoundingClientRect();
            const clip = element.parentElement?.closest("[data-video-clip]")?.getBoundingClientRect();
            const box = {
              left: clip ? Math.max(rect.left, clip.left) : rect.left,
              top: clip ? Math.max(rect.top, clip.top) : rect.top,
              right: clip ? Math.min(rect.right, clip.right) : rect.right,
              bottom: clip ? Math.min(rect.bottom, clip.bottom) : rect.bottom,
            };
            if (box.right > box.left && box.bottom > box.top) out.push({ kind, key: zoneKey, ...box });
          }
          return out;
        };

        const cleanup = (): void => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onCancel);
          window.removeEventListener("touchmove", preventTouchScroll);
          window.removeEventListener("contextmenu", preventMenu, true);
          document.body.style.cursor = "";
          session.current = null;
          setHolding(null);
          setDrag(null);
          if (lifted) {
            lifted = false;
            onDraggingRef.current?.(false);
          }
        };

        const lift = (x: number, y: number): void => {
          timer = null;
          lifted = true;
          snapshot = measure();
          window.addEventListener("touchmove", preventTouchScroll, { passive: false });
          try {
            handleElement.setPointerCapture(pointerId);
          } catch {
            // The pointer may already be gone; the window listeners still end it.
          }
          document.body.style.cursor = "grabbing";
          if (by === "hold") {
            try {
              navigator.vibrate?.(15);
            } catch {
              // Not everywhere, and never important.
            }
          }
          setHolding(null);
          setDrag({ key, x, y, target: dropTargetAt(snapshot, x, y, key) });
          onDraggingRef.current?.(true);
        };

        const onMove = (e: PointerEvent): void => {
          if (e.pointerId !== pointerId) return;
          const moved = movedPastHold(e.clientX - startX, e.clientY - startY);
          if (!lifted) {
            if (by === "move") {
              if (moved) lift(e.clientX, e.clientY);
            } else if (moved) {
              // A finger that moved before the hold is scrolling.
              cleanup();
            }
            return;
          }
          setDrag({
            key,
            x: e.clientX,
            y: e.clientY,
            target: dropTargetAt(snapshot, e.clientX, e.clientY, key),
          });
        };

        const onUp = (e: PointerEvent): void => {
          if (e.pointerId !== pointerId) return;
          const wasLifted = lifted;
          const target = wasLifted ? dropTargetAt(snapshot, e.clientX, e.clientY, key) : null;
          cleanup();
          if (!wasLifted) return;
          // The click this release fires lands on whatever is under it --
          // possibly another caption's button. Eat exactly that one.
          const swallow = (click: MouseEvent): void => {
            click.stopPropagation();
            click.preventDefault();
          };
          window.addEventListener("click", swallow, { capture: true, once: true });
          window.setTimeout(() => window.removeEventListener("click", swallow, true), 0);
          if (target) onDropRef.current(key, target);
        };

        const onCancel = (e: PointerEvent): void => {
          if (e.pointerId !== pointerId) return;
          cleanup();
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        if (by === "hold") {
          // Android raises its long-press menu at ~500 ms; the hold is
          // shorter and the menu is cancelled for the life of the press.
          window.addEventListener("contextmenu", preventMenu, true);
          timer = window.setTimeout(() => lift(startX, startY), HOLD_MS);
          setHolding(key);
        }
        session.current = { cleanup };
      },
    }),
    [],
  );

  return { drag, holding, zone, handle };
}
