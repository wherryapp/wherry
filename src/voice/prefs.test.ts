import { test } from "node:test";
import assert from "node:assert/strict";
import { loadVoicePrefs } from "./prefs.js";

// No localStorage under node: loadVoicePrefs falls through to its defaults,
// which is exactly the reading a fresh device gets.
test("a fresh device runs calls through the shell's own engine where one exists", () => {
  assert.equal(loadVoicePrefs().nativeMedia, true);
});

test("a fresh device has all three microphone processing switches on", () => {
  const prefs = loadVoicePrefs();
  assert.equal(prefs.echoCancellation, true);
  assert.equal(prefs.noiseSuppression, true);
  assert.equal(prefs.autoGainControl, true);
});

test("a fresh device sends 128 kbps audio and shares at 1440p 30 fps", () => {
  const prefs = loadVoicePrefs();
  assert.equal(prefs.audioQuality, "studio");
  assert.deepEqual(prefs.screenQuality, { maxHeight: 1440, maxFps: 30 });
  assert.equal(prefs.screenQualityChosen, false);
});

test("a fresh device lays a call out in Focus, strip side chosen by the window, own tiles shown", () => {
  assert.deepEqual(loadVoicePrefs().callLayout, {
    mode: "focus",
    stripSide: "auto",
    stripSize: 0.22,
    selfView: "tile",
  });
});

test("a fresh device keeps the desktop pop-out window on top, as the browser's own is", () => {
  assert.equal(loadVoicePrefs().popOutOnTop, true);
});
