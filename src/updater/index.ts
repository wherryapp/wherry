// Desktop auto-update: the controller over Tauri's updater plugin. The
// decisions are rules.ts's; docs/desktop-updates.md is the whole story.
//
// Started from main.tsx only in the desktop bundle inside a Tauri process.
// The plugin packages are imported dynamically so the web and phone bundles
// never load them (the phones have no updater: a store is their update path).
//
// What it does: check, download in the background (the plugin verifies the
// signature against the public key baked into tauri.conf.json, and refuses
// the update otherwise), then hold the verified download until the person
// presses Restart in the update banner. Failures are quiet and retried; the
// banner's older path (a link to the release page, driven by the server's
// version signal) stays as the fallback for every failure.

import { useSyncExternalStore } from "react";
import { nextCheckDelay, nudgeAllowed, FIRST_CHECK_DELAY_MS, type UpdaterPhase } from "./rules";

type Update = import("@tauri-apps/plugin-updater").Update;

let phase: UpdaterPhase = { kind: "off" };
let pending: Update | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let checking = false;
let lastCheckAt: number | null = null;
const listeners = new Set<() => void>();

function setPhase(next: UpdaterPhase): void {
  phase = next;
  for (const listener of listeners) listener();
}

function schedule(delay: number | null): void {
  if (timer !== null) clearTimeout(timer);
  timer = delay === null ? null : setTimeout(() => void runCheck(), delay);
}

async function runCheck(): Promise<void> {
  if (checking || phase.kind !== "idle") return;
  checking = true;
  lastCheckAt = Date.now();
  let outcome: "none" | "found" | "failed" = "failed";
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check();
    if (!update) {
      outcome = "none";
    } else {
      setPhase({ kind: "downloading", version: update.version });
      await update.download();
      pending = update;
      setPhase({ kind: "ready", version: update.version });
      outcome = "found";
    }
  } catch (error) {
    // The network, GitHub, a manifest that does not parse, or a signature
    // that does not verify. None of them is the person's to act on; the
    // release page link stays available through the server's version signal.
    console.warn("[updater] check failed", error);
    // `getPhase()`, not `phase`: TypeScript keeps the narrowing from the guard
    // above across the awaits, which setPhase has since changed.
    if (getPhase().kind === "downloading") setPhase({ kind: "idle" });
  } finally {
    checking = false;
    schedule(nextCheckDelay(outcome));
  }
}

/** Starts the check schedule. Idempotent. */
export function startUpdater(): void {
  if (phase.kind !== "off") return;
  setPhase({ kind: "idle" });
  schedule(FIRST_CHECK_DELAY_MS);
}

/**
 * The server says a newer build exists (the sync engine's `/health`
 * comparison): check now rather than at the next interval, within
 * rules.ts's spacing.
 */
export function nudgeUpdater(): void {
  if (!nudgeAllowed(phase, lastCheckAt, checking, Date.now())) return;
  schedule(0);
}

/**
 * Installs the downloaded update and restarts into it. The caller (the
 * banner) has already asked rules.ts whether a restart is allowed now.
 *
 * On Windows the installer exits this process as soon as it runs and
 * relaunches the app itself, so `relaunch` is never reached there; on macOS
 * and Linux the install replaces the bundle in place and `relaunch` starts it.
 */
export async function restartToUpdate(): Promise<void> {
  const update = pending;
  if (!update || phase.kind !== "ready") return;
  const version = phase.version;
  setPhase({ kind: "installing", version });
  try {
    await update.install();
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  } catch (error) {
    console.warn("[updater] install failed", error);
    setPhase({ kind: "install-failed", version });
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getPhase(): UpdaterPhase {
  return phase;
}

/** The updater's phase, re-rendered on every change. */
export function useUpdater(): UpdaterPhase {
  return useSyncExternalStore(subscribe, getPhase, getPhase);
}
