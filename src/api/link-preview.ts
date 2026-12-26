// The interface to the shell's link-preview fetch (src-tauri/src/link_preview.rs).
//
// A browser cannot read another site's page (CORS), so previews are made only
// inside a Tauri shell; every client draws them. Nothing here logs: a URL is
// message content.

import { decodeBase64 } from "./base64";
import { isTauriShell } from "./shell";

export type FetchedPreview = {
  title: string;
  description?: string;
  siteName?: string;
  image?: { mediaType: string; bytes: Uint8Array };
};

const COMMAND = "link_preview_fetch";

async function invoke<T>(url: string): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(COMMAND, { url });
}

let probe: Promise<boolean> | null = null;

/**
 * False in a browser, and in an installed shell from before the command
 * existed. Asked with an empty address: a shell that has the command answers
 * "bad-url", one without it answers that there is no such command.
 */
export function linkPreviewSupported(): Promise<boolean> {
  if (!isTauriShell()) return Promise.resolve(false);
  probe ??= invoke("").then(
    () => true,
    (error: unknown) => error === "bad-url",
  );
  return probe;
}

/** Null for anything that did not produce a preview; there is nothing to say. */
export async function fetchLinkPreview(url: string): Promise<FetchedPreview | null> {
  try {
    const found = await invoke<{
      title: string;
      description?: string;
      siteName?: string;
      image?: { mediaType: string; data: string };
    }>(url);
    const { image, ...text } = found;
    return {
      ...text,
      ...(image
        ? { image: { mediaType: image.mediaType, bytes: decodeBase64(image.data) } }
        : {}),
    };
  } catch {
    return null;
  }
}
