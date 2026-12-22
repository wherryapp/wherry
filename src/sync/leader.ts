// One tab does the syncing; the others watch.
//
// ---------------------------------------------------------------------------
// The problem
// ---------------------------------------------------------------------------
//
// Three tabs open is three poll loops against the same device's inbox. That is
// three times the requests against a 300/min budget, three copies of every
// envelope decoded and written, and three tabs racing to ack the same ids.
// Nothing corrupts -- acks are idempotent and IndexedDB writes are upserts --
// but it is waste, and concurrent writes of the same records are contention
// for no gain.
//
// ---------------------------------------------------------------------------
// Why the Web Locks API and not a BroadcastChannel election
// ---------------------------------------------------------------------------
//
// The obvious alternative is a heartbeat: tabs announce themselves on a
// BroadcastChannel, the oldest wins, the leader re-announces every second, and
// the others take over if it goes quiet. That works, and every part of it is a
// thing to get wrong -- how long to wait before deciding the leader is gone,
// what happens when two tabs decide simultaneously, what a tab does when it
// wakes from being throttled in the background and its clock is stale.
//
// `navigator.locks.request` with a promise that never settles gives the same
// result with none of that. The holder keeps the lock; other tabs queue. When
// the leader's tab closes -- or crashes, or is killed by the OS -- the browser
// releases the lock and promotes the next waiter. There is no heartbeat, no
// timeout to tune, and no stale-leader state to detect, because the browser
// already knows exactly when a page is gone and we do not.
//
// A hard requirement, not an enhancement: the MLS provider serialises every
// group operation on a Web Lock too (crypto/mls.ts), and so does the voice
// session. Available everywhere this runs -- Safari and WKWebView 15.4+,
// which is the iOS minimum. There used to be a "run without coordination"
// fallback here; it never called the task, so where Web Locks were missing
// sync silently never started (sweep 1001, client-core-14). It is gone:
// `hasWebLocks` lets the engine say so on screen instead, and runAsLeader
// throws rather than returning a handle for a loop that is not running.

/** Whether this browser has the Web Locks API every tab election needs. */
export function hasWebLocks(): boolean {
  return typeof navigator !== "undefined" && navigator.locks !== undefined;
}

export type LeaderTask = (signal: AbortSignal) => Promise<void>;

export type LeaderHandle = {
  /** Releases the lock and aborts the task. Safe to call more than once. */
  stop(): void;
  /** True once this tab actually holds the lock. */
  isLeader(): boolean;
};

// How often the leader says it is alive, and how long a follower waits in
// silence before concluding the holder is wedged.
//
// Four missed beats rather than one: a busy main thread can skip a beat, and
// stealing the lock from a healthy leader is churn, not a fix.
const HEARTBEAT_MS = 2_000;
const STALE_MS = 8_000;

// How long to wait before asking for the lock again after the *request
// itself* was refused -- not queued, not granted-then-released, but rejected
// before the callback ever ran. WebKit does that (`InvalidStateError` for a
// document it no longer considers fully active, among others), and until
// 2026-09-07 the election re-queued inside that rejection's own `.finally`:
// request, reject, abort, request, ... an unbounded chain of microtasks with
// no macrotask between them, which is a main thread that never returns to
// its event loop. A three-second `sample` of an iOS-simulator page that had
// sat at 60% CPU for days showed exactly that stack, and nothing else
// (docs/freeze/2026-09-07-simulator-main-thread.txt). A timer is the whole
// fix: it yields. The backoff is so a permanently refusing API costs one
// request every half minute rather than one every tick.
const REFUSED_RETRY_MS = 250;
const REFUSED_RETRY_MAX_MS = 30_000;

/**
 * Runs `task` in exactly one tab at a time.
 *
 * The task is handed an AbortSignal and is expected to run until it fires --
 * a poll loop, not a one-shot. Returning early releases the lock and promotes
 * another tab, which is the correct behaviour if the task decides it is done
 * (a dead session, say).
 */
