import assert from "node:assert/strict";
import { test } from "node:test";
import { screenToStage } from "./auto-stage";

const on = (identity: string) => ({ identity, screen: true });
const off = (identity: string) => ({ identity, screen: false });

test("a screen is staged once, however often the page asks", () => {
  assert.equal(screenToStage("c1", [off("a")]), null);
  assert.equal(screenToStage("c1", [on("a")]), "a");
  // The page closed and opened again: the same call, the same share.
  assert.equal(screenToStage("c1", [on("a")]), null);
});

test("a share that stopped and started is a new one", () => {
  assert.equal(screenToStage("c2", [on("a")]), "a");
  assert.equal(screenToStage("c2", [off("a")]), null);
  assert.equal(screenToStage("c2", [on("a")]), "a");
});

test("a second sharer waits for the first to stop", () => {
  assert.equal(screenToStage("c3", [on("a"), on("b")]), "a");
  assert.equal(screenToStage("c3", [on("a"), on("b")]), null);
  assert.equal(screenToStage("c3", [off("a"), on("b")]), "b");
});

test("the next call starts over", () => {
  assert.equal(screenToStage("c4", [on("a")]), "a");
  assert.equal(screenToStage("c5", [on("a")]), "a");
});
