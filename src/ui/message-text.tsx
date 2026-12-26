// A message's words as a bubble draws them: mentions picked out, links made
// into links. The splitting is message-split.ts; this only draws it.

import { memo, useMemo } from "react";
import { ExternalLink } from "./ExternalLink";
import { splitMessage } from "./message-split";

type Props = { text: string; mentionNames: readonly string[] | undefined };

/** The names arrive as a fresh array on every render of the timeline, so the
 *  comparison is by content. */
function sameText(a: Props, b: Props): boolean {
  const before = a.mentionNames ?? [];
  const after = b.mentionNames ?? [];
  return (
    a.text === b.text &&
    before.length === after.length &&
    before.every((name, index) => name === after[index])
  );
}

export const MessageText = memo(function MessageText({
  text,
  mentionNames,
}: Props) {
  const segments = useMemo(
    () => splitMessage(text, mentionNames ?? []),
    [text, mentionNames],
  );
  return segments.map((segment, index) => {
    if (segment.kind === "mention") {
      return (
        <span key={index} className="rounded bg-black/10 px-0.5 font-semibold dark:bg-white/20">
          {segment.text}
        </span>
      );
    }
    if (segment.kind === "link") {
      return (
        // The bubble's own text colour, underlined: it is legible on both
        // bubbles in both schemes because the text around it already is.
        // The callout is given back (the press wrapper takes it away) so a
        // long press on iOS still offers Open and Copy.
        <ExternalLink
          key={index}
          href={segment.href}
          className="underline underline-offset-2 [-webkit-touch-callout:default]"
        >
          {segment.text}
        </ExternalLink>
      );
    }
    return segment.text;
  });
}, sameText);
