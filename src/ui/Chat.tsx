import { useEffect, useRef, useState, type ReactNode } from "react";
import { Settings } from "./Settings";
import { ProfileCard } from "./ProfileCard";
import { SelfMenu, SelfStatusDot } from "./SelfMenu";
import { closeProfile, openProfile, useProfileRequest } from "./profile";
import { Friends } from "./Friends";
import { Compose } from "./Compose";
import { HubDetails } from "./HubDetails";
import { GroupDetails } from "./GroupDetails";
import { JoinInvite } from "./JoinInvite";
import { PinsPanel } from "./PinsPanel";
import { CallBar } from "./voice/CallBar";
import { CallButton } from "./voice/CallButton";
import { IncomingCall } from "./voice/IncomingCall";
import { CallPage } from "./voice/CallPage";
import { PipHost } from "./voice/PipHost";
import { VoiceRoom } from "./voice/VoiceRoom";
import { ScreenPicker } from "./voice/ScreenPicker";
import { useVoice, useVoiceSignals } from "../voice/hooks";
import { nudgeUpdater, restartToUpdate, useUpdater } from "../updater";
import { updaterBanner } from "../updater/rules";
import { usePhoneCallBridge } from "../voice/phone-bridge";
import { voice, type ScreenSource } from "../voice/session";
import { Presence, Timeline, TypingLine } from "./Timeline";
import { Composer } from "./Composer";
import { type EditDraft, type ReplyDraft } from "./drafts";
import {
  avatarHue,
  avatarKey,
  avatarSeed,
  conversationTitle,
  directPeer,
} from "./format";
import { classLabel, isServerReadable } from "./hub-class";
import { useBackLayer } from "./back";
import { useIsDesktop } from "./viewport";
import { ConversationList } from "./sidebar/Sidebar";
import {
  fetchArchive,
  markConversationRead,
  muteConversation,
  unmuteConversation,
} from "../api/client";
import { decodeBase64 } from "../api/base64";
import { PROTOCOL_PUBLIC } from "../crypto/provider";
import { store } from "../store";
import type { StoredSession } from "../api/session";
import { sync } from "../sync/engine";
import { clearNotificationsFor, withNativePush } from "../sync/push";
import { nativeOwnsAlerts, openTarget } from "../sync/native-push-rules";
import { consumeOpen, isStale, requestOpen, useOpenRequest } from "./open-request";
import { NotificationNudge } from "./NotificationNudge";
import { updateHref } from "../reload";
import { openExternal, updateDestination } from "../api/shell";
import {
  useAnnouncements,
  useConversations,
  useDeparted,
  useHubs,
  useNewestMessageId,
  useSyncStatus,
  useUnread,
  useFeatures,
} from "./hooks";
import { QuickSwitcher } from "./QuickSwitcher";
import { SearchPanel, type SearchState } from "./SearchPanel";
import {
  BackButton,
  BellIcon,
  BellOffIcon,
  Button,
  ComposeIcon,
  IconButton,
  LockIcon,
  PinIcon,
  ClassPill,
  SearchIcon,
  UsersIcon,
  HeadphonesIcon,
} from "./kit";
import { UserAvatar } from "./UserAvatar";

// eventText, readCount, readLabel, deliveredCount, deliveredLabel, time,
// escapeRegex and highlightMentions moved to Timeline.tsx, the only file
// that used them.

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/**
 * The banner for states worth interrupting the layout for.
 *
 * Deliberately says nothing about a routine sync. The loop ticks every two
 * seconds as a fallback, stretched to thirty while the realtime socket is
 * healthy, so a "Syncing…" banner would insert and remove itself from the
 * layout on every pass either way -- the content below it shifting down and
 * back on a rhythm the reader would learn to see. That is not a status
 * indicator, it is a flicker, and the information it conveys ("a sync pass
 * happened") is worth nothing to the person reading the conversation.
 *
 * What is worth showing is the three states that persist and that the user
 * can act on: history still loading, the server unreachable, the session
 * gone. Each of those is stable for seconds or longer, so the one-time shift
 * when it appears reads as a change rather than as jitter.
 *
 * Trouble is driven off `error` rather than `state === "offline"` on purpose.
 * While the connection is down the engine alternates between backing off and
 * retrying, so keying on the state would hide the banner for the duration of
 * every attempt -- the same flicker, just rarer and more confusing. The error
 * is set on failure and cleared only by a success, which is exactly the
 * condition worth rendering.
 */
function StatusLine() {
  const status = useSyncStatus();

  const label =
    status.state === "unauthorized"
      ? "Session expired"
      : status.state === "hydrating"
        ? "Loading history…"
        : status.error !== null
          ? status.error
          : null;

  if (!label) return null;

  return (
    <div className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
      {label}
    </div>
  );
}

/**
 * A commit mismatch between this build and what the server reports it is
 * running -- see sync/engine.ts's #checkForUpdate. Never auto-reloads: a
 * deploy landing mid-compose must not lose a draft on its own, so this only
 * ever offers the reload, same as the tab would ask a person to do by hand.
 *
 * The reload itself is reload.ts's, not `location.reload()`: the plain call
 * left iOS on the old bundle, which is what made this button look dead there.
 *
 * Names the server's version when `/health` reported one worth naming
 * (`status.updateVersion`, set only alongside `updateAvailable` -- see the
 * type's comment in sync/engine.ts); otherwise falls back to today's
 * wording, which is every build before tagging starts.
 */
