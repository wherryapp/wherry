// Light, dark, or whatever the system says, on this device.
//
// The choice is one attribute on <html>: `data-theme="light"` or `"dark"`,
// and no attribute at all for System. index.css's `dark:` variant reads it,
// falling back to prefers-color-scheme when it is absent, so System is CSS
// alone -- it follows the OS live with nothing here listening, and a page
// whose JavaScript has not run yet already has the right colours.
//
// Nothing here ever reads the media query. That matters on the desktop,
// where forcing the native window's theme (below) also changes what
// prefers-color-scheme reports inside the webview: a choice derived from the
// media query would feed back into itself.
//
// Device-local for the same reason as the text size (ui/text-scale.ts): it
// is a fact about this screen and these eyes, and it has to be on the
// document before the first paint. public/theme-boot.js does that first
// application, and is a hand-written copy of the reading and applying here
// (theme.test.ts runs it against this file).

import { isTauriShell, SHELL } from "../api/shell";

export const THEME_CHOICES = ["system", "light", "dark"] as const;

export type ThemeChoice = (typeof THEME_CHOICES)[number];
export type Scheme = "light" | "dark";

export const THEME_LABELS: Record<ThemeChoice, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

export const THEME_KEY = "messenger.theme";

/** The browser and status bar chrome for each scheme. index.html's two
 *  theme-color metas start with these. */
export const THEME_COLORS: Record<Scheme, string> = {
  light: "#ffffff",
  dark: "#111111",
};

/** Anything unrecognised -- nothing stored, a hand-edited key, a value from
 *  a later build -- is System, which is what the app did before this. */
export function parseChoice(value: unknown): ThemeChoice {
  return value === "light" || value === "dark" ? value : "system";
}

/** The colour for the theme-color meta whose media query names `scheme`. A
 *  forced choice gives both metas the same colour, so it does not matter
 *  which one the browser picks. */
export function metaColor(choice: ThemeChoice, scheme: Scheme): string {
  return THEME_COLORS[choice === "system" ? scheme : choice];
}

/**
 * What to tell the native window, or null to leave it alone.
 *
 * System is left alone unless this page had forced a theme: an app nobody
 * has touched the setting in makes no native call at all, and on Linux that
 * is not only tidiness -- tao implements "follow the system" there as
 * "do not prefer dark".
 */
export function nativeThemeRequest(
  choice: ThemeChoice,
  forced: boolean,
): { theme: Scheme | null } | null {
  if (choice !== "system") return { theme: choice };
  return forced ? { theme: null } : null;
}

export function storedTheme(): ThemeChoice {
  try {
    return parseChoice(window.localStorage.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

function applyToDocument(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const scheme = meta.getAttribute("media")?.includes("dark") ? "dark" : "light";
    meta.setAttribute("content", metaColor(choice, scheme));
  }
}

let nativeForced = false;
// Tauri IPC does not keep two commands in order, so each waits for the last.
let nativeQueue: Promise<void> = Promise.resolve();

// The title bar on the desktop shell, which otherwise follows the OS and
// sits dark above a Light app. Feature-detected the way page-scheduling.ts
// does it, so a `tauri dev` shell (SHELL "web") counts. The phones are left
// out: Tauri's setTheme does nothing on iOS or Android.
function applyToWindow(choice: ThemeChoice): void {
  if (!isTauriShell() || SHELL === "ios" || SHELL === "android") return;
  const request = nativeThemeRequest(choice, nativeForced);
  if (!request) return;
  nativeForced = request.theme !== null;
  nativeQueue = nativeQueue.then(async () => {
    try {
      const { setTheme } = await import("@tauri-apps/api/app");
      await setTheme(request.theme);
    } catch (error) {
      console.warn("setTheme refused", error);
    }
  });
}

// Held here as well as in storage, so the control still shows the choice
// where storage cannot be written.
let current: ThemeChoice = "system";
const listeners = new Set<() => void>();

function show(choice: ThemeChoice): void {
  current = choice;
  applyToDocument(choice);
  applyToWindow(choice);
  for (const listener of listeners) listener();
}

export function currentTheme(): ThemeChoice {
  return current;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The control in Settings: apply now, remember if storage allows. */
export function chooseTheme(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Still applies until the next reload.
  }
  show(choice);
}

/** The startup call. Also follows a change made in another tab. */
export function startTheme(): void {
  show(storedTheme());
  window.addEventListener("storage", (event) => {
    // A null key is another tab clearing storage altogether.
    if (event.key !== THEME_KEY && event.key !== null) return;
    show(storedTheme());
  });
}
