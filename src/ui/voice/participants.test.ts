import { test } from "node:test";
import assert from "node:assert/strict";
import { participantRows, type ParticipantInput, type SelfInput } from "./participants";

const me: SelfInput = { userId: "u0", name: "Me", micMuted: true, cameraOn: false, sharing: false };
const person = (name: string, patch: Partial<ParticipantInput> = {}): ParticipantInput => ({
  identity: `d-${name}`,
  userId: `u-${name}`,
  name,
  speaking: false,
  micMuted: false,
  camera: false,
  cameraMuted: false,
  screen: false,
  volume: 1,
  ...patch,
});

test("alone: just you, labelled", () => {
  const rows = participantRows(me, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.name, "Me (you)");
  assert.equal(rows[0]?.self, true);
  assert.equal(rows[0]?.micMuted, true);
});

test("you first, then sharing, then alphabetical; speaking moves nobody", () => {
  const rows = participantRows(me, [
    person("Zed"),
    person("Bea"),
    person("Yan", { speaking: true }),
    person("Cy", { screen: true }),
  ]);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["Me (you)", "Cy", "Bea", "Yan", "Zed"],
  );
});

test("alphabetical ignores case; same name falls back to the device", () => {
  const rows = participantRows(me, [person("bob"), person("Alice"), { ...person("bob"), identity: "a" }]);
  assert.deepEqual(rows.map((r) => r.key), ["self", "d-Alice", "a", "d-bob"]);
});

test("a paused camera is not a camera on", () => {
  const rows = participantRows(me, [
    person("A", { camera: true, cameraMuted: true }),
    person("B", { camera: true }),
  ]);
  assert.equal(rows[1]?.cameraOn, false);
  assert.equal(rows[2]?.cameraOn, true);
});
