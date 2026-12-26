// Putting a message's text on the clipboard.
//
// iOS allows a clipboard write only from inside the user's own gesture, so
// nothing here may await before the write starts: call this directly from the
// click handler.

export interface CopyTargets {
  /** `navigator.clipboard`, where there is one. */
  clipboard: { writeText(text: string): Promise<void> } | undefined;
  /** The old way: true when the browser says it copied. */
  fallback: (text: string) => boolean;
}

/** Whether the text reached the clipboard. Never rejects. */
export function writeClipboard(
  text: string,
  targets: CopyTargets,
): Promise<boolean> {
  const fallback = (): boolean => {
    try {
      return targets.fallback(text);
    } catch {
      return false;
    }
  };
  if (!targets.clipboard) return Promise.resolve(fallback());
  try {
    // A refusal can arrive as a rejection or as a throw.
    return targets.clipboard.writeText(text).then(() => true, fallback);
  } catch {
    return Promise.resolve(fallback());
  }
}

/** A hidden field, selected and copied. 16px so iOS does not zoom to it, and
 *  read-only so no keyboard comes up. */
function copyWithField(text: string): boolean {
  const focused = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
  document.body.append(field);
  try {
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

export function copyText(text: string): Promise<boolean> {
  return writeClipboard(text, {
    // Undefined outside a secure context, whatever the DOM types say.
    clipboard: navigator.clipboard as CopyTargets["clipboard"],
    fallback: copyWithField,
  });
}
