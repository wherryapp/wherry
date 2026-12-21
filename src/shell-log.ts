// The desktop shell's release log, from the page's side: whether Settings
// shows the export control, the two commands behind it, and the words.
//
// The log itself is the shell's (src-tauri/src/shell_log.rs): written by the
// installed desktop app, redacted line by line, capped at a few megabytes.
// The page never writes to it -- there is deliberately no channel for page
// text (shell_log.rs says why) -- it only asks the shell to export it or to
// empty it. The phones' shells write no release log, so the control is
// desktop-only; a web build has no shell at all.

import type { Shell } from "./api/shell";

/** The one sentence under the control: what the file holds and what it does not. */
export const SHELL_LOG_SENTENCE =
  "Saves the desktop app's own log of calls, devices and errors to a file you can send when something goes wrong. It holds no messages, contacts or conversation ids, and lists your audio and camera devices by model.";

/**
 * Shown only in a desktop shell: the bundle says it is the desktop build and
 * the process is a Tauri one. Both, so a desktop bundle opened in a browser
 * (a dev server) and a phone shell both answer false.
 */
export function shellLogShown(shell: Shell, tauri: boolean): boolean {
  return shell === "desktop" && tauri;
}

/** `diagnostics_export`'s answer (shell_log.rs's `Exported`). */
export interface ShellLogExport {
  fileName: string;
  folder: "downloads" | "desktop" | "logs";
  files: number;
  revealed: boolean;
}

const FOLDER_WORDS: Record<ShellLogExport["folder"], string> = {
  downloads: "Downloads",
  desktop: "the Desktop",
  logs: "the app's log folder",
};

/** The line Settings shows after an export. */
export function exportMessage(result: ShellLogExport): string {
  const where = `Saved ${result.fileName} to ${FOLDER_WORDS[result.folder] ?? "your files"}.`;
  if (result.files === 0) {
    return `${where} Nothing has been logged yet, so it holds only the app's version.`;
  }
  return result.revealed ? where : `${where} Open that folder to find it.`;
}

/** The line Settings shows after a failed export or clear. */
export function failureMessage(action: "export" | "clear", error: unknown): string {
  const verb = action === "export" ? "export" : "clear";
  const detail = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  // An older shell has no such command; say so rather than show Tauri's text.
  if (/not found|unknown command/i.test(detail)) {
    return `This version of the app cannot ${verb} its log. Update the app and try again.`;
  }
  return detail ? `Could not ${verb} the log: ${detail}` : `Could not ${verb} the log.`;
}

async function invoke<T>(command: string): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(command);
}

export function exportShellLog(): Promise<ShellLogExport> {
  return invoke<ShellLogExport>("diagnostics_export");
}

/** Answers how many files were emptied or removed. */
export function clearShellLog(): Promise<number> {
  return invoke<number>("diagnostics_clear");
}
