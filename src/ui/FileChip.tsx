// An attachment in the timeline that is neither shown nor played, or that
// turned out not to be playable here.
//
// Purely presentational: Attachment.tsx owns the download, the decryption and
// the cache, and hands the result here. That split is deliberate -- the
// loading logic is identical for a photo and a PDF, and only the last step
// differs, so duplicating the fetch to render a different box would be the
// expensive way to change one line.
//
// The rule this file exists to keep: an attachment is DATA, never something
// the app runs or renders as markup. A photo gets an `<img>` because an
// `<img>` cannot execute, and the listed video and audio types get a `<video>`
// or `<audio>` on a blob URL for the same reason (MediaPlayer.tsx): the bytes
// go to a decoder, nothing in them is read as a document or a script, and a
// file that is not what it claims just fails to decode. Everything else gets a
// download link and nothing more. No preview iframe, no PDF viewer, no
// `srcdoc` -- each of those hands bytes the server has never seen (and cannot
// inspect, by design) to an interpreter inside the app's own origin.

import { DownloadIcon, FileIcon } from "./kit";
import { displayFileName, isExecutable } from "./file-policy";
import { formatBytes } from "./format";
import { useSave } from "./native-save";
import { saveLine } from "./save-file";

export function FileChip({
  /** Which bytes to save, and the sender's word for what they are; for
   *  Android only (native-save.ts). */
  attachmentId,
  mediaType,
  name,
  byteSize,
  /** An object URL once the bytes are in hand; null while loading or failed. */
  url,
  /** Shown instead of the size when the bytes are not available. */
  note,
  /**
   * Present only when asking again could produce a different answer, which
   * is the `failed` state and nothing else -- see Attachment.tsx. Absent for
   * the terminal states on purpose: a Retry that cannot succeed is worse
   * than no Retry.
   */
  onRetry,
}: {
  attachmentId: string;
  mediaType: string;
  name: string;
  byteSize: number;
  url: string | null;
  note?: string | undefined;
  onRetry?: (() => void) | undefined;
}) {
  // The name is the sender's filesystem text, so it is sanitised rather than
  // trusted -- a right-to-left override in it would otherwise make the
  // extension shown differ from the extension the OS acts on.
  const shown = displayFileName(name) || "Attachment";
  const dangerous = isExecutable(name);
  const { path, status, save } = useSave();
  const saved = saveLine(status);

  const body = (
    <>
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-neutral-200 text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300">
        <FileIcon />
      </span>
      <span className="min-w-0 flex-1">
        {/* break-all rather than truncate: a filename's distinguishing part is
            as often at the end ("...-final-v3.pdf") as the start, and the
            timeline already wraps long words this way. */}
        <span className="block break-all text-sm font-medium">{shown}</span>
        <span
          role={saved === null ? undefined : "status"}
          className="block text-xs text-neutral-500 dark:text-neutral-400"
        >
          {saved ?? note ?? formatBytes(byteSize)}
        </span>
      </span>
      {url && (
        <span className="shrink-0 text-neutral-500 dark:text-neutral-400">
          <DownloadIcon />
        </span>
      )}
    </>
  );

  const shell =
    "flex w-full max-w-xs items-center gap-3 rounded-lg border border-neutral-300 bg-white/60 p-2 text-left text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800/60 dark:text-neutral-100";

  return (
    <span className="block">
      {url && path !== "link" ? (
        // Android, where the anchor below does nothing (save-file.ts).
        <button
          type="button"
          onClick={() => save(attachmentId, shown, mediaType)}
          className={`${shell} hover:bg-neutral-100 dark:hover:bg-neutral-800`}
        >
          {body}
        </button>
      ) : url ? (
        // An anchor, not a button calling into script. The browser performs
        // the save itself, which is one fewer layer that can be broken -- the
        // same reasoning as the update banner's escape hatch, and it is what
        // makes `download` name the file rather than the object URL's uuid.
        <a href={url} download={shown} className={`${shell} hover:bg-neutral-100 dark:hover:bg-neutral-800`}>
          {body}
        </a>
      ) : (
        <span className={shell}>
          {body}
          {onRetry && (
            // Outside `body`, deliberately: when the file *is* available
            // `body` renders inside an <a>, and a <button> nested in an
            // anchor is invalid markup that browsers reparent. There is
            // never a retry and a download at the same time, so the two
            // branches simply do not share this control.
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 rounded-full bg-neutral-900/80 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-neutral-900 motion-safe:active:scale-95 dark:bg-neutral-100/90 dark:text-neutral-900 dark:hover:bg-neutral-100"
            >
              Try again
            </button>
          )}
        </span>
      )}

      {dangerous && (
        // Deliberately not conditional on the operator's policy. Somebody's
        // instance permitting a file type is a decision about what may be
        // carried, not a decision that a recipient should be handed one with
        // no indication of what it is -- and the sender's instance is not
        // necessarily this one. See file-policy.ts's isExecutable.
        <span className="mt-1 block max-w-xs text-xs text-amber-700 dark:text-amber-400">
          This file type can run programs on your device. Only open it if you
          trust who sent it.
        </span>
      )}
    </span>
  );
}
