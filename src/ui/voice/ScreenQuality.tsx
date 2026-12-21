// The screen-share size and frame rate, chosen at share time
// (docs/prompts/av-quality-plan.md, D4): two rows of options drawn in our
// own picker (the Windows shell) and in the share button's menu everywhere
// (a browser and macOS open the platform's picker, which has no such
// choice). Both write the same remembered preference; a share reads it when
// it starts, so a change applies to the next share, never mid-share (a
// republish is a black frame for every viewer -- transport-rules.ts's
// `screenOptionsFor`).
//
// What is offered is the grant's to decide (`screenChoicesFor`); the display's
// own size can still lower it, and nothing is scaled up.

import { useState } from "react";

import { loadVoicePrefs, saveVoicePrefs } from "../../voice/prefs";
import {
  screenChoicesFor,
  type ScreenQuality,
} from "../../voice/transport-rules";
import { Popover } from "../kit";

type ScreenGrant = { maxHeight: number; maxFps: number } | null;

/** A row of mutually exclusive options; also the call page's layout menu. */
export function Segmented<T extends string | number>({
  label,
  options,
  value,
  format,
  onChange,
}: {
  label: string;
  options: readonly T[];
  value: T;
  format: (option: T) => string;
  onChange: (option: T) => void;
}) {
  return (
    <div className="px-2 py-1">
      <div className="pb-1 text-xs font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">
        {label}
      </div>
      <div role="radiogroup" aria-label={label} className="flex gap-1">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={value === option}
            onClick={() => onChange(option)}
            className={`flex-1 rounded px-2 py-1 text-sm ${
              value === option
                ? "bg-accent-600 text-white"
                : "bg-neutral-100 hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
            }`}
          >
            {format(option)}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The two rows, controlled. A row is drawn only where the grant leaves two
 * options to choose between; with neither, nothing is drawn.
 */
export function ScreenQualityRows({
  grant,
  value,
  onChange,
}: {
  grant: ScreenGrant;
  value: ScreenQuality;
  onChange: (next: ScreenQuality) => void;
}) {
  const choices = screenChoicesFor(grant, value);
  if (!choices) return null;
  const { heights, fps, selected } = choices;
  if (heights.length < 2 && fps.length < 2) return null;
  // Each row changes its own half of the *stored* choice, not of `selected`,
  // which is that choice lowered to this call's grant: spreading it saved the
  // other half lowered too, for every later call.
  return (
    <div>
      {heights.length >= 2 && (
        <Segmented
          label="Resolution"
          options={heights}
          value={selected.maxHeight}
          format={(height) => `${height}p`}
          onChange={(maxHeight) => onChange({ ...value, maxHeight })}
        />
      )}
      {fps.length >= 2 && (
        <Segmented
          label="Frame rate"
          options={fps}
          value={selected.maxFps}
          format={(rate) => `${rate} fps`}
          onChange={(maxFps) => onChange({ ...value, maxFps })}
        />
      )}
    </div>
  );
}

/** The remembered choice, held locally until saved. */
export function useScreenQualityDraft(): [ScreenQuality, (next: ScreenQuality) => void] {
  return useState<ScreenQuality>(() => loadVoicePrefs().screenQuality);
}

/**
 * The share button's menu: the same rows on their own, saved as they are
 * pressed. Says in one line that it applies to the next share.
 */
export function ScreenQualityMenu({
  grant,
  anchor,
  sharing,
  onClose,
}: {
  grant: ScreenGrant;
  anchor: HTMLElement | null;
  sharing: boolean;
  onClose: () => void;
}) {
  const [value, setValue] = useScreenQualityDraft();
  const change = (next: ScreenQuality) => {
    setValue(next);
    saveVoicePrefs({ screenQuality: next });
  };
  return (
    <Popover anchor={anchor} onClose={onClose} label="Screen share quality">
      <div className="w-72 max-w-full p-2">
        <ScreenQualityRows grant={grant} value={value} onChange={change} />
        <p className="px-2 pt-1 text-xs text-neutral-500 dark:text-neutral-400">
          {sharing
            ? "Applies the next time you share. A smaller screen is sent at its own size."
            : "Used when you share. A smaller screen is sent at its own size."}
        </p>
      </div>
    </Popover>
  );
}
