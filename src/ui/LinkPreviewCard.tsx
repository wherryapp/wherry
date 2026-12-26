// A link preview, drawn: under a message, and above the composer while one is
// being written.
//
// The picture does not go through <Attachment>: that draws a label and a
// retry button when it has no bytes, and here the whole card is one link and
// a missing picture is just a card without one.

import { useEffect, useState } from "react";
import { downloadAttachment } from "../api/client";
import type { AttachmentRef, LinkPreview } from "../api/payload";
import { openAttachmentBytes } from "../crypto/blob";
import { store } from "../store";
import type { StoredBlob } from "../store/types";
import { ExternalLink } from "./ExternalLink";
import { IconButton, XIcon } from "./kit";
import { shownPreview } from "./link-preview";
import { linkHost } from "./links";

/** From the cache, or downloaded, opened and cached. Throws on the network. */
async function loadPicture(image: AttachmentRef): Promise<StoredBlob> {
  try {
    const cached = await store.getBlob(image.id);
    if (cached) return cached;
  } catch {
    // A cache that cannot be read is a miss.
  }
  const fetched = await downloadAttachment(image.id);
  const blob: StoredBlob =
    fetched.state === "ok"
      ? {
          state: "ok",
          mediaType: image.mediaType,
          bytes: await openAttachmentBytes(image, fetched.bytes),
        }
      : { state: fetched.state };
  try {
    await store.putBlob(image.id, blob);
  } catch {
    // It costs a download next time, not this showing.
  }
  return blob;
}

/**
 * The picture's object URL: undefined while on its way, null when there is
 * none to show. The same cache and the same rules as Attachment.tsx: the
 * plaintext is kept, a verdict from the server is kept, a network failure is
 * not.
 */
function usePicture(image: AttachmentRef): string | null | undefined {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    let made: string | null = null;
    setUrl(undefined);

    void (async () => {
      let blob: StoredBlob;
      try {
        blob = await loadPicture(image);
      } catch {
        if (!cancelled) setUrl(null);
        return;
      }
      if (cancelled) return;
      if (blob.state !== "ok") {
        setUrl(null);
        return;
      }
      made = URL.createObjectURL(new Blob([blob.bytes.slice()], { type: blob.mediaType }));
      setUrl(made);
    })();

    return () => {
      cancelled = true;
      if (made) URL.revokeObjectURL(made);
    };
    // The id names the bytes; the ref object is rebuilt on every decode.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [image.id]);

  return url;
}

function Picture({ image }: { image: AttachmentRef }) {
  const url = usePicture(image);
  if (url === null) return null;

  // The box is reserved from the ref, so the timeline does not move when the
  // bytes land. Clamped, because the numbers are the sender's.
  const ratio =
    image.width && image.height
      ? Math.min(4, Math.max(0.5, image.width / image.height))
      : 1.91;

  return (
    <span
      className="block max-h-48 w-full overflow-hidden bg-neutral-500/20"
      style={{ aspectRatio: String(ratio) }}
    >
      {url && <img src={url} alt="" className="h-full w-full object-cover" />}
    </span>
  );
}

export function LinkPreviewCard({
  preview,
  text,
  mine,
}: {
  preview: LinkPreview | undefined;
  /** What the bubble shows now, an edit included. */
  text: string;
  mine: boolean;
}) {
  const shown = shownPreview(preview, text);
  if (!shown) return null;
  const { title, description, siteName, image } = shown.preview;
  const quiet = mine ? "text-white/80" : "text-neutral-500 dark:text-neutral-400";

  return (
    // A stated width, or a picture alone would have nothing to be a
    // percentage of; `max-w-full` then holds it inside the bubble (the long
    // comment in Timeline.tsx).
    <ExternalLink
      href={shown.href}
      className={`mt-1 block w-80 max-w-full overflow-hidden rounded-lg text-left wrap-anywhere ${
        mine
          ? "bg-white/15 text-white"
          : "bg-neutral-100 text-neutral-900 dark:bg-neutral-700/60 dark:text-neutral-100"
      }`}
    >
      {image && <Picture key={image.id} image={image} />}
      <span className="block px-2 py-1.5">
        {siteName && <span className={`block truncate text-[0.6875rem] ${quiet}`}>{siteName}</span>}
        <span className="line-clamp-2 text-sm font-medium">{title}</span>
        {description && <span className="line-clamp-2 text-xs opacity-90">{description}</span>}
        {/* Never cut short: the end of a host is the part that says whose it is. */}
        <span className={`mt-0.5 block text-[0.6875rem] font-medium break-all ${quiet}`}>
          {shown.host}
        </span>
      </span>
    </ExternalLink>
  );
}

/** The card a draft is about to send, with the way to leave it off. */
export function DraftPreviewBar({
  href,
  title,
  picture,
  onRemove,
}: {
  href: string;
  title: string;
  picture: Uint8Array | null;
  onRemove: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!picture) return;
    const made = URL.createObjectURL(new Blob([picture.slice()], { type: "image/jpeg" }));
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [picture]);

  return (
    <div className="mb-2 flex items-center gap-2 rounded-md border-l-2 border-accent-400 bg-neutral-100 px-2 py-1 motion-safe:animate-fade-in dark:bg-neutral-800">
      {url && <img src={url} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />}
      <span className="min-w-0 flex-1 text-xs text-neutral-600 dark:text-neutral-300">
        <span className="block truncate font-medium">{title}</span>
        <span className="block break-all">{linkHost(href)}</span>
      </span>
      <IconButton label="Remove link preview" onClick={onRemove} className="shrink-0">
        <XIcon className="h-4 w-4" />
      </IconButton>
    </div>
  );
}