export function runAsLeader(name: string, task: LeaderTask): LeaderHandle {
  if (!hasWebLocks()) {
    throw new Error("Web Locks are required (Safari or iOS 15.4 or later)");
  }
  const locks = navigator.locks;

  let stopped = false;
  let paused = false;
  let holding = false;
  let controller: AbortController | null = null;
  let lastSeenLeaderAt = Date.now();
  // Consecutive refusals, and the timer waiting to try again after one.
  let refusals = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const release = (): void => {
    if (retry) {
      clearTimeout(retry);
      retry = null;
    }
    controller?.abort(new DOMException("released", "AbortError"));
    controller = null;
  };

  const acquire = (steal: boolean): void => {
    if (stopped || paused || controller) return;

    const own = new AbortController();
    controller = own;
    let completed = false;
    let held = false;

    // `steal` and `signal` are mutually exclusive in the Web Locks spec, and
    // a steal never queues, so there is nothing to cancel while waiting.
    const options: LockOptions = steal
      ? { steal: true }
      : { signal: own.signal };

    void locks
      .request(name, options, async () => {
        holding = true;
        held = true;
        refusals = 0;
        lastSeenLeaderAt = Date.now();
        try {
          // Held for as long as this promise is pending. The lock is what
          // makes us the leader, so the task *is* the lock's lifetime.
          await task(own.signal);
          completed = true;
        } finally {
          holding = false;
        }
      })
      .catch((error: unknown) => {
        // AbortError is stop(), pause(), or this lock being stolen from us --
        // all of them ordinary. Anything else is genuinely unexpected.
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.error("leader task failed", error);
      })
      .finally(() => {
        // Aborted before this point means *we* withdrew the request --
        // stop(), pause(), or the watchdog resetting for a steal.
        const withdrawn = own.signal.aborted;
        // Being stolen from releases the lock but does *not* stop the task:
        // the callback is still awaiting it, and a former leader still polling
        // is the two-writers case the lock exists to prevent.
        if (!own.signal.aborted) {
          own.abort(new DOMException("superseded", "AbortError"));
        }
        if (controller === own) controller = null;

        // Queue for the lock again -- but only when the task did not finish on
        // its own. A loop that returned deliberately (an expired session) must
        // stay finished, or it is restarted straight into the failure that
        // ended it.
        if (stopped || paused || completed) return;
        // We held the lock and lost it (stolen, or the task ended by abort):
        // queue again. A queued request waits; it cannot spin.
        if (held) {
          acquire(false);
          return;
        }
        // Withdrawn by our own hand: whoever withdrew it re-acquires.
        if (withdrawn) return;
        // Refused outright, before the callback ever ran. Never re-queue from
        // here in the same turn -- see REFUSED_RETRY_MS. A timer yields.
        refusals += 1;
        const delay = Math.min(REFUSED_RETRY_MS * 2 ** (refusals - 1), REFUSED_RETRY_MAX_MS);
        retry = setTimeout(() => {
          retry = null;
          acquire(false);
        }, delay);
      });
  };

  // -- lifecycle -----------------------------------------------------------

  // A frozen page keeps its Web Lock. Not a hypothetical: Android freezes
  // background tabs, and someone who opened the site in Chrome to install it
  // leaves that tab holding the lock while its JavaScript is suspended. The
  // installed app then sits as a follower forever -- nothing sends, nothing
  // arrives, and because a follower is a perfectly ordinary state there is
  // nothing on screen to say so.
  //
  // The comment this replaces said the browser already knows when a page is
  // gone, which is true and was the wrong property to rely on. Frozen is not
  // gone.
  const onFreeze = (): void => {
    paused = true;
    release();
  };

  const onResume = (): void => {
    paused = false;
    acquire(false);
  };

  const onPageHide = (event: PageTransitionEvent): void => {
    // Only the bfcache case. A real unload releases the lock anyway, and
    // pausing on it would be pointless work during teardown.
    if (event.persisted) onFreeze();
  };

  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) onResume();
  };

  document.addEventListener("freeze", onFreeze);
  document.addEventListener("resume", onResume);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);

  // -- liveness ------------------------------------------------------------

  // A heartbeat, which the election itself deliberately does not use. This is
  // not how a leader is chosen -- the lock still does that, with none of the
  // timeout tuning a heartbeat election needs. It is a check on a holder that
  // has stopped running without letting go, which is the one case the lock
  // cannot detect on its own.
  const heartbeat = setInterval(() => {
    if (holding) broadcast({ type: "leader-alive" });
  }, HEARTBEAT_MS);

  const unsubscribe = subscribeToBroadcasts((message) => {
    if (message.type === "leader-alive") lastSeenLeaderAt = Date.now();
  });

  const watchdog = setInterval(() => {
    if (stopped || paused || holding) return;
    // Only a page somebody is looking at takes over. A background tab that
    // stole the lock would be the same bug wearing different clothes.
    if (document.visibilityState !== "visible") return;
    if (Date.now() - lastSeenLeaderAt < STALE_MS) return;

    // Reset first: acquiring is not instant, and a second steal while the
    // first is in flight would fight itself.
    lastSeenLeaderAt = Date.now();
    release();
    acquire(true);
  }, HEARTBEAT_MS);

  acquire(false);

  return {
    stop: () => {
      stopped = true;
      clearInterval(heartbeat);
      clearInterval(watchdog);
      unsubscribe();
      document.removeEventListener("freeze", onFreeze);
      document.removeEventListener("resume", onResume);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      release();
    },
    isLeader: () => holding,
  };
}

