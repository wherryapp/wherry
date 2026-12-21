// The participants panel's pure decisions: one row per person in the call and
// the order they come in. No React, no session import, so it is tested bare.

export type ParticipantInput = {
  identity: string;
  userId: string;
  name: string;
  speaking: boolean;
  micMuted: boolean;
  camera: boolean;
  cameraMuted: boolean;
  screen: boolean;
  volume: number;
};

export type ParticipantRow = {
  key: string;
  userId: string;
  name: string;
  self: boolean;
  speaking: boolean;
  micMuted: boolean;
  /** A camera that is publishing, not merely published-and-paused. */
  cameraOn: boolean;
  sharing: boolean;
  volume: number;
};

export type SelfInput = {
  userId: string;
  name: string;
  micMuted: boolean;
  cameraOn: boolean;
  sharing: boolean;
};

/**
 * You first (labelled), then whoever is sharing, then alphabetical. Speaking
 * is shown and never sorted on: it flips several times a second in a
 * conversation, and a row that moves takes the volume slider being dragged
 * in it out from under the pointer.
 */
export function participantRows(self: SelfInput, others: readonly ParticipantInput[]): ParticipantRow[] {
  const rest: ParticipantRow[] = others.map((p) => ({
    key: p.identity,
    userId: p.userId,
    name: p.name,
    self: false,
    speaking: p.speaking,
    micMuted: p.micMuted,
    cameraOn: p.camera && !p.cameraMuted,
    sharing: p.screen,
    volume: p.volume,
  }));
  const active = (row: ParticipantRow): number => (row.sharing ? 0 : 1);
  rest.sort(
    (a, b) =>
      active(a) - active(b) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
      a.key.localeCompare(b.key),
  );
  return [
    {
      key: "self",
      userId: self.userId,
      name: `${self.name} (you)`,
      self: true,
      speaking: false,
      micMuted: self.micMuted,
      cameraOn: self.cameraOn,
      sharing: self.sharing,
      volume: 1,
    },
    ...rest,
  ];
}
