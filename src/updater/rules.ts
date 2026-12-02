// The decisions behind desktop auto-update, kept pure so they are tested
// without a shell. The mechanism is Tauri's updater plugin (registered in
// src-tauri/src/lib.rs); index.ts drives it; docs/desktop-updates.md is the
// whole story, including the signing key and the release side.
//
// The shape, and why:
//
// - Check soon after launch, then every few hours. A friend's app is often
//   left running for days, so a launch-only check would leave it on an old
//   build for exactly as long as the app is most used.
// - Download in the background, install only on the person's word. On
//   Windows the installer exits the app the moment it runs, so an install
//   that is not asked for is a window vanishing mid-sentence.
// - Never install during a call. A restart drops the call for everyone else
//   in it, and the person may not connect the dropped call to the button.

/** First check after the page starts: long enough not to compete with the first sync. */
export const FIRST_CHECK_DELAY_MS = 60_000;

/** Between checks while nothing is waiting. */
export const CHECK_INTERVAL_MS = 6 * 60 * 60_000;

/** After a failed check or download: the network, GitHub, or a bad manifest. */
export const RETRY_AFTER_FAILURE_MS = 30 * 60_000;

/**
 * The server's "a newer build exists" signal (the sync engine's `/health`
 * comparison) asks for an early check, but no more often than this, so a
 * deploy that is not a release does not turn into a check per health poll.
 */
export const NUDGE_MIN_GAP_MS = 10 * 60_000;

export type UpdaterPhase =
  /** Not a desktop shell, or not started yet. */
  | { kind: "off" }
  /** Waiting for the next check, or checking. Nothing to show. */
  | { kind: "idle" }
  | { kind: "downloading"; version: string }
  /** Downloaded and verified; waiting for the person to restart. */
  | { kind: "ready"; version: string }
  | { kind: "installing"; version: string }
  /** The install itself failed. The banner falls back to the release page. */
  | { kind: "install-failed"; version: string };

export type CheckOutcome = "none" | "found" | "failed";

/** When to check next, from what the last check did. `null` stops checking. */
export function nextCheckDelay(outcome: CheckOutcome): number | null {
  switch (outcome) {
    case "none":
      return CHECK_INTERVAL_MS;
    case "failed":
      return RETRY_AFTER_FAILURE_MS;
    case "found":
      // A downloaded update waits for a restart; checking again would only
      // find the same version, or a newer one the restart will find anyway.
      return null;
  }
}

/** Whether a nudge from the server's version signal may start a check now. */
export function nudgeAllowed(
  phase: UpdaterPhase,
  lastCheckAt: number | null,
  checking: boolean,
  now: number,
): boolean {
  if (phase.kind !== "idle" || checking) return false;
  return lastCheckAt === null || now - lastCheckAt >= NUDGE_MIN_GAP_MS;
}

/**
 * The voice session's phases (voice/session.ts's `VoicePhase`), narrowed to
 * the one question asked here. "elsewhere" is a call in another window of
 * this browser profile, which a restart of this app does not touch, but the
 * desktop shell is single-instance and has no such window, so it is
 * treated like any other non-idle phase: when in doubt, do not restart.
 */
export function mayRestartNow(voicePhase: string): boolean {
  return voicePhase === "idle";
}

export type UpdateBannerView =
  | { kind: "none" }
  | { kind: "ready"; version: string; canRestart: boolean }
  | { kind: "installing"; version: string }
  | { kind: "install-failed"; version: string };

/** What the update banner shows for the updater's part. */
export function updaterBanner(phase: UpdaterPhase, voicePhase: string): UpdateBannerView {
  switch (phase.kind) {
    case "ready":
      return { kind: "ready", version: phase.version, canRestart: mayRestartNow(voicePhase) };
    case "installing":
      return { kind: "installing", version: phase.version };
    case "install-failed":
      return { kind: "install-failed", version: phase.version };
    default:
      return { kind: "none" };
  }
}