function UpdateBanner() {
  const status = useSyncStatus();
  const updater = useUpdater();
  const voicePhase = useVoice().phase;

  // The server's "a newer build exists" asks the desktop updater for an
  // early check (a no-op outside the desktop shell, and spaced by
  // updater/rules.ts so a deploy that is not a release costs one check).
  useEffect(() => {
    if (status.updateAvailable) nudgeUpdater();
  }, [status.updateAvailable]);

  const actionClass =
    "inline-flex shrink-0 items-center justify-center rounded-md bg-accent-600 px-3 py-1.5 text-sm font-medium text-white transition hover:bg-accent-700 motion-safe:active:scale-[0.97] pointer-coarse:min-h-11 pointer-coarse:px-5 disabled:cursor-not-allowed disabled:opacity-60";
  const barClass =
    "flex items-center justify-between gap-3 border-b border-accent-100 bg-accent-50 px-4 py-2 text-xs text-accent-900 motion-safe:animate-fade-in dark:border-accent-900 dark:bg-accent-950 dark:text-accent-100";

  // A downloaded, verified desktop update outranks the server's signal: it
  // is the build itself, one restart away. The restart waits out a call
  // (updater/rules.ts's mayRestartNow), because it would drop everyone's.
  const view = updaterBanner(updater, voicePhase);
  if (view.kind === "ready" || view.kind === "installing") {
    const installing = view.kind === "installing";
    const canRestart = view.kind === "ready" && view.canRestart;
    return (
      <div className={barClass}>
        <span>
          {installing
            ? `Installing Wherry ${view.version}…`
            : canRestart
              ? `Wherry ${view.version} is ready.`
              : `Wherry ${view.version} is ready. Restart after your call.`}
        </span>
        <button
          type="button"
          className={actionClass}
          disabled={!canRestart}
          onClick={() => void restartToUpdate()}
        >
          {installing ? "Restarting…" : "Restart to update"}
        </button>
      </div>
    );
  }
  if (view.kind === "install-failed") {
    const destination = updateDestination();
    if (destination.kind === "external") {
      return (
        <div className={barClass}>
          <span>{`Wherry ${view.version} could not install itself.`}</span>
          <button
            type="button"
            className={actionClass}
            onClick={() => void openExternal(destination.href).catch(() => {})}
          >
            {destination.label}
          </button>
        </div>
      );
    }
  }

  if (!status.updateAvailable) return null;

  const label = status.updateVersion
    ? `Version ${status.updateVersion} is available.`
    : "A new version is available.";

  // In a bundled shell (desktop, iOS, Android) the assets are baked into
  // the installed app, so a reload serves the same stale build back and the
  // banner returns -- a button that looks dead, which is the exact bug the
  // anchor below was built to escape on the web. The update there is a new
  // build from the release page (later, the store listing), handed to the
  // system browser: an in-webview anchor would navigate the app itself
  // away. api/shell.ts owns the destination.
  const destination = updateDestination();

  if (destination.kind === "external") {
    return (
      <div className={barClass}>
        <span>{label}</span>
        <button
          type="button"
          className={actionClass}
          onClick={() => void openExternal(destination.href).catch(() => {})}
        >
          {destination.label}
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-3 border-b border-accent-100 bg-accent-50 px-4 py-2 text-xs text-accent-900 motion-safe:animate-fade-in dark:border-accent-900 dark:bg-accent-950 dark:text-accent-100">
      <span>{label}</span>
      {/*
        An anchor, not a kit Button, and hand-rolled to the primary palette
        the way the send button is -- for once the ELEMENT is the point.
        A button needs React's event dispatch to run before the navigation
        can start; a link is followed by the browser. On the iPhone report
        a 44px filled button still did nothing, so removing JavaScript from
        the path is the next thing to eliminate. Keep the palette in step
        with kit's `primary` by hand; converting this to Button would put
        the element back.

        Sizing matches Button size="sm" plus the pointer-coarse lift to the
        44px a finger needs. `inline-flex` + `items-center` because an
        anchor does not centre its own text the way a button does.
      */}
      <a href={updateHref()} className={actionClass}>
        Reload
      </a>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Starting a conversation
// ---------------------------------------------------------------------------

// ContactCheckboxRow moved to ContactRow.tsx when HubDetails became its
// third user -- see that file's comment.

// GroupDetails moved to GroupDetails.tsx.

/**
 * Marks a conversation read while it is on screen.
 *
 * Two conditions, both necessary. The conversation has to be open, and the
 * page has to be *visible* -- a thread left open on a backgrounded tab is not
 * being read, and marking it would clear a badge for messages nobody saw, on
 * every device at once.
 *
 * Fires on the newest message this device holds, whenever that changes. The
 * server only moves the marker forward, so re-sending the same id is a no-op
 * and there is no need to track whether this call would be one.
 */
function useMarkRead(conversationId: string | null, selfUserId: string): void {
  // The newest *stored* message. Outbox entries are not in it: they have no
  // server id yet, and marking your own unsent message read means nothing.
  // The hook answers only for the conversation it was asked about, so an
  // answer still in flight from the previous one is never marked here.
  const newest = useNewestMessageId(conversationId);

  useEffect(() => {
    if (!conversationId || !newest) return;

    let cancelled = false;

    const mark = (): void => {
      // A thread open on a backgrounded tab is not being read, and marking it
      // would clear the badge on every device for messages nobody saw.
      if (cancelled || document.visibilityState !== "visible") return;

      // Reading a conversation makes its OS notification stale -- close it
      // now rather than when the person finds it later. Independent of the
      // server call below succeeding: seen is seen.
      clearNotificationsFor(conversationId);

      void markConversationRead(conversationId, newest)
        .then(async () => {
          if (cancelled) return;
          // Locally too, so the badge clears now rather than whenever the next
          // conversation refresh brings the marker back.
          await store.mergeReadMarker(
            conversationId,
            selfUserId,
            newest,
            new Date().toISOString(),
          );
          sync.invalidateConversations();
        })
        .catch(() => {
          // Not worth surfacing. The marker is a convenience, the messages
          // are already delivered, and opening this again will retry.
        });
    };

    mark();

    // Coming back to a tab that already had the conversation open has to mark
    // it too. Without this the effect's dependencies have not changed, so
    // nothing would run again until the next message arrived -- leaving a
    // badge on a conversation being looked at.
    document.addEventListener("visibilitychange", mark);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", mark);
    };
  }, [conversationId, newest, selfUserId]);
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

export function Chat({
  session,
  onSignOut,
  inviteToken = null,
  onInviteHandled = () => {},
}: {
  session: StoredSession;
  onSignOut: () => void;
  /** A hub invite from a /join/<token> link, handled before anything else. */
  inviteToken?: string | null;
  onInviteHandled?: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [friendsOpen, setFriendsOpen] = useState(false);
  /** The compose panel (new conversation, or a hub) -- a Friends-shaped panel. */
  const [composeOpen, setComposeOpen] = useState(false);
  /** Which group's details panel is open, by conversation id. An id rather
   *  than a flag, so a panel whose group leaves the list (removed, deleted
   *  elsewhere) cannot come back over whatever is selected next. */
  const [groupDetailsFor, setGroupDetailsFor] = useState<string | null>(null);
  /** Which hub's panel is open, by hub id -- the channel-class sibling of
   *  groupDetailsFor. */
  const [hubDetailsFor, setHubDetailsFor] = useState<string | null>(null);
  /** Which channel's pin list is open. */
  const [pinsFor, setPinsFor] = useState<string | null>(null);
  /** A message id the open timeline should scroll to -- search/pin jumps. */
  const [jumpTarget, setJumpTarget] = useState<string | null>(null);
  /** Local search. Its query outlives the panel, so a jump to a result and a
   *  return to search finds the same list; opening it from a different
   *  conversation starts a fresh one. */
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchState, setSearchState] = useState<SearchState>({
    from: null,
    query: "",
    scope: "all",
  });
  function openSearch(from: string | null) {
    setSearchState((previous) =>
      previous.from === from
        ? previous
        : { from, query: "", scope: from === null ? "all" : "conversation" },
    );
    setSearchOpen(true);
  }
  // Owned here rather than by Timeline or Composer, because it is the one
  // piece of state they share: the bar's Reply action sets it, the
  // composer renders and consumes it. Reset on switching conversations --
  // a reply drafted in one thread must not attach to another.
  const [replyDraft, setReplyDraft] = useState<ReplyDraft | null>(null);
  // Edit shares the composer's context-bar slot, so the two are exclusive:
  // starting either clears the other.
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  // Reset during render, not in an effect. The composer is keyed by the
  // conversation (below), so a switch mounts a fresh one -- and a child's
  // mount effects run before its parent's effects. Reset in an effect, the
  // new composer mounted with the *old* edit draft and its own effect
  // copied that text into the field; the reset then cleared the edit bar
  // and left the text, which Enter sent to the new conversation as a
  // message. Adjusting state during render re-renders before any child
  // commits, so the new composer never sees the old draft.
  const [draftsFor, setDraftsFor] = useState(selected);
  if (draftsFor !== selected) {
    setDraftsFor(selected);
    setReplyDraft(null);
    setEditDraft(null);
  }
  const [muteBusy, setMuteBusy] = useState(false);
  const { conversations } = useConversations();
  const { hubs } = useHubs();
  const current = conversations.find((c) => c.id === selected);

  const departed = useDeparted(selected);

  // A details or pins panel is drawn only while its conversation is the
  // selected one and the account is still in it. The list alone does not say
  // the second: a stored conversation outlives leaving it (`useDeparted`).
  // When it stops being either -- the group was left or deleted elsewhere, a
  // profile card's "Message" moved the selection -- the flag is dropped here, during render, rather than left
  // set: a stale flag used to bring the panel back over the next conversation
  // selected (a DM got GroupDetails), and kept the shortcuts' `panelOpen`
  // true with nothing on screen.
  const groupDetailsShown =
    groupDetailsFor !== null &&
    current?.id === groupDetailsFor &&
    current.kind === "group" &&
    !departed;
  if (groupDetailsFor !== null && !groupDetailsShown) setGroupDetailsFor(null);
  const pinsShown =
    pinsFor !== null && current?.id === pinsFor && !!current.hubId && !departed;
  if (pinsFor !== null && !pinsShown) setPinsFor(null);

  const isDesktop = useIsDesktop();
  // Voice: the flag gates every affordance; the signals hook is the one
  // self-heal read (rings, open calls, room occupancy) for the whole tree.
  const features = useFeatures();
  const voiceState = useVoice();
  const { rings, occupancy, openCalls, dismissRing } = useVoiceSignals(
    session.user.id,
    features.voice,
  );
  usePhoneCallBridge({ rings, onDismiss: dismissRing });
  // The video stage: opened by the bar's "Show video", closed by the X, the
  // back gesture or Escape, and closed automatically when a call ends -- a
  // stage left open would otherwise cover the next conversation opened. It
  // shows in the thread area for the call's OWN conversation only, so
  // reading another thread during a call still shows that thread.
  // The call page's own open/closed, and nothing else's: it is deliberately
  // NOT gated on which conversation is selected any more. That gate is what
  // made a peer's camera unwatchable from anywhere but the call's own
  // thread (2026-09-08).
  const [callPageOpen, setCallPageOpen] = useState(false);
  useEffect(() => {
    if (voiceState.phase === "idle") setCallPageOpen(false);
  }, [voiceState.phase]);
  // Only the count; the list itself renders in Settings. Zero whenever the
  // announcements flag is off, so the dot is dark exactly when the feature is.
  const { unread: unreadAnnouncements } = useAnnouncements();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  // The account menu behind the header avatar, and the profile card any
  // surface may ask for (ui/profile.ts). Both are Popovers -- layers over
  // the current screen rather than screens -- so they are rendered on top
  // of whichever panel is showing, the early returns below included.
  // The anchor is captured from the click, not read from a ref during render.
  const [selfMenu, setSelfMenu] = useState<{ anchor: HTMLElement } | null>(null);
  const profileRequest = useProfileRequest();

  // The browser tab carries the total unread, the way every messenger's tab
  // does. Muted conversations are excluded -- for the count, mute means what
  // it means for push and for the collapsed-hub roll-up: not worth waking
  // anybody for. The store's own unread bookkeeping is untouched by mute.
  const unreadByConversation = useUnread(conversations, session.user.id);
  // The page's own title (index.html's), read once, so the count is put in
  // front of the product's name and taken off it again at sign-out. It said
  // "messenger" here, from before the rename, for as long as anyone was
  // signed in.
  const baseTitle = useRef(document.title).current;
  useEffect(() => {
    let total = 0;
    for (const conversation of conversations) {
      if (conversation.muted) continue;
      total += unreadByConversation.get(conversation.id) ?? 0;
    }
    document.title =
      total > 0 ? `(${total > 99 ? "99+" : total}) ${baseTitle}` : baseTitle;
    // The phone's icon badge is the same number, so the two cannot
    // disagree (native-push-plan §7.4: the client owns the badge, because
    // the server cannot tell an operation from a message). A no-op off the
    // phone shells.
    withNativePush((native) => native.setBadge(total));
    return () => {
      document.title = baseTitle;
    };
  }, [conversations, unreadByConversation, baseTitle]);
  // Signed out (the shell unmounts): no number left on the icon.
  useEffect(() => () => withNativePush((native) => native.setBadge(0)), []);

  // Native push on the phone shells (sync/native-push.ts): taps become open
  // requests, a push that lands while the process is alive syncs now, and
  // the engine stops posting its own notification while push owns the
  // alerts (row A-48). Once per sign-in; nothing here runs in a browser.
  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    withNativePush((native) => {
      if (cancelled) return;
      stop = native.startNativePush({
        onOpen: (open) =>
          requestOpen({ kind: open.kind, ...(open.ref ? { ref: open.ref } : {}) }),
        poke: () => sync.poke(),
        onState: (state) => sync.setNativePushOwnsAlerts(nativeOwnsAlerts(state)),
      });
    });
    return () => {
      cancelled = true;
      stop?.();
      sync.setNativePushOwnsAlerts(false);
    };
  }, []);
  // An explicit sign-out means this phone stops buzzing. The logout route
  // forgets its native tokens, but only when it gets there (it is best
  // effort and fails offline), so native push also queues them for the next
  // sign-in on this device to forget. A session that merely expired does
  // not come through here, and push stays on across it
  // (native-push-rules.ts `carryOver`). noteSignOut needs no session, so
  // the order against App's teardown does not matter.
  const signOut = (): void => {
    withNativePush((native) => native.noteSignOut());
    onSignOut();
  };

  // The screen shortcut takes the Share button's decision
  // (`voice.pressScreenShare`, rules.ts `decideScreenPress`), not a bare
  // toggle: where this transport opens no picker of its own -- the shell on
  // Windows -- sources come back, ours goes up and the share waits for a
  // choice. A bare toggle there asked the shell to share nothing in
  // particular and showed its refusal as the bar's error line. No anchor: a
  // keypress has no button, and the picker's Popover centres itself without
  // one.
  const [shortcutPicker, setShortcutPicker] = useState<ScreenSource[] | null>(null);
  // Gone with the call, not kept for the next one.
  if (shortcutPicker !== null && voiceState.phase !== "connected") setShortcutPicker(null);
  const shareFromShortcut = async (): Promise<void> => {
    const sources = await voice.pressScreenShare();
    if (!sources) return;
    // A ring paints over everything and holds Escape; a picker opened under
    // it would register above it on the back stack (see the note below).
    if (rings.length > 0) return;
    setShortcutPicker(sources);
  };

  // Global keys. Ctrl/Cmd+K opens the switcher from anywhere in the main
  // view, composer included; it stays out of the full-screen panels because
  // they early-return their own trees and the dialog could not render over
  // them. Escape is not here: it is the back stack's (ui/back.ts), and the
  // thread's share of it is the layer registered below.
  //
  // Both also stay out while the call page or a ring covers the screen.
  // Either one paints above what the shortcut would open -- Search is a
  // screen, the switcher and the thread it picks are in the main tree --
  // but the new layer would register *after* it, and the back stack's top
  // is the layer registered last. One Escape would then close something
  // nobody can see and leave the page or ring that is showing, which reads
  // as a dead key (review of W-103's fix, 2026-09-26). Paint order and
  // registration order have to agree for Escape to mean "the thing on top".
  const ringing = rings.length > 0;
  const coveredByCall = callPageOpen || ringing;

  // Every full-screen panel that replaces the main view (the early returns
  // below). Read by the shortcuts and by the read marker.
  const panelOpen =
    settingsOpen ||
    friendsOpen ||
    composeOpen ||
    groupDetailsShown ||
    hubDetailsFor !== null ||
    pinsShown ||
    searchOpen;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Ctrl/Cmd+Shift+M toggles the microphone while in a call. Escape
      // never hangs up -- leaving a call is a deliberate click.
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "m"
      ) {
        if (voiceState.phase !== "connected") return;
        event.preventDefault();
        void voice.toggleMic();
        return;
      }
      // Camera and screen, desktop only: a phone has no modifier keys, and
      // a screen cannot be shared from either webview at all (§8 of the
      // video plan). Both are no-ops where the transport or the grant does
      // not carry the source, rather than a shortcut that fails loudly.
      if (
        isDesktop &&
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        (event.key.toLowerCase() === "v" || event.key.toLowerCase() === "s")
      ) {
        if (voiceState.phase !== "connected") return;
        const camera = event.key.toLowerCase() === "v";
        const source = camera ? "camera" : "screen";
        if (!voiceState.grant?.sources.includes(source)) return;
        if (!voiceState.capabilities[source]) return;
        event.preventDefault();
        if (camera) {
          void voice.toggleCamera();
          return;
        }
        void shareFromShortcut();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        if (panelOpen || coveredByCall) return;
        event.preventDefault();
        setSwitcherOpen((open) => !open);
        return;
      }
      // Ctrl/Cmd+Shift+F searches the open conversation, or everything from
      // the list. Not plain Ctrl+F: in a browser tab that is the page's own
      // find, which still works on what the timeline has loaded.
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        if (panelOpen || coveredByCall) return;
        event.preventDefault();
        setSwitcherOpen(false);
        openSearch(selected);
        return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    isDesktop,
    selected,
    panelOpen,
    coveredByCall,
    // Read by shareFromShortcut, which the handler closes over.
    ringing,
    voiceState.grant,
    voiceState.capabilities,
    voiceState.phase,
  ]);

  // Back leaves the thread for the list -- and, being the bottom layer, is
  // the one that hands the app back to the system once the list is showing.
  // Desktop shows both panes, so there is nothing to back out of.
  //
  // Escape does the same on a phone with a keyboard, but not from inside a
  // text field (`"outside-fields"`): the composer usually has the caret, and
  // Escape there is the field's, not a request to lose the thread. Anything
  // opened over the thread -- a panel, the switcher, the call page -- is
  // above this layer and takes the key first.
  useBackLayer(!isDesktop && selected !== null, () => setSelected(null), {
    overlay: false,
    escape: "outside-fields",
  });

  // Only when a thread is actually on screen. Being selected is not enough:
  // a panel (Settings, Friends, Search, Pins, Compose, a group's or hub's
  // details) replaces the thread while `selected` stays set, and the call
  // page and an invite landing page cover it. Marking through any of those
  // sent read receipts for messages nobody saw and cleared their
  // notifications. When the cover goes the id comes back, and the hook's
  // effect marks what is now on screen.
  const threadOnScreen =
    !panelOpen &&
    !inviteToken &&
    !(features.voice && voiceState.phase === "connected" && callPageOpen);
  useMarkRead(threadOnScreen ? selected : null, session.user.id);

  // Open the newest conversation on first load, so the app does not start on
  // an empty panel when there is something to show.
  //
  // Desktop only. On a phone the two panes are two screens, and pre-selecting
  // means opening the app *inside* a thread with a back button as the only
  // clue that a list exists.
  //
  // Fires once per MOUNT, not once per isDesktop-becomes-true: `isDesktop` is
  // a width media query, and an iPhone in landscape is wider than `md`, so
  // without the ref below this effect re-ran on every rotation past the
  // breakpoint and wrote `selected` again. Rotating back to portrait then
  // left that selection standing -- the phone landed inside a thread it
  // never opened. The ref latches only once the selection actually happens
  // (conversations can still be loading when this first runs), so a genuine
  // first desktop load still works.
  const autoSelectedRef = useRef(false);
  useEffect(() => {
    if (autoSelectedRef.current) return;
    if (!isDesktop) return;
    if (selected !== null || !conversations[0]) return;
    autoSelectedRef.current = true;
    setSelected(conversations[0].id);
  }, [conversations, selected, isDesktop]);

  // Something outside the page asked for a conversation (ui/open-request.ts):
  // a tapped push today, the phone-calls plan's Answer later. A push names
  // the conversation by this device's opaque reference, so it is resolved
  // against the list -- and held until the list has it, because a cold-start
  // tap arrives before the first sync. Whatever panel is open, the
  // conversation (or, for a contact notification, Friends) is where the
  // person asked to go.
  const openRequest = useOpenRequest();
  useEffect(() => {
    if (!openRequest) return;
    if (isStale(openRequest, Date.now())) {
      consumeOpen(openRequest);
      return;
    }
    const closePanels = (): void => {
      setSettingsOpen(false);
      setComposeOpen(false);
      setGroupDetailsFor(null);
      setHubDetailsFor(null);
      setPinsFor(null);
      setSearchOpen(false);
      setSwitcherOpen(false);
    };
    const openConversation = (id: string): void => {
      console.info(`open-request resolved ${id}`);
      closePanels();
      setFriendsOpen(false);
      setSelected(id);
      consumeOpen(openRequest);
    };

    if (openTarget(openRequest.kind) === "friends") {
      closePanels();
      setFriendsOpen(true);
      consumeOpen(openRequest);
      return;
    }
    if (openRequest.conversationId) {
      openConversation(openRequest.conversationId);
      return;
    }
    const ref = openRequest.ref;
    if (!ref) {
      consumeOpen(openRequest);
      return;
    }
    const ids = conversations.map((conversation) => conversation.id);
    if (ids.length === 0) return;
    let cancelled = false;
    withNativePush(async (native) => {
      const id = await native.resolveRef(ref, ids);
      // Not in the list yet: the next list change tries again.
      if (!cancelled && id !== null) openConversation(id);
    });
    return () => {
      cancelled = true;
    };
  }, [openRequest, conversations]);

  // The channel's hub-side settings and the viewer's role, from the hubs
  // summary the engine keeps -- the mirror of the server's matrix, for
  // showing controls; the server enforces for real.
  const currentHub = hubs.find((hub) => hub.id === current?.hubId);
  const channelInfo = currentHub?.channels.find(
    (channel) => channel.id === selected,
  );
  const canModerate =
    currentHub !== undefined && currentHub.role !== "member";
  const restricted =
    channelInfo?.posting === "moderators" && !canModerate;

  /**
   * The jump half of search and pins: store the archived message locally (a
   * public channel's payload is handed over readable), pull a little context
   * around it, then open the channel scrolled to it. A private pin carries
   * no payload; the jump then shows whatever this device already holds.
   */
  async function jumpToArchived(target: {
    conversationId: string;
    messageId: string;
    payload: string | null;
    senderUserId: string;
    senderDeviceId: string;
    sentAt: string;
  }): Promise<void> {
    if (target.payload !== null) {
      await store.putMessages([
        {
          messageId: target.messageId,
          conversationId: target.conversationId,
          senderUserId: target.senderUserId,
          senderDeviceId: target.senderDeviceId,
          protocolVersion: PROTOCOL_PUBLIC,
          payload: decodeBase64(target.payload),
          sentAt: target.sentAt,
        },
      ]);
      try {
        const [older, newer] = await Promise.all([
          fetchArchive({
            conversationId: target.conversationId,
            cursor: target.messageId,
            limit: 25,
          }),
          fetchArchive({
            conversationId: target.conversationId,
            after: target.messageId,
            limit: 25,
          }),
        ]);
        const context = [...older.entries, ...newer.entries]
          .filter((entry) => entry.protocolVersion === PROTOCOL_PUBLIC)
          .map((entry) => ({
            messageId: entry.messageId,
            conversationId: entry.conversationId,
            senderUserId: entry.senderUserId,
            senderDeviceId: entry.senderDeviceId,
            protocolVersion: entry.protocolVersion,
            payload: decodeBase64(entry.payload),
            sentAt: entry.sentAt,
          }));
        if (context.length > 0) await store.putMessages(context);
      } catch {
        // Context is a nicety; the hit itself is already stored.
      }
      sync.notifyMessagesChanged([target.conversationId]);
    }
    setSelected(target.conversationId);
    setJumpTarget(target.messageId);
  }

  /**
   * Mutation + refresh, the same shape as GroupDetails' saveTitle/removeOne:
   * call the endpoint, then nudge the conversation list so the toggle's new
   * state is what the store reports, rather than optimistically flipping
   * local state that a failed request would leave wrong.
   */
  async function toggleMute(conversationId: string, muted: boolean): Promise<void> {
    setMuteBusy(true);
    try {
      if (muted) await unmuteConversation(conversationId);
      else await muteConversation(conversationId);
      sync.invalidateConversations();
    } catch (caught) {
      console.warn("mute toggle failed", caught);
    } finally {
      setMuteBusy(false);
    }
  }

  // Nothing resets the selection any more, on purpose.
  //
  // It used to, to rescue a phone from a thread pane with no way out. That was
  // treating the symptom: the pane is now driven by the selected *id*, which
  // is all the timeline and composer ever needed, so it renders -- with its
  // back button -- whether or not the metadata has arrived. `current` is only
  // consulted for the title.
  //
  // Which matters most in the case that produced the bug: starting a new
  // conversation selects an id the list has not been refreshed with yet, and
  // on a brand new account the list is empty, so the old guard
  // (`conversations.length > 0`) declined to rescue exactly the person who
  // most needed rescuing.

  // One pane at a time below md, both above it. Rendered rather than hidden:
  // the list and the thread each hold a subscription per conversation, and
  // there is no reason to run the one nobody can see.
  const showList = isDesktop || selected === null;
  const showThread = isDesktop || selected !== null;

  const overlays = (
    <>
      {profileRequest && (
        <ProfileCard
          request={profileRequest}
          session={session}
          onClose={closeProfile}
          onOpenConversation={(id) => {
            closeProfile();
            // Whatever panel the card was opened over -- the call page
            // included -- the conversation is the destination now.
            setCallPageOpen(false);
            setFriendsOpen(false);
            setGroupDetailsFor(null);
            setHubDetailsFor(null);
            setComposeOpen(false);
            setSelected(id);
          }}
          onOpenSettings={() => {
            closeProfile();
            setCallPageOpen(false);
            setSettingsOpen(true);
          }}
        />
      )}
      {selfMenu && (
        <SelfMenu
          anchor={selfMenu.anchor}
          session={session}
          unreadAnnouncements={unreadAnnouncements}
          onClose={() => setSelfMenu(null)}
          onOpenSettings={() => {
            setSelfMenu(null);
            setSettingsOpen(true);
          }}
          onSignOut={signOut}
        />
      )}
    </>
  );
  /**
   * Every screen, with the call around it.
   *
   * The call bar and the call page live here rather than inside the main
   * return because a call is not a property of the screen you happen to be
   * on. Until 2026-09-08 they were: the bar sat after the early returns
   * below, so opening Settings mid-call hid the call completely -- no
   * hang-up, no mute, no indication it was still running -- and the video
   * stage additionally required the call's own conversation to be
   * selected, so walking back to the list made somebody's camera vanish.
   * Both were reported as "the peer cannot start viewing the video".
   *
   * The page is rendered after the overlays and paints over them, which is
   * the right order: a profile card opened from a call belongs *under* the
   * call, and dismissing the page should not dismiss the card.
   */
  // The call's own conversation, which is not necessarily the selected one.
  const callConversation = conversations.find((c) => c.id === voiceState.conversationId);
  const callTitle = callConversation
    ? conversationTitle(callConversation, session.user.id)
    : "Call";

  const withChrome = (screen: ReactNode) => (
    <>
      <div className="flex h-full flex-col">
        {features.voice && (
          <CallBar
            conversations={conversations}
            selfUserId={session.user.id}
            onOpenCall={() => setCallPageOpen(true)}
          />
        )}
        <div className="min-h-0 flex-1">{screen}</div>
      </div>
      {overlays}
      {/* The one-time push offer on a phone shell (D4: kept, 2026-09-29).
          Before the call page and the ring, so both paint over it. */}
      <NotificationNudge deviceId={session.device.id} />
      {/* The picture-in-picture element: here rather than in the call page,
          so the window outlives the page (ui/voice/PipHost.tsx). */}
      {features.voice && <PipHost />}
      {features.voice && voiceState.phase === "connected" && callPageOpen && (
        <CallPage
          state={voiceState}
          title={callTitle}
          selfName={session.user.displayName}
          selfUserId={session.user.id}
          onClose={() => setCallPageOpen(false)}
        />
      )}
      {/* The screen shortcut's picker: after the call page, which it was
          opened over and must paint above, and before the ring. */}
      {shortcutPicker && voiceState.phase === "connected" && (
        <ScreenPicker
          sources={shortcutPicker}
          anchor={null}
          grant={voiceState.grant?.screen ?? null}
          onCancel={() => setShortcutPicker(null)}
          onConfirm={(choice) => {
            setShortcutPicker(null);
            void voice.setScreenShareEnabled(true, choice);
          }}
        />
      )}
      {/*
        An incoming call rings over every screen too, and for the same
        reason the bar does: it used to render only in the main return, so
        a call arriving while somebody was in Settings or a hub panel was
        invisible and simply went unanswered.

        Last, so that it paints over everything already open. The overlays
        are z-50 like the sheet, and at equal z the later sibling wins; the
        sheet used to come first, so a profile card or the account menu open
        when a call arrived was drawn over the ring while the ring's layer
        was the back stack's top, and Escape -- which the ring holds -- could
        not close the card that was showing (review of W-64b, 2026-09-26).
        The sheet's backdrop takes every click, so nothing new can open over
        it by pointer, and the keyboard shortcuts stand down while it rings.
      */}
      {rings[0] && (
        <IncomingCall
          ring={rings[0]}
          conversation={conversations.find((c) => c.id === rings[0]!.conversationId)}
          selfUserId={session.user.id}
          onDismiss={dismissRing}
        />
      )}
    </>
  );

  if (inviteToken) {
    // The one screen without the call chrome: an invite landing page is
    // reached before there is an app around it.
    return (
      <JoinInvite
        token={inviteToken}
        onDone={(channelId) => {
          onInviteHandled();
          if (channelId) setSelected(channelId);
        }}
      />
    );
  }

  if (pinsShown && current?.hubId) {
    return withChrome(
      <PinsPanel
        hubId={current.hubId}
        conversationId={current.id}
        canModerate={canModerate}
        onClose={() => setPinsFor(null)}
        onJump={(pin) => {
          setPinsFor(null);
          void jumpToArchived({
            conversationId: pin.conversationId,
            messageId: pin.messageId,
            payload: pin.payload,
            senderUserId: pin.senderUserId,
            senderDeviceId: pin.senderDeviceId,
            sentAt: pin.sentAt,
          });
        }}
      />
    );
  }

  if (searchOpen) {
    return withChrome(
      <SearchPanel
        conversations={conversations}
        selfUserId={session.user.id}
        state={searchState}
        onStateChange={setSearchState}
        onClose={() => setSearchOpen(false)}
        onOpenHub={(hubId) => {
          setSearchOpen(false);
          setHubDetailsFor(hubId);
        }}
        onJump={(hit) => {
          setSearchOpen(false);
          // Already stored -- it was found in the store -- so the jump is the
          // no-payload path: select the conversation and scroll to the id.
          void jumpToArchived({
            conversationId: hit.conversationId,
            messageId: hit.messageId,
            payload: null,
            senderUserId: hit.senderUserId,
            senderDeviceId: hit.senderDeviceId,
            sentAt: hit.sentAt,
          });
        }}
      />
    );
  }

  if (composeOpen) {
    return withChrome(
      <Compose
        session={session}
        canCreateHubs={features.hubs}
        onClose={() => setComposeOpen(false)}
        onOpened={(id) => {
          setSelected(id);
          setComposeOpen(false);
        }}
      />
    );
  }

  if (friendsOpen) {
    return withChrome(
      <Friends
        onClose={() => setFriendsOpen(false)}
        onOpenConversation={(id) => {
          setSelected(id);
          setFriendsOpen(false);
        }}
      />
    );
  }

  if (settingsOpen) {
    return withChrome(
      <Settings
        session={session}
        onClose={() => setSettingsOpen(false)}
        // Revoking this device already invalidated the session server-side, so
        // the only honest thing left is the same local teardown as a sign-out.
        onSignedOut={signOut}
      />
    );
  }

  if (groupDetailsShown && current) {
    return withChrome(
      <GroupDetails
        conversation={current}
        selfUserId={session.user.id}
        onClose={() => setGroupDetailsFor(null)}
      />
    );
  }

  if (hubDetailsFor !== null) {
    return withChrome(
      <HubDetails
        hubId={hubDetailsFor}
        selfUserId={session.user.id}
        onClose={() => setHubDetailsFor(null)}
        onOpenChannel={(conversationId, jumpToHit) => {
          setHubDetailsFor(null);
          if (jumpToHit) {
            void jumpToArchived({
              conversationId,
              messageId: jumpToHit.messageId,
              payload: jumpToHit.payload,
              senderUserId: jumpToHit.senderUserId,
              senderDeviceId: jumpToHit.senderDeviceId,
              sentAt: jumpToHit.sentAt,
            });
          } else {
            setSelected(conversationId);
          }
        }}
      />
    );
  }

  return withChrome(
    <div className="flex h-full flex-col bg-neutral-50 dark:bg-neutral-950">
      {/* The app header is the LIST's header: a title and a few controls
          (compose, search, friends, the account menu), the shape a phone
          expects, instead of the row of webpage links this used to be. On a
          phone with a thread open it does not render at all -- the thread's
          own header is the only chrome -- which is what `showList` already
          means. Sign out left this row for the account menu and the bottom
          of Settings; it is a rare act and was sitting on the most valuable
          row of the screen. */}
      {showList && (
        <header className="flex items-center justify-between border-b border-neutral-200 bg-white py-2 pl-4 pr-2 dark:border-neutral-800 dark:bg-neutral-900">
          <span className="text-lg font-bold tracking-tight text-neutral-900 dark:text-neutral-100">
            Chats
          </span>
          <span className="flex items-center gap-1">
            {/* Compose first: the header's primary act, and the phone
                convention (iMessage, Signal) puts the new-message pencil
                at the right edge of the list's title bar. */}
            <IconButton label="New conversation" onClick={() => setComposeOpen(true)}>
              <ComposeIcon />
            </IconButton>
            <IconButton label="Search messages" onClick={() => openSearch(null)}>
              <SearchIcon />
            </IconButton>
            <IconButton label="Friends" onClick={() => setFriendsOpen(true)}>
              <UsersIcon />
            </IconButton>
            {/* The account menu (SelfMenu), not Settings directly: the
                frequent acts -- see and set your status, get to Settings --
                are a layer, and the settings page is behind one more tap.
                Your own status dot sits bottom-right, the announcement dot
                top-right, so the two never share a corner. */}
            <button
              onClick={(event) => setSelfMenu({ anchor: event.currentTarget })}
              aria-label={
                unreadAnnouncements > 0
                  ? `Account — ${unreadAnnouncements} unread ${
                      unreadAnnouncements === 1 ? "announcement" : "announcements"
                    }`
                  : "Account"
              }
              aria-haspopup="dialog"
              aria-expanded={selfMenu !== null}
              className="relative rounded-full p-1 transition-opacity hover:opacity-80"
            >
              <span className="relative block">
                <SelfStatusDot>
                  <UserAvatar
                    size="sm"
                    name={session.user.displayName}
                    userId={session.user.id}
                    hue={session.user.avatarHue}
                    avatarKey={session.user.avatarKey}
                  />
                </SelfStatusDot>
              </span>
              {unreadAnnouncements > 0 && (
                <span className="absolute right-0 top-0 block h-2.5 w-2.5 rounded-full border-2 border-white bg-accent-600 dark:border-neutral-900" />
              )}
            </button>
          </span>
        </header>
      )}

      <StatusLine />
      <UpdateBanner />

      <div className="flex min-h-0 flex-1">
        {showList && (
          <ConversationList
            session={session}
            conversations={conversations}
            hubs={hubs}
            unread={unreadByConversation}
            selected={selected}
            onSelect={setSelected}
            onOpenHub={setHubDetailsFor}
            voiceOccupancy={occupancy}
          />
        )}

        {showThread && (
          <main className="flex min-w-0 flex-1 flex-col bg-white motion-safe:animate-panel-in dark:bg-neutral-900">
            {selected !== null ? (
              <>
                <div className="flex items-center gap-2 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
                  {!isDesktop && (
                    <BackButton
                      onClick={() => setSelected(null)}
                      label="Back to conversations"
                    />
                  )}
                  {current && (() => {
                    // In a 1:1 the header avatar IS the other person, so it
                    // opens their card. A group's avatar stays inert, at any
                    // size -- its details are behind the Details button.
                    const other = directPeer(current, session.user.id);
                    const avatar = (
                      <UserAvatar
                        size="sm"
                        name={conversationTitle(current, session.user.id)}
                        userId={avatarSeed(current, session.user.id)}
                        hue={avatarHue(current, session.user.id)}
                        avatarKey={avatarKey(current, session.user.id)}
                      />
                    );
                    return other ? (
                      <button
                        type="button"
                        aria-label={`View ${other.displayName || other.username}'s profile`}
                        onClick={(event) =>
                          openProfile({
                            userId: other.userId,
                            anchor: event.currentTarget,
                            hint: {
                              displayName: other.displayName || other.username,
                              username: other.username,
                              avatarHue: other.avatarHue,
                              avatarKey: other.avatarKey,
                            },
                          })
                        }
                        className="shrink-0 rounded-full transition-opacity hover:opacity-80"
                      >
                        {avatar}
                      </button>
                    ) : (
                      avatar
                    );
                  })()}
                  <span className="min-w-0 flex-1 truncate">
                    <span className="flex items-center gap-1.5 text-sm font-medium text-neutral-900 dark:text-neutral-100">
                      <span className="min-w-0 truncate">
                        {current?.kind === "channel" && (
                          <span className="mr-0.5 text-neutral-400 dark:text-neutral-500">
                            {current.channelKind === "voice" ? (
                              <HeadphonesIcon className="inline h-3.5 w-3.5 align-[-2px]" />
                            ) : (
                              "#"
                            )}
                          </span>
                        )}
                        {channelInfo?.posting === "moderators" && (
                          <LockIcon className="mr-0.5 inline h-3.5 w-3.5 align-[-2px] text-neutral-400 dark:text-neutral-500" />
                        )}
                        {current
                          ? conversationTitle(current, session.user.id)
                          : "Conversation"}
                      </span>
                      {current?.hubVisibility &&
                        current.hubVisibility !== "private" && (
                          <ClassPill label={classLabel(current.hubVisibility)} />
                        )}
                    </span>
                    {channelInfo?.topic && (
                      <span className="block truncate text-[0.6875rem] text-neutral-500 dark:text-neutral-400">
                        {channelInfo.topic}
                      </span>
                    )}
                    {!departed && (
                      <Presence
                        conversationId={selected}
                        conversation={current}
                      />
                    )}
                  </span>
                  {features.voice && current && current.kind !== "channel" && !departed && (
                    <CallButton
                      conversation={current}
                      openCall={openCalls.get(current.id)}
                    />
                  )}
                  {current && current.channelKind !== "voice" && (
                    <IconButton
                      label="Search this conversation"
                      onClick={() => openSearch(current.id)}
                      className="shrink-0"
                    >
                      <SearchIcon />
                    </IconButton>
                  )}
                  {current?.kind === "channel" && current.hubId && (
                    <IconButton
                      label="Pinned messages"
                      onClick={() => setPinsFor(selected)}
                      className="shrink-0"
                    >
                      <PinIcon />
                    </IconButton>
                  )}
                  {current && !departed && (
                    <IconButton
                      label={current.muted ? "Unmute conversation" : "Mute conversation"}
                      onClick={() => toggleMute(current.id, current.muted)}
                      disabled={muteBusy}
                      className="shrink-0"
                    >
                      {current.muted ? <BellOffIcon /> : <BellIcon />}
                    </IconButton>
                  )}
                  {current?.kind === "group" && !departed && (
                    <Button
                      variant="ghost"
                      onClick={() => setGroupDetailsFor(current.id)}
                      className="shrink-0"
                    >
                      Details
                    </Button>
                  )}
                  {current?.kind === "channel" && current.hubId && (
                    <Button
                      variant="ghost"
                      onClick={() => setHubDetailsFor(current.hubId!)}
                      className="shrink-0"
                    >
                      Hub
                    </Button>
                  )}
                </div>
                {current?.channelKind === "voice" ? (
                  <VoiceRoom
                    conversation={current}
                    occupants={occupancy.get(current.id) ?? []}
                    selfUserId={session.user.id}
                    canModerate={canModerate}
                  />
                ) : (
                  <>
                <Timeline
                  conversationId={selected}
                  session={session}
                  conversation={current}
                  onReply={(draft) => {
                    setEditDraft(null);
                    setReplyDraft(draft);
                  }}
                  onEdit={(draft) => {
                    setReplyDraft(null);
                    setEditDraft(draft);
                  }}
                  moderation={
                    current?.kind === "channel" && current.hubId && canModerate
                      ? {
                          hubId: current.hubId,
                          // Moderator deletion is server-enforced wherever
                          // the server can read the message -- both readable
                          // classes, not just the joinable one.
                          isPublic: isServerReadable(current.hubVisibility),
                        }
                      : undefined
                  }
                  canPost={!restricted && !departed}
                  jumpTo={jumpTarget}
                  onJumped={() => setJumpTarget(null)}
                />
                <TypingLine
                  conversationId={selected}
                  conversation={current}
                />
                {departed ? (
                  // Kept, because being removed does not take back what was
                  // sent to you; but nothing sent from here can arrive.
                  <div className="border-t border-neutral-200 p-3 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:text-neutral-400">
                    {current?.kind === "group"
                      ? "You are no longer in this group. You can still read what was sent while you were."
                      : "This conversation is no longer available. You can still read what was sent here."}
                  </div>
                ) : restricted ? (
                  <div className="border-t border-neutral-200 p-3 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:text-neutral-400">
                    Only moderators can post in this channel.
                  </div>
                ) : (
                  <Composer
                    // One composer per conversation. Without the key the
                    // desktop kept a single instance across switches (both
                    // panes stay up, so the tree's shape never changed) and
                    // the typed text, the picked attachments and the busy
                    // spinner followed you into the next conversation -- a
                    // photo picked in one thread was sent to another. A
                    // phone always remounted here, because leaving a thread
                    // unmounts its pane; this gives the desktop the same.
                    // An in-flight send survives the remount by design
                    // (sending.ts), and writes nothing into the new one.
                    key={selected}
                    conversationId={selected}
                    publicChannel={isServerReadable(current?.hubVisibility)}
                    members={(current?.members ?? [])
                      .filter((member) => member.userId !== session.user.id)
                      .map((member) => ({
                        userId: member.userId,
                        name: member.displayName || member.username,
                        username: member.username,
                      }))}
                    slowmodeSeconds={
                      canModerate ? null : (channelInfo?.slowmodeSeconds ?? null)
                    }
                    gifsEnabled={features.gifs}
                    reply={replyDraft}
                    onClearReply={() => setReplyDraft(null)}
                    edit={editDraft}
                    onClearEdit={() => setEditDraft(null)}
                  />
                )}
                  </>
                )}
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-sm text-neutral-500 dark:text-neutral-400">
                Pick a conversation, or start a new one.
              </div>
            )}
          </main>
        )}
      </div>

      {switcherOpen && (
        <QuickSwitcher
          conversations={conversations}
          hubs={hubs}
          selfId={session.user.id}
          onPick={setSelected}
          onClose={() => setSwitcherOpen(false)}
        />
      )}
    </div>,
  );
}
