// What a device with no local group state should do about it.
//
// Its own module, with no imports, for two reasons: the decision is pure,
// and `sync/mls.ts` cannot be loaded under Node's test runner (it reaches
// the crypto provider, which reads Vite's `import.meta.env`). Keeping the
// three conditions testable is worth a file.

/** The epoch a joinable GroupInfo describes; `create`/`wait` carry none. */
export type JoinPlan =
  | { action: "external-join"; epoch: number }
  | { action: "create" }
  | { action: "wait" };

/**
 * How long a device defers to the designated creator before making the
 * group itself.
 *
 * Two sweeps' worth. The smallest-device-id rule is a good fast path -- one
 * device creates and adds everyone in a single commit, which is what keeps
 * a 50-member group from turning into fifty concurrent creations -- but as
 * the *only* path it makes one specific device a single point of failure
 * for every new conversation. A device that is simply never opened (an old
 * browser profile, a phone in a drawer) can hold the smallest id, and then
 * nothing anybody else does will ever create the group: every send parks
 * as pendingEncryption, forever, with no error raised. That is a real
 * report, not a hypothetical.
 *
 * After the grace, anybody may create. The concurrent-creation race that
 * rule existed to avoid is now cheaply survivable -- the loser's epoch-0
 * state is discarded by the EPOCH_UNAVAILABLE path in `#applyCommits` and
 * it rejoins by welcome or external commit -- so a rare, self-healing race
 * is the better trade against a permanent deadlock.
 */
export const CREATION_GRACE_MS = 60_000;

/**
 * Decides between joining an existing group by external commit, creating
 * the group, and waiting for a welcome.
 *
 * This was wrong once already, silently: the first cut of external joins
 * gated them on `serverEpoch > 0`, which skipped exactly the state a
 * brand-new conversation is in -- created, GroupInfo published, no commits
 * yet, so the server's epoch is still 0. Every member device but the
 * creator went to "wait", and if the creator was a closed browser tab
 * nothing could ever unblock them: sends parked as `pendingEncryption`
 * with no error raised anywhere.
 *
 * The question is never "has anybody committed?" but "is there a GroupInfo
 * describing the epoch the server is actually at?" -- epoch 0 answers that
 * as legitimately as epoch 9.
 */
export function planJoin(input: {
  /** The server's current epoch: max committed epoch, 0 before any commit. */
  serverEpoch: number;
  /** Epoch of the stored GroupInfo, or null when none is published. */
  groupInfoEpoch: number | null;
  myDeviceId: string;
  /** Every member's unrevoked devices, per the server's roster. */
  memberDeviceIds: readonly string[];
  /**
   * How long this device has been watching this conversation with no group
   * in it. Past CREATION_GRACE_MS, this device stops deferring to the
   * designated creator -- see that constant for why.
   */
  msWaitingForCreation: number;
  /**
   * This device has a message queued for this conversation that cannot be
   * sealed until the group exists -- so the deference is not a background
   * detail, it is a person watching their own message say "sending".
   */
  hasPendingSend: boolean;
}): JoinPlan {
  // A GroupInfo naming the current epoch means a group exists and can be
  // joined with nobody else awake. Checked first, because a
  // created-but-uncommitted group satisfies this and the epoch-0 branch
  // below.
  if (
    input.groupInfoEpoch !== null &&
    input.groupInfoEpoch === input.serverEpoch
  ) {
    return { action: "external-join", epoch: input.serverEpoch };
  }

  // Commits exist, so the group does -- but nothing published a GroupInfo
  // for its current epoch (a committer on a build older than the feature,
  // or a publish that failed). Wait for a welcome, the pre-feature
  // behaviour, until some current member's sweep republishes.
  if (input.serverEpoch > 0) return { action: "wait" };

  // No commits and no usable GroupInfo: nobody has made the group. The
  // total order every member computes identically from the same roster
  // nominates one device to do it, so the common case is a single creation
  // followed by a single commit adding everybody.
  const smallest = [...input.memberDeviceIds].sort()[0];
  if (smallest === input.myDeviceId) return { action: "create" };

  // Somebody is waiting on this. Deferring politely is right for a device
  // syncing in the background, but the moment this device holds a message it
  // cannot seal, the wait has a person attached to it -- a brand-new hub
  // whose first message reads "sending" for a full minute is the whole
  // complaint, and the nominee being awake would not have made it fast, only
  // eventually correct. Creating now costs at worst a race that heals
  // itself; waiting costs the only impression the feature gets.
  if (input.hasPendingSend) return { action: "create" };

  // ...and the nominee may not exist in any meaningful sense -- an old
  // browser profile that is never opened still holds its device id. Deferring
  // forever is how a brand-new conversation ends up permanently unsendable
  // for every other device, so the deference expires.
  if (input.msWaitingForCreation >= CREATION_GRACE_MS) {
    return { action: "create" };
  }

  return { action: "wait" };
}

