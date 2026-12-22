// Saving an attachment to the device: which way, under what name, and what to
// say about it. The decisions only; native-save.ts carries them out.
//
// Almost everywhere the answer is "a link": `<a download>` saves the file and
// the browser does the rest. Android's webview is the exception. wry installs
// no DownloadListener there and nothing native can read a `blob:` URL, so the
// same link does nothing at all, and the page hands the bytes to the
// `wherry-files` plugin instead.

import { displayFileName } from "./file-policy";

/**
 * - `link`: keep the anchor. The web, the desktop shell and iOS.
 * - `native`: hand the bytes to the plugin.
 * - `too-old`: Android 9 or earlier, where the plugin cannot write to a public
 *   folder without a storage permission, and the link still does nothing. A
 *   press says so rather than being silent.
 */
export type SavePath = "link" | "native" | "too-old";

/**
 * From the plugin's own answer, never a platform check. Anything but an answer
 * in the expected shape means there is no such plugin here, so the link stays:
 * a build that cannot tell must behave as it always did.
 */
export function savePath(answer: unknown): SavePath {
  if (typeof answer !== "object" || answer === null) return "link";
  const saves = (answer as Record<string, unknown>)["saves"];
  if (saves === true) return "native";
  return saves === false ? "too-old" : "link";
}

export type SaveTarget = {
  name: string;
  collection: "downloads" | "pictures";
  /** Only for a picture, and only ever one of the keys below. */
  mimeType: string | null;
};

/** Photo formats, with the extensions that already say so. SVG is left out: it
 *  is a document that can carry script, not a photo. */
const PICTURES: Readonly<Record<string, readonly string[]>> = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
  "image/avif": ["avif"],
  "image/heic": ["heic"],
  "image/heif": ["heif"],
};

/**
 * Where a file goes and what it is called.
 *
 * Both the name and the media type are the sender's words. The type decides
 * only between two folders, and is not passed on for a download: Android would
 * add that type's extension to a name that disagreed with it, so a "report.pdf"
 * labelled as a package would be saved as "report.pdf.apk".
 *
 * A picture's name is made to end in its own type, so nothing lands in the
 * gallery called "photo.apk".
 */
export function saveTarget(name: string, mediaType: string): SaveTarget {
  const safe = safeFileName(name);
  const type = mediaType.trim().toLowerCase();
  const extensions = Object.hasOwn(PICTURES, type) ? PICTURES[type] : undefined;
  if (extensions === undefined) {
    return { name: safe, collection: "downloads", mimeType: null };
  }
  const lower = safe.toLowerCase();
  const named = extensions.some((extension) => lower.endsWith(`.${extension}`));
  return {
    name: named ? safe : `${safe}.${extensions[0]}`,
    collection: "pictures",
    mimeType: type,
  };
}

/** A filename may be 255 bytes. MediaStore puts `.pending-<number>-` in front
 *  while it writes and ` (1)` behind for a duplicate, and a picture may gain an
 *  extension, so the name itself stops well short. */
const MAX_NAME_BYTES = 180;
/** Past this, what follows the last dot is not an extension worth keeping. */
const MAX_EXTENSION_BYTES = 20;

/**
 * A name that is only ever a name: no path, nothing hidden, nothing a file
 * system refuses. Duplicates are not handled here; MediaStore numbers them.
 *
 * The extension is kept as it is, "setup.apk" included. Changing it would not
 * make the file safe, and the chip already warns about one that can run.
 */
export function safeFileName(name: string): string {
  const cleaned = displayFileName(name)
    // Unpaired surrogates have no UTF-8 form; line separators push text out of
    // view as a newline would.
    .replace(/[\p{Cs}\p{Zl}\p{Zp}]/gu, "")
    // Path separators, then what FAT and Windows refuse: the file may be
    // copied to a card or a computer next.
    .replace(/[/\\:*?"<>|]/gu, "_")
    // A leading dot hides a file, and ".." is a directory. Trailing dots and
    // spaces are dropped by Windows, which can change the extension.
    .replace(/^[. ]+|[. ]+$/gu, "");
  if (cleaned.length === 0) return "attachment";
  // Device names on Windows, with or without an extension.
  const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(cleaned);
  return shorten(reserved ? `_${cleaned}` : cleaned);
}

function shorten(name: string): string {
  if (byteLength(name) <= MAX_NAME_BYTES) return name;
  const dot = name.lastIndexOf(".");
  const tail = dot > 0 ? name.slice(dot) : "";
  const extension = byteLength(tail) <= MAX_EXTENSION_BYTES ? tail : "";
  let left = MAX_NAME_BYTES - byteLength(extension);
  let stem = "";
  // By code point, so the cut never lands inside a character.
  for (const character of name.slice(0, name.length - extension.length)) {
    left -= byteLength(character);
    if (left < 0) break;
    stem += character;
  }
  return stem.replace(/[. ]+$/u, "") + extension;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type SaveStatus =
  | { state: "idle" }
  | { state: "saving" }
  | { state: "saved"; collection: SaveTarget["collection"] }
  | { state: "failed"; reason: SaveFailure };

export type SaveFailure = "too-old" | "no-space" | "failed";

/** The plugin rejects with `{ code, message }`; only a full disk is worth
 *  telling apart, because it is the one the person can do something about. */
export function saveFailure(error: unknown): SaveFailure {
  if (typeof error !== "object" || error === null) return "failed";
  return (error as Record<string, unknown>)["code"] === "no_space" ? "no-space" : "failed";
}

/** The one short line, or null for nothing to say. */
export function saveLine(status: SaveStatus): string | null {
  switch (status.state) {
    case "idle":
      return null;
    case "saving":
      return "Saving…";
    case "saved":
      return status.collection === "pictures" ? "Saved to Pictures" : "Saved to Downloads";
    case "failed":
      switch (status.reason) {
        case "too-old":
          return "Saving needs Android 10 or later.";
        case "no-space":
          return "Could not save that. This device is full.";
        case "failed":
          return "Could not save that.";
      }
  }
}
