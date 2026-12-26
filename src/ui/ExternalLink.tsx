// A link to somewhere that is not this app.
//
// In a browser it is an ordinary anchor to a new tab, with no opener and no
// referrer. In a Tauri shell an anchor would navigate the app's own webview
// away, so the press is cancelled and the address goes to the system browser.
// An `<a>` in both, so it reads, focuses and copies as a link.

import type { ReactNode } from "react";
import { isTauriShell, openExternal } from "../api/shell";

export function ExternalLink({
  href,
  className,
  children,
  label,
}: {
  /** From `links.ts`'s safeHref, never a raw string out of a message. */
  href: string;
  className?: string;
  children: ReactNode;
  label?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className={className}
      onClick={(event) => {
        if (!isTauriShell()) return;
        event.preventDefault();
        openExternal(href).catch((error: unknown) => {
          console.warn("could not open a link in the system browser", error);
        });
      }}
    >
      {children}
    </a>
  );
}
