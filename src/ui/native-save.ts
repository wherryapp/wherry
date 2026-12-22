// Saving through the `wherry-files` plugin (client/src-tauri/plugins/), the
// path save-file.ts's `savePath` picks on Android and nowhere else. The web
// bundle never gets as far as importing Tauri's API.

import { useEffect, useRef, useState } from "react";
import { encodeBase64 } from "../api/base64";
import { isTauriShell } from "../api/shell";
import { store } from "../store";
import {
  saveFailure,
  savePath,
  saveTarget,
  type SavePath,
  type SaveStatus,
  type SaveTarget,
} from "./save-file";

export type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * How much of the file crosses at once. Android's IPC takes a JSON string, so
 * every piece is base64 text that this thread builds and the native side
 * parses; a whole file in one string stops the page while that happens.
 */
export const PIECE_BYTES = 512 * 1024;

/**
 * Hands `bytes` over piece by piece. Each piece is waited for: that keeps them
 * in order (Tauri's IPC does not) and lets the page draw in between. Anything
 * that fails deletes what was written, and is thrown on.
 */
export async function saveInPieces(
  invoke: Invoke,
  bytes: Uint8Array,
  target: SaveTarget,
): Promise<void> {
  const begun = await invoke("begin", { ...target });
  const id = (begun as { id?: unknown } | null)?.id;
  if (typeof id !== "number") throw new Error("the save did not start");
  try {
    for (let offset = 0; offset < bytes.length; offset += PIECE_BYTES) {
      const piece = bytes.subarray(offset, offset + PIECE_BYTES);
      await invoke("append", { id, offset, data: encodeBase64(piece) });
    }
    await invoke("finish", { id, size: bytes.length });
  } catch (error) {
    await invoke("abandon", { id }).catch(() => {});
    throw error;
  }
}

/**
 * The bytes from this device's store, as PhotoViewer reads them, and not from
 * the Blob already on screen: reading a large Blob makes Android's webview
 * write it out to its own `blob_storage` folder, which left a decrypted copy
 * there until the app next started (20 MB, seen on the emulator).
 */
async function storedBytes(attachmentId: string): Promise<Uint8Array> {
  const blob = await store.getBlob(attachmentId);
  if (blob?.state !== "ok") throw new Error("the bytes are not on this device");
  return blob.bytes;
}

const invokePlugin: Invoke = async (command, args) => {
  const core = await import("@tauri-apps/api/core");
  return core.invoke(`plugin:wherry-files|${command}`, args);
};

/**
 * Asked once, as the page loads rather than when a control first draws: the
 * plugin takes the question as "a new page is here" and deletes what an earlier
 * one left half written, which should not wait for somebody to open a chat with
 * a file in it. A refusal is a shell without the plugin (desktop, iOS), where
 * the link works.
 */
const answered: Promise<SavePath> = isTauriShell()
  ? invokePlugin("capabilities", {}).then(savePath, () => "link" as const)
  : Promise.resolve("link" as const);

/**
 * What a save control needs. `path` starts as `link` and changes at most once,
 * so a control draws an anchor until told otherwise.
 *
 * A save outlives the control that started it: scrolling away or leaving the
 * chat does not stop it, and only the line about it goes unsaid.
 */
export function useSave(): {
  path: SavePath;
  status: SaveStatus;
  save: (attachmentId: string, name: string, mediaType: string) => void;
} {
  const [path, setPath] = useState<SavePath>("link");
  const [status, setStatus] = useState<SaveStatus>({ state: "idle" });
  // A ref, so a second tap before the first one's render is still refused.
  const saving = useRef(false);

  useEffect(() => {
    let gone = false;
    void answered.then((answer) => {
      if (!gone) setPath(answer);
    });
    return () => {
      gone = true;
    };
  }, []);

  const save = (attachmentId: string, name: string, mediaType: string): void => {
    if (path === "too-old") {
      setStatus({ state: "failed", reason: "too-old" });
      return;
    }
    if (saving.current) return;
    saving.current = true;
    setStatus({ state: "saving" });
    const target = saveTarget(name, mediaType);
    void storedBytes(attachmentId)
      .then((bytes) => saveInPieces(invokePlugin, bytes, target))
      .then(
        () => setStatus({ state: "saved", collection: target.collection }),
        (error: unknown) => setStatus({ state: "failed", reason: saveFailure(error) }),
      )
      .finally(() => {
        saving.current = false;
      });
  };

  return { path, status, save };
}
