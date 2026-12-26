// The preview of the message being written: when to fetch, what to show, and
// what goes in the payload. One per composer, so per conversation.

import { useEffect, useState, useSyncExternalStore } from "react";
import { fetchLinkPreview, linkPreviewSupported } from "../api/link-preview";
import { toLinkPreview, type LinkPreview } from "../api/payload";
import {
  PREVIEW_DELAY_MS,
  PREVIEW_IMAGE_EDGE,
  linkPreviewsEnabled,
  previewTarget,
  subscribeLinkPreviews,
} from "./link-preview";
import { prepareForUpload, type PreparedFile } from "./media";

export type DraftPreview = {
  /** Everything but the picture, which is uploaded at send. */
  preview: LinkPreview;
  picture: PreparedFile | null;
};

export function useLinkPreviewSupported(): boolean {
  const [supported, setSupported] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void linkPreviewSupported().then((answer) => {
      if (!cancelled) setSupported(answer);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return supported;
}

/** Re-encoded like any photo, which also drops whatever rode in its metadata. */
async function preparePicture(image: {
  mediaType: string;
  bytes: Uint8Array;
}): Promise<PreparedFile | null> {
  // prepareForUpload leaves a GIF animated at its full size; a preview wants
  // the small still, and the decoder goes by the bytes, not the label.
  const type = image.mediaType === "image/gif" ? "image/png" : image.mediaType;
  const file = new File([image.bytes.slice()], "preview", { type });
  const prepared = await prepareForUpload(file, Number.MAX_SAFE_INTEGER, PREVIEW_IMAGE_EDGE);
  // Anything but a JPEG means this browser could not read it.
  if ("kind" in prepared || prepared.mediaType !== "image/jpeg") return null;
  return prepared;
}

export function useDraftPreview(
  text: string,
  editing: boolean,
): {
  draft: DraftPreview | null;
  remove: () => void;
  /** After a send: the next draft starts with nothing removed. */
  reset: () => void;
} {
  const supported = useLinkPreviewSupported();
  const enabled = useSyncExternalStore(subscribeLinkPreviews, linkPreviewsEnabled, () => false);
  const [found, setFound] = useState<DraftPreview | null>(null);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());

  const target = supported && enabled && !editing ? previewTarget(text) : null;
  const wanted = target !== null && !removed.has(target) ? target : null;

  useEffect(() => {
    if (wanted === null) return;
    // Set by the cleanup, so an answer for a link that has since changed or
    // gone is ignored.
    let stale = false;
    const timer = setTimeout(() => {
      void (async () => {
        const fetched = await fetchLinkPreview(wanted);
        if (stale || !fetched) return;
        const picture = fetched.image ? await preparePicture(fetched.image) : null;
        const preview = toLinkPreview({
          url: wanted,
          title: fetched.title,
          description: fetched.description,
          siteName: fetched.siteName,
        });
        if (!stale && preview) setFound({ preview, picture });
      })();
    }, PREVIEW_DELAY_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [wanted]);

  return {
    // Matched at read time, so a preview never outlasts its link.
    draft: found !== null && found.preview.url === wanted ? found : null,
    remove: () => {
      if (wanted !== null) setRemoved((current) => new Set(current).add(wanted));
    },
    reset: () => {
      setFound(null);
      setRemoved(new Set());
    },
  };
}
