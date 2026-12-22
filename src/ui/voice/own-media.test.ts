import assert from "node:assert/strict";
import { test } from "node:test";
import { ownMediaChips } from "./own-media";
import { previewTileOf } from "../../voice/rules";

const off = { camera: { on: false, paused: false }, screen: { on: false } };
const peer = { identity: "p", name: "Ben", camera: false, cameraMuted: false, screen: false };

test("nothing of yours showing says nothing", () => {
  assert.deepEqual(ownMediaChips(off), []);
});

test("your camera and your screen are each named, the screen first", () => {
  const chips = ownMediaChips({ camera: { on: true, paused: false }, screen: { on: true } });
  assert.deepEqual(chips.map((c) => c.label), ["Sharing your screen", "Camera on"]);
});

test("a paused camera is not called on", () => {
  assert.deepEqual(ownMediaChips({ camera: { on: true, paused: true }, screen: { on: false } }), [
    { key: "camera", label: "Camera paused", live: false },
  ]);
});

test("the bar previews your own video when nobody else shows any", () => {
  assert.equal(previewTileOf([peer], off), null);
  assert.deepEqual(previewTileOf([peer], { ...off, camera: { on: true, paused: false } }), {
    identity: "self", name: "You", source: "camera",
  });
  assert.equal(
    previewTileOf([peer], { camera: { on: true, paused: false }, screen: { on: true } })?.source,
    "screen",
  );
  assert.equal(previewTileOf([peer], { ...off, camera: { on: true, paused: true } }), null);
});

test("somebody else's video still comes before your own", () => {
  const shown = previewTileOf([{ ...peer, camera: true }], { ...off, screen: { on: true } });
  assert.equal(shown?.identity, "p");
});
