// Settings → App log: export or empty the desktop shell's release log
// (src/shell-log.ts; src-tauri/src/shell_log.rs). Desktop shell only.

import { useState } from "react";
import { SHELL, isTauriShell } from "../api/shell";
import {
  SHELL_LOG_SENTENCE,
  clearShellLog,
  exportMessage,
  exportShellLog,
  failureMessage,
  shellLogShown,
} from "../shell-log";
import { Button, ErrorText, Note, PanelSection } from "./kit";

export function ShellLogSection() {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!shellLogShown(SHELL, isTauriShell())) return null;

  const run = (action: "export" | "clear") => {
    setBusy(true);
    setNote(null);
    setError(null);
    const work =
      action === "export"
        ? exportShellLog().then(exportMessage)
        : clearShellLog().then(() => "The app log is empty.");
    void work
      .then(setNote)
      .catch((e: unknown) => setError(failureMessage(action, e)))
      .finally(() => setBusy(false));
  };

  return (
    <PanelSection title="App log" description={SHELL_LOG_SENTENCE}>
      <div className="flex gap-2">
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => run("export")}>
          Export diagnostics
        </Button>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => run("clear")}>
          Clear
        </Button>
      </div>
      {note && <Note className="mt-2">{note}</Note>}
      {error && <ErrorText className="mt-2">{error}</ErrorText>}
    </PanelSection>
  );
}
