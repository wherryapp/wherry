// Every emoji, for reacting with one that is not among the six in the bar.
// Drawn inside kit.tsx's Popover; the decisions are emoji-catalog.ts.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  addRecent,
  CATEGORIES,
  emojiNames,
  gridMove,
  parseRecents,
  parseTone,
  searchEmoji,
  TONES,
  withTone,
  type EmojiRow,
  type Tone,
} from "./emoji-catalog";

const RECENTS_KEY = "messenger.emojiRecents";
const TONE_KEY = "messenger.emojiTone";
const COLUMNS = 8;

const TONE_NAMES = ["Default", "Light", "Medium-light", "Medium", "Medium-dark", "Dark"];

// Per device, and wrapped because localStorage is not always there
// (api/session.ts).
function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // The choice simply is not remembered.
  }
}

/** A chunk of its own, fetched the first time the picker opens. It ships with
 *  the app, so nothing here reaches the network in a shell. */
function useCatalog(): EmojiRow[] | "failed" | null {
  const [rows, setRows] = useState<EmojiRow[] | "failed" | null>(null);
  useEffect(() => {
    let cancelled = false;
    void import("./emoji-data.json").then(
      (module) => {
        if (!cancelled) setRows(module.default as unknown as EmojiRow[]);
      },
      (error: unknown) => {
        console.warn("could not load the emoji list", error);
        if (!cancelled) setRows("failed");
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return rows;
}

type Choice = { emoji: string; name: string };

/** One tab stop per grid; the arrows move inside it. */
function Grid({
  label,
  choices,
  current,
  onPick,
}: {
  label: string;
  choices: readonly Choice[];
  current: string | null;
  onPick: (emoji: string) => void;
}) {
  const [active, setActive] = useState(0);
  const stop = active < choices.length ? active : 0;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const from = buttons.indexOf(event.target as HTMLButtonElement);
    if (from === -1) return;
    const next = gridMove(from, event.key, COLUMNS, buttons.length);
    if (next === null) return;
    event.preventDefault();
    setActive(next);
    buttons[next]?.focus();
  };

  return (
    <div role="group" aria-label={label} onKeyDown={onKeyDown} className="grid grid-cols-8">
      {choices.map((choice, index) => (
        <button
          key={choice.emoji}
          type="button"
          tabIndex={index === stop ? 0 : -1}
          aria-label={choice.name}
          aria-pressed={choice.emoji === current}
          title={choice.name}
          onClick={() => onPick(choice.emoji)}
          onFocus={() => setActive(index)}
          className={`rounded-md py-1 text-xl hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
            choice.emoji === current ? "bg-accent-50 dark:bg-neutral-700" : ""
          }`}
        >
          {choice.emoji}
        </button>
      ))}
    </div>
  );
}

const HEADING = "px-1 pt-2 pb-1 text-xs font-medium text-neutral-500 dark:text-neutral-400";

export function EmojiPicker({
  current,
  onPick,
}: {
  /** This person's reaction on the message, highlighted wherever it appears. */
  current: string | null;
  /** The emoji pressed, the current one included: the caller toggles. */
  onPick: (emoji: string) => void;
}) {
  const rows = useCatalog();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState(0);
  const [tone, setTone] = useState<Tone>(() => parseTone(read(TONE_KEY)));
  const [recents] = useState(() => parseRecents(read(RECENTS_KEY)));
  const field = useRef<HTMLInputElement>(null);

  // Only with a mouse: on a phone the keyboard would cover the sheet. A frame
  // late, because Popover focuses its own card after its children mount.
  useEffect(() => {
    if (!window.matchMedia("(pointer: fine)").matches) return;
    const frame = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);

  const loaded = Array.isArray(rows) ? rows : null;
  const names = useMemo(() => emojiNames(loaded ?? []), [loaded]);
  const searching = query.trim() !== "";
  const shown = useMemo(() => {
    if (loaded === null) return [];
    const matching = searching
      ? searchEmoji(loaded, query)
      : loaded.filter((row) => row[0] === group);
    return matching.map((row) => ({ emoji: withTone(row, tone), name: row[2] }));
  }, [loaded, searching, query, group, tone]);

  const pick = (emoji: string): void => {
    // Pressing the current one takes it off, which is not a use of it.
    if (emoji !== current) {
      write(RECENTS_KEY, JSON.stringify(addRecent(parseRecents(read(RECENTS_KEY)), emoji)));
    }
    onPick(emoji);
  };

  const category = CATEGORIES.find((candidate) => candidate.group === group);

  return (
    // The padding lifts the sheet over an iOS keyboard, which covers the
    // bottom of the page without resizing it (ui/viewport.ts). Nothing
    // elsewhere, where the variable is zero or unset.
    <div className="flex flex-col p-2 pb-[calc(0.5rem+var(--app-keyboard,0px))]">
      <input
        ref={field}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          // Enter takes the first match, so a name can be typed and sent.
          if (event.key !== "Enter" || !searching || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (shown[0]) pick(shown[0].emoji);
        }}
        placeholder="Search emoji"
        aria-label="Search emoji"
        // 16px on touch, under which iOS zooms the page to the field.
        className="w-full rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm text-neutral-900 pointer-coarse:text-[16px] dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100"
      />
      {!searching && (
        <div role="group" aria-label="Categories" className="mt-1 flex justify-between">
          {CATEGORIES.map((candidate) => (
            <button
              key={candidate.group}
              type="button"
              aria-label={candidate.name}
              aria-pressed={candidate.group === group}
              title={candidate.name}
              onClick={() => setGroup(candidate.group)}
              className={`flex-1 border-b-2 py-1 text-base ${
                candidate.group === group ? "border-accent-600" : "border-transparent"
              }`}
            >
              {candidate.icon}
            </button>
          ))}
        </div>
      )}
      <div className="h-[min(18rem,40vh)] overflow-y-auto">
        {rows === null ? (
          <p className={HEADING}>Loading…</p>
        ) : rows === "failed" ? (
          <p className={HEADING}>Couldn't load the emoji list.</p>
        ) : searching ? (
          shown.length === 0 ? (
            <p className={HEADING}>No emoji found</p>
          ) : (
            <Grid key="search" label="Search results" choices={shown} current={current} onPick={pick} />
          )
        ) : (
          <>
            {recents.length > 0 && (
              <>
                <h3 className={HEADING}>Recently used</h3>
                <Grid
                  label="Recently used"
                  choices={recents.map((emoji) => ({ emoji, name: names.get(emoji) ?? emoji }))}
                  current={current}
                  onPick={pick}
                />
              </>
            )}
            <h3 className={HEADING}>{category?.name}</h3>
            <Grid key={group} label={category?.name ?? "Emoji"} choices={shown} current={current} onPick={pick} />
          </>
        )}
      </div>
      <div role="group" aria-label="Skin tone" className="mt-1 flex justify-center gap-1">
        {TONES.map((candidate) => (
          <button
            key={candidate}
            type="button"
            aria-label={`${TONE_NAMES[candidate]} skin tone`}
            aria-pressed={candidate === tone}
            onClick={() => {
              setTone(candidate);
              write(TONE_KEY, String(candidate));
            }}
            className={`rounded-md px-1.5 py-0.5 text-lg ${
              candidate === tone ? "bg-neutral-200 dark:bg-neutral-700" : ""
            }`}
          >
            {candidate === 0 ? "✋" : `✋${String.fromCodePoint(0x1f3fa + candidate)}`}
          </button>
        ))}
      </div>
    </div>
  );
}
