// The decisions about link previews: which link gets one, when a received one
// may be drawn, and the per-device switch.

import { PREVIEW_URL_MAX, type LinkPreview } from "../api/payload";
import { findLinks, linkHost, safeHref } from "./links";

/** How long typing has to pause before the page is asked for. */
export const PREVIEW_DELAY_MS = 700;

/** The longest edge of the picture sent with a preview. */
export const PREVIEW_IMAGE_EDGE = 640;

/**
 * The largest payload a preview may be added to. The server refuses a message
 * past 65,536 base64 characters, and a text that only just fits must not be
 * refused because of its card.
 */
export const PREVIEW_PAYLOAD_MAX = 32 * 1024;

/** The one link a draft is previewed for: the first in the text. */
export function previewTarget(text: string): string | null {
  const href = findLinks(text)[0]?.href ?? null;
  return href !== null && href.length <= PREVIEW_URL_MAX ? href : null;
}

/**
 * Whether a preview may be drawn under a text, and where it goes.
 *
 * The sender's client wrote the preview, so it is believed only as far as the
 * text backs it: its address must be one of the links the reader can see,
 * and the host shown is read from that address, never from anything claimed.
 * Asked against the text currently shown, so an edit that removes the link
 * removes the card.
 */
export function shownPreview(
  preview: LinkPreview | undefined,
  text: string,
): { preview: LinkPreview; href: string; host: string } | null {
  if (!preview) return null;
  const href = safeHref(preview.url);
  if (href === null) return null;
  if (!findLinks(text).some((link) => link.href === href)) return null;
  return { preview, href, host: linkHost(href) };
}

// ---------------------------------------------------------------------------
// The switch: per device, on unless turned off.
// ---------------------------------------------------------------------------

const KEY = "messenger.linkPreviews.v1";
const listeners = new Set<() => void>();

export function linkPreviewsEnabled(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    // No storage means the choice cannot be read; a visit to a site is not
    // something to make on a guess.
    return false;
  }
}

export function setLinkPreviewsEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(KEY, enabled ? "on" : "off");
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

export function subscribeLinkPreviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
