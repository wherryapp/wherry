import assert from "node:assert/strict";
import { test } from "node:test";

import { SHELL_LOG_SENTENCE, exportMessage, failureMessage, shellLogShown } from "./shell-log";

test("the control is shown in the desktop shell only", () => {
  assert.equal(shellLogShown("desktop", true), true);
  // A desktop bundle served to a browser, a phone shell, the web.
  assert.equal(shellLogShown("desktop", false), false);
  assert.equal(shellLogShown("ios", true), false);
  assert.equal(shellLogShown("android", true), false);
  assert.equal(shellLogShown("web", false), false);
  assert.equal(shellLogShown("web", true), false);
});

test("an export names the file and where it went", () => {
  assert.equal(
    exportMessage({ fileName: "Wherry-diagnostics-2026-12-19-101112.txt", folder: "downloads", files: 2, revealed: true }),
    "Saved Wherry-diagnostics-2026-12-19-101112.txt to Downloads.",
  );
  assert.equal(
    exportMessage({ fileName: "x.txt", folder: "desktop", files: 1, revealed: false }),
    "Saved x.txt to the Desktop. Open that folder to find it.",
  );
  assert.match(
    exportMessage({ fileName: "x.txt", folder: "logs", files: 0, revealed: true }),
    /the app's log folder\. Nothing has been logged yet/,
  );
});

test("a failure from an older shell says to update, others carry the reason", () => {
  assert.match(failureMessage("export", "command diagnostics_export not found"), /Update the app/);
  assert.equal(failureMessage("clear", new Error("permission denied")), "Could not clear the log: permission denied");
  assert.equal(failureMessage("export", undefined), "Could not export the log.");
});

test("the sentence says what is in the file and what is not", () => {
  assert.match(SHELL_LOG_SENTENCE, /calls, devices and errors/);
  assert.match(SHELL_LOG_SENTENCE, /no messages, contacts or conversation ids/);
  // Labels can carry a name no rule recognises, so the file does not claim none.
  assert.match(SHELL_LOG_SENTENCE, /lists your audio and camera devices by model/);
});
