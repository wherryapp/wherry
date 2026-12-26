// A video or audio attachment, played in the timeline. Attachment.tsx owns the
// bytes, media-kind.ts decides what plays; this draws it.
//
// Every state occupies the same space, the loading and terminal ones included,
// so that nothing moves when the bytes arrive.

import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";
import { FileChip } from "./FileChip";
import { formatBytes } from "./format";
import { DownloadIcon } from "./kit";
import { mediaFileName, soloPlayback, videoBox, type PlayableMedia } from "./media-kind";
import { useSave } from "./native-save";
import { saveLine } from "./save-file";

const solo = soloPlayback();

const UNPLAYABLE = "This device can't play it here. You can still download it.";

export function MediaPlayer({
  media,
  attachmentId,
  name,
  byteSize,
  width,
  height,
  url,
  note,
  onRetry,
}: {
  media: PlayableMedia;
  attachmentId: string;
  name: string | undefined;
  byteSize: number;
  width: number | undefined;
  height: number | undefined;
  /** An object URL once the bytes are in hand; null while loading or failed. */
  url: string | null;
  /** Says why there are no bytes. */
  note: string | undefined;
  onRetry: (() => void) | undefined;
}) {
  // The URL that would not decode rather than a flag, so a new one is tried.
  const [unplayable, setUnplayable] = useState<string | null>(null);
  const element = useRef<HTMLMediaElement | null>(null);
  const shown = mediaFileName(name, media);

  useEffect(() => {
    const player = element.current;
    if (!player) return;
    return () => {
      player.pause();
      solo.release(player);
    };
  }, [url, unplayable]);

  if (url !== null && unplayable === url) {
    return (
      <FileChip
        attachmentId={attachmentId}
        mediaType={media.type}
        name={shown}
        byteSize={byteSize}
        url={url}
        note={UNPLAYABLE}
      />
    );
  }

  const playerProps = {
    controls: true,
    // Our own control saves under the file's name, and works on Android.
    controlsList: "nodownload",
    preload: "metadata",
    "aria-label": shown,
    onPlay: (event: SyntheticEvent<HTMLMediaElement>) => solo.claim(event.currentTarget),
    onError: () => setUnplayable(url),
  } as const;

  const retry = onRetry && (
    <button
      type="button"
      onClick={onRetry}
      className="shrink-0 rounded-full bg-neutral-900/80 px-3 py-1 text-xs font-medium text-white transition hover:bg-neutral-900 motion-safe:active:scale-95 dark:bg-neutral-100/90 dark:text-neutral-900 dark:hover:bg-neutral-100"
    >
      Try again
    </button>
  );

  const save = (
    <SaveControl
      url={url}
      attachmentId={attachmentId}
      name={shown}
      mediaType={media.type}
      idle={formatBytes(byteSize)}
    />
  );

  if (media.kind === "video") {
    return (
      <div>
        {/* The box, not the element, holds the shape: a <video>'s own
            intrinsic size changes as its metadata arrives. */}
        <div style={videoBox(width, height)} className="relative max-h-80">
          {url ? (
            <Contained>
              <video
                {...playerProps}
                ref={(node) => {
                  element.current = node;
                }}
                // The fragment makes iOS paint a first frame before play.
                src={`${url}#t=0.001`}
                playsInline
                // A picture codec this device lacks can still play its sound,
                // with no error: no width is the only sign.
                onLoadedMetadata={(event) => {
                  if (event.currentTarget.videoWidth === 0) setUnplayable(url);
                }}
                className="absolute inset-0 h-full w-full rounded-lg bg-black object-contain"
              />
            </Contained>
          ) : (
            <span className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 rounded-lg bg-neutral-300/60 px-3 text-center text-xs text-neutral-700 dark:bg-neutral-700/60 dark:text-neutral-200">
              {note}
              {retry}
            </span>
          )}
        </div>
        <div className="mt-1 text-xs">{save}</div>
      </div>
    );
  }

  return (
    // A stated width, because a bubble is shrink-to-fit and `w-full` alone
    // would leave the player as narrow as the caption.
    <div className="w-80 max-w-full rounded-lg border border-neutral-300 bg-white/60 p-2 text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800/60 dark:text-neutral-100">
      <span className="mb-1 block break-all text-sm font-medium">{shown}</span>
      {url ? (
        <Contained>
          <audio
            {...playerProps}
            ref={(node) => {
              element.current = node;
            }}
            src={url}
            className="block h-10 w-full min-w-0"
          />
        </Contained>
      ) : (
        <div className="flex h-10 items-center justify-between gap-2 text-xs">
          <span>{note}</span>
          {retry}
        </div>
      )}
      <div className="mt-1 text-xs">{save}</div>
    </div>
  );
}

/**
 * Keeps a touch on a control from reaching Bubble's press handler, which only
 * knows to ignore buttons. Stopping `contextmenu` here, without preventing it,
 * is also what leaves a right-click to the browser's own menu.
 */
function Contained({ children }: { children: ReactNode }) {
  const stop = (event: SyntheticEvent): void => event.stopPropagation();
  return (
    <div className="contents" onPointerDown={stop} onPointerUp={stop} onContextMenu={stop}>
      {children}
    </div>
  );
}

/** The size, or what a save has to say, and the download itself: the same
 *  two paths FileChip takes. */
function SaveControl({
  url,
  attachmentId,
  name,
  mediaType,
  idle,
}: {
  url: string | null;
  attachmentId: string;
  name: string;
  mediaType: string;
  idle: string;
}) {
  const { path, status, save } = useSave();
  const saved = saveLine(status);
  const control = "inline-flex shrink-0 rounded p-1 hover:opacity-70";
  const icon = <DownloadIcon className="h-4 w-4" />;

  return (
    <div className="flex h-6 items-center justify-between gap-2">
      <span role={saved === null ? undefined : "status"} className="min-w-0 truncate opacity-70">
        {saved ?? idle}
      </span>
      {url && (
        <Contained>
          {path !== "link" ? (
            <button
              type="button"
              onClick={() => save(attachmentId, name, mediaType)}
              aria-label={`Download ${name}`}
              className={control}
            >
              {icon}
            </button>
          ) : (
            <a href={url} download={name} aria-label={`Download ${name}`} className={control}>
              {icon}
            </a>
          )}
        </Contained>
      )}
    </div>
  );
}