// ---------------------------------------------------------------------------
// Telling the other tabs
// ---------------------------------------------------------------------------

export type SyncBroadcast =
  | { type: "messages"; conversationIds: string[] }
  | { type: "conversations" }
  | { type: "announcements" }
  | { type: "hubs" }
  | { type: "receipts"; conversationId: string }
  /** Ephemeral relays between tabs: what the leader's socket heard... */
  | { type: "typing"; conversationId: string; byUserId: string }
  | {
      type: "presence";
      conversationId: string;
      online: string[];
      statuses?: Record<string, "online" | "away" | "dnd">;
    }
  /** The server's contentless "your account changed" frame -- the leader
   *  relays it so every tab refetches its own status (sync/self-status.ts). */
  | { type: "account" }
  // Voice frames, relayed by the leader (which holds the socket) to the
  // follower tabs, same as typing and presence.
  | { type: "call_ring"; callId: string; conversationId: string; byUserId: string }
  | {
      type: "call_state";
      callId: string;
      conversationId: string;
      status: "ringing" | "active" | "ended";
      reason: string | null;
      participants: { userId: string; deviceId: string | null; joined: boolean }[];
    }
  | { type: "voice_presence"; conversationId: string; occupants: string[] }
  // Which tab holds the voice session, so the others can say "in a call in
  // another window" instead of offering to start a second one.
  | {
      type: "voice-state";
      phase: "idle" | "active";
      callId: string | null;
      conversationId: string | null;
    }
  /** ...and what a follower wants the leader's socket to say. */
  | { type: "typing-intent"; conversationId: string }
  | { type: "group-intent"; conversationId: string; mayCreate: boolean }
  | { type: "presence-intent"; conversationId: string }
  | { type: "presence-bulk-intent"; conversationIds: string[] }
  | { type: "signed-out" }
  /** The leader saying it is still running. See the watchdog in runAsLeader. */
  | { type: "leader-alive" };

const CHANNEL = "messenger.sync";

/**
 * Notifies the other tabs that local storage changed.
 *
 * Only the leader writes, so followers cannot learn about new data from their
 * own requests -- they have to be told. What travels is a *notification*, not
 * the data: the receiving tab re-reads IndexedDB, which it can already do.
 * Sending the messages themselves would mean two copies of the truth and a
 * decision about which one wins.
 */
export function broadcast(message: SyncBroadcast): void {
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(message);
    channel.close();
  } catch {
    // No BroadcastChannel. Followers fall back to noticing on their next
    // render; nothing is lost, it is just less immediate.
  }
}

/** Subscribes to broadcasts from the leader. Returns an unsubscribe function. */
export function subscribeToBroadcasts(
  listener: (message: SyncBroadcast) => void,
): () => void {
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(CHANNEL);
  } catch {
    return () => {};
  }

  const handler = (event: MessageEvent<SyncBroadcast>) => listener(event.data);
  channel.addEventListener("message", handler);

  return () => {
    channel.removeEventListener("message", handler);
    channel.close();
  };
}