/**
 * How many passes a welcome may fail to open, for any reason other than "no
 * key package here matches it", before this device gives up on it.
 */
export const WELCOME_ATTEMPTS = 5;

/**
 * What to do with a welcome that did not open: acknowledge it (it is dead to
 * this device and stops arriving) or leave it for the next pass.
 *
 * Either way the caller carries on with the rest of the pass. A welcome used
 * to rethrow anything but NOT_IN_GROUP, and because the welcome drain runs
 * before the outbox flush and the inbox drain, one welcome that never opened
 * -- a malformed payload decodes to EPOCH_UNAVAILABLE -- came back on every
 * pass and stopped the account sending or receiving anything, anywhere.
 *
 * Giving up is safe for the same reason NOT_IN_GROUP always was: a device
 * with no group state is re-added by another member's sweep, or joins by
 * external commit (`planJoin`). The attempts are there so that a transient
 * failure -- IndexedDB refusing one write -- is retried rather than thrown
 * away on its first occurrence.
 */
export function planWelcomeFailure(input: {
  /** The provider found no stored key package matching the welcome. */
  notInGroup: boolean;
  /** Failed attempts on this welcome, including the one just made. */
  attempts: number;
}): "ack" | "retry" {
  if (input.notInGroup) return "ack";
  return input.attempts >= WELCOME_ATTEMPTS ? "ack" : "retry";
}

/**
 * Which conversations one tick reconciles, and in what order: the ones a
 * `mls_commit` frame named first (the server says they moved seconds ago),
 * then, on a sweep tick, every other stored conversation.
 *
 * A readable hub channel (`readable`, the caller's `isServerReadable`) is
 * in neither list. It has no MLS group by design -- its sends take the v4
 * path -- and reconciling one had the smallest device create a group, claim
 * a key package from every member device, commit them all in and seal a
 * history key to every member, repeated on every later join (sweep 1001,
 * client-core-3). A noted commit for one still arrives while older clients
 * keep committing there, and is dropped. A noted id with no stored row is
 * kept: nothing says it is readable, and a brand-new conversation is
 * exactly the one a commit frame can name before the list has it.
 */
export function planReconcile(input: {
  noted: Iterable<string>;
  conversations: readonly { id: string; readable: boolean }[];
  sweeping: boolean;
}): { noted: string[]; swept: string[] } {
  const readable = new Set(
    input.conversations
      .filter((conversation) => conversation.readable)
      .map((conversation) => conversation.id),
  );
  const noted = [...new Set(input.noted)].filter((id) => !readable.has(id));
  if (!input.sweeping) return { noted, swept: [] };
  const done = new Set(input.noted);
  const swept = input.conversations
    .filter((conversation) => !conversation.readable && !done.has(conversation.id))
    .map((conversation) => conversation.id);
  return { noted, swept };
}

/**
 * How long somebody joining a call leaves making its group to whoever started
 * the call. Longer than the starter needs (a second or two), and well inside
 * the time a join waits for its key.
 */
export const CALL_CREATE_GRACE_MS = 8_000;

/**
 * Whether a device waiting on a call may make the conversation's group at
 * once, rather than keep the background sweep's minute of deference.
 *
 * A call in a conversation nobody has sealed anything in yet waits on a group
 * that nothing else is about to make, and both ends of it are waiting: both
 * creating is the one race worth avoiding, since the loser finds out a sweep
 * later. So the starter makes it and everybody else joins what the starter
 * published, unless the starter has plainly not managed to.
 */
export function mayCreateForCall(input: {
  startedByMe: boolean;
  waitedMs: number;
}): boolean {
  return input.startedByMe || input.waitedMs >= CALL_CREATE_GRACE_MS;
}
