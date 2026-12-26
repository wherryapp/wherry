// The appearance choice. Run with `pnpm test` from client/. No DOM.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  THEME_CHOICES,
  THEME_KEY,
  THEME_LABELS,
  metaColor,
  nativeThemeRequest,
  parseChoice,
} from "./theme.js";

test("every choice has a label", () => {
  for (const choice of THEME_CHOICES) {
    assert.equal(typeof THEME_LABELS[choice], "string");
  }
});

test("parseChoice reads anything unrecognised as System", () => {
  assert.equal(parseChoice("light"), "light");
  assert.equal(parseChoice("dark"), "dark");
  for (const value of ["system", "Dark", "solarized", "", null, undefined, 1]) {
    assert.equal(parseChoice(value), "system");
  }
});

test("metaColor follows the meta's scheme only under System", () => {
  assert.equal(metaColor("system", "light"), "#ffffff");
  assert.equal(metaColor("system", "dark"), "#111111");
  assert.equal(metaColor("light", "dark"), "#ffffff");
  assert.equal(metaColor("dark", "light"), "#111111");
});

test("the native window is told only about a forced theme and its undoing", () => {
  assert.equal(nativeThemeRequest("system", false), null);
  assert.deepEqual(nativeThemeRequest("dark", false), { theme: "dark" });
  assert.deepEqual(nativeThemeRequest("light", true), { theme: "light" });
  assert.deepEqual(nativeThemeRequest("system", true), { theme: null });
});

// public/theme-boot.js cannot import theme.ts, so it is run here instead.
function boot(stored: string | null | Error): {
  attribute: string | null;
  colors: string[];
} {
  const script = readFileSync(
    new URL("../../public/theme-boot.js", import.meta.url),
    "utf8",
  );
  let attribute: string | null = null;
  const colors = ["#ffffff", "#111111"];
  runInNewContext(script, {
    window: {
      localStorage: {
        getItem(key: string) {
          if (stored instanceof Error) throw stored;
          return key === THEME_KEY ? stored : null;
        },
      },
    },
    document: {
      documentElement: {
        setAttribute(_: string, value: string) {
          attribute = value;
        },
      },
      querySelectorAll: () =>
        colors.map((_, i) => ({
          setAttribute(__: string, value: string) {
            colors[i] = value;
          },
        })),
    },
  });
  return { attribute, colors };
}

test("the boot script agrees with theme.ts", () => {
  for (const choice of ["light", "dark"] as const) {
    assert.deepEqual(boot(choice), {
      attribute: choice,
      colors: [metaColor(choice, "light"), metaColor(choice, "dark")],
    });
  }
});

test("the boot script leaves System and blocked storage alone", () => {
  for (const stored of [null, "system", "solarized", new Error("blocked")]) {
    assert.deepEqual(boot(stored), {
      attribute: null,
      colors: ["#ffffff", "#111111"],
    });
  }
});
