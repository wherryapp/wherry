// Which attachments play in the timeline, and the few decisions around playing
// them. Pure: MediaPlayer.tsx carries them out.

import { displayFileName, fileExtension, isExecutable } from "./file-policy";

export type PlayableMedia = {
  kind: "video" | "audio";
  /** The type from the list below, which is what a Blob is built with. */
  type: string;
  /** What to call a download when the sender gave no name. */
  extension: string;
};

/**
 * An allowlist, never a `video/*` prefix: the type is the sender's word, and
 * only these are handed to a media element. Each maps to the extension a
 * nameless download gets.
 */
const PLAYABLE: Readonly<Record<string, string>> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "weba",
  "audio/flac": "flac",
};

/** For a sender whose browser had no type for the file. The same list, read
 *  from the other end; `.webm` is taken to be a video. */
const BY_EXTENSION: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  weba: "audio/webm",
  flac: "audio/flac",
};

/**
 * Whether this attachment plays, and as what. Null keeps it a file chip.
 *
 * The extension is consulted only when the type says nothing at all: a file
 * that claims to be a PDF is not turned into a video by its name. A name the
 * OS would run stays a chip whatever its type, because the chip is what
 * carries the warning.
 */
export function playableMedia(mediaType: string, name: string): PlayableMedia | null {
  if (isExecutable(name)) return null;

  let type = (mediaType.split(";")[0] ?? "").trim().toLowerCase();
  if (type === "" || type === "application/octet-stream") {
    const extension = fileExtension(name);
    if (extension === null || !Object.hasOwn(BY_EXTENSION, extension)) return null;
    type = BY_EXTENSION[extension] ?? "";
  }

  // hasOwn, or a type of "constructor" would be found on the prototype.
  if (!Object.hasOwn(PLAYABLE, type)) return null;
  return {
    kind: type.startsWith("video/") ? "video" : "audio",
    type,
    extension: PLAYABLE[type] ?? "",
  };
}

/** The name a download is saved under. */
export function mediaFileName(name: string | undefined, media: PlayableMedia): string {
  return displayFileName(name ?? "") || `${media.kind}.${media.extension}`;
}

/** Beyond these, the picture is letterboxed: the native controls need a box
 *  that is neither a sliver nor a strip. */
const MIN_RATIO = 0.5;
const MAX_RATIO = 2.5;

export type VideoBox = { aspectRatio: string; width: string; maxWidth: "100%" };

/**
 * The box a video occupies before and after its bytes arrive, so that the
 * timeline does not move. The same arithmetic as a photo's (Attachment.tsx,
 * where the reasons are): a stated width, `20rem` as the height cap, and
 * `max-width` on its own. Unlike a photo it has a floor, for the controls.
 *
 * The dimensions are the sender's and either may be missing or nonsense; then
 * it is a fixed 16:9 box.
 */
export function videoBox(width: number | undefined, height: number | undefined): VideoBox {
  const known = isLength(width) && isLength(height);
  const ratio = known ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, width / height)) : 16 / 9;
  return {
    aspectRatio: String(ratio),
    width: known ? `max(12rem, min(${width}px, calc(20rem * ${ratio})))` : "20rem",
    maxWidth: "100%",
  };
}

function isLength(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

export type Pausable = { pause(): void };

/**
 * One player at a time. Every player claims as it starts and the one before it
 * is paused. Only claimants are touched, never the page's other media
 * elements: a call's audio is one of those.
 */
export function soloPlayback(): {
  claim(next: Pausable): void;
  release(gone: Pausable): void;
} {
  let current: Pausable | null = null;
  return {
    claim(next) {
      const previous = current;
      current = next;
      if (previous !== null && previous !== next) previous.pause();
    },
    release(gone) {
      if (current === gone) current = null;
    },
  };
}
