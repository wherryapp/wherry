/** The six in a message's action bar; everything else is behind "+"
 *  (EmojiPicker.tsx). */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

export function isQuickReaction(emoji: string): boolean {
  return (QUICK_REACTIONS as readonly string[]).includes(emoji);
}

/** The ones a narrow phone leaves out of the bar to keep it on screen. */
export const WIDE_ONLY_REACTIONS: ReadonlySet<string> = new Set(["😮", "😢", "🙏"]);
