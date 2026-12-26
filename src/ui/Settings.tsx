// Account settings.
//
// A full-screen panel rather than a route, because the app has no router and
// adding one for a single screen would be more machinery than the screen. It
// also happens to be the right shape on a phone, where a settings *page* is
// what people expect anyway.

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactElement,
} from "react";
import {
  ApiError,
  changeAvatarColor,
  changeBio,
  changeDisplayName,
  fetchAccountSettings,
  fetchAttachmentUsage,
  fetchDevices,
  removeAvatar,
  resendVerification,
  revokeDevice,
  setEmail,
  setReadReceipts,
  setDmPolicy,
  type DmPolicy,
  uploadAvatar,
  type AccountDevice,
  type AttachmentUsage,
} from "../api/client";
import { markAvatarHue, markAvatarKey, type StoredSession } from "../api/session";
import { SHELL } from "../api/shell";
import {
  changePasswordWithRewrap,
  regenerateRecoveryCode,
} from "../crypto/account";
import { KeysError } from "../crypto/keys";
import {
  clearDiagnostics,
  readDiagnostics,
} from "../diagnostics";
import { APP_VERSION } from "../sync/engine";
import {
  availability as pushAvailability,
  disable as disablePush,
  enable as enablePush,
  isSubscribed,
  nativePushAvailableHere,
  withNativePush,
  type PushState,
} from "../sync/push";
import type { NativePushState } from "../sync/native-push-rules";
import {
  loadNotificationPrefs,
  saveNotificationPrefs,
  subscribeNotificationPrefs,
} from "../sync/native-push-prefs";
import { useAnnouncements, useAvatarUrl } from "./hooks";
import { SIGN_OUT_CONFIRM, useConfirmedSignOut } from "./sign-out";
import { prepareAvatar } from "./media";
import { HuePicker } from "./HuePicker";
import { RecoveryCodeScreen } from "./RecoveryCodeScreen";
import { ShellLogSection } from "./ShellLogSection";
import {
  linkPreviewsEnabled,
  setLinkPreviewsEnabled,
  subscribeLinkPreviews,
} from "./link-preview";
import { useLinkPreviewSupported } from "./useDraftPreview";
import {
  TEXT_SCALES,
  TEXT_SCALE_LABELS,
  applyTextScale,
  storedScale,
  type TextScale,
} from "./text-scale";
import {
  THEME_CHOICES,
  THEME_LABELS,
  chooseTheme,
  currentTheme,
  parseChoice,
  subscribeTheme,
} from "./theme";
import { VoiceSettings } from "./voice/VoiceSettings";
import {
  Avatar,
  Button,
  ErrorText,
  Input,
  LoadingLine,
  Note,
  Panel,
  PanelSection,
  Select,
  useConfirm,
} from "./kit";


/**
 * Stamped at build time the same way BUILD_COMMIT is (see sync/engine.ts) --
 * a bare VITE_-prefixed env var Vite embeds automatically, set via
 * client/Dockerfile and docker-compose.prod.yml. Unset by default, which is
 * what keeps dev and an unconfigured instance clean: no monetization ask
 * unless the operator deliberately configures one.
 */
const TIP_URL: string | undefined = import.meta.env["VITE_TIP_URL"];

/**
 * What the stall detector and the crypto timer have seen.
 *
 * In Settings because it has to be readable AFTER a freeze -- nothing can
 * be read off a screen that has stopped repainting, so the findings are
 * written to localStorage as they happen and looked at later. Hidden
 * entirely when there is nothing to report, which for a healthy client is
 * always: this is an instrument, not a feature, and an empty panel section
 * inviting people to worry about their phone is not worth the space.
 *
 * Copy puts the whole record on the clipboard, because the useful thing to
 * do with it is paste it into a message. `navigator.clipboard` needs a user
 * gesture on iOS, which a button press is.
 */
function DiagnosticsSection() {
  const [data, setData] = useState(() => readDiagnostics());
  const [copied, setCopied] = useState(false);

  if (data.stallCount === 0 && data.slowCallCount === 0) return null;

  const worstStall = data.stalls[0];
  const worstCall = data.slowCalls[0];

  return (
    <PanelSection
      title="Diagnostics"
      description="Recorded while the app was open. Useful when it has frozen or felt slow."
    >
      <dl className="space-y-1 text-sm text-neutral-700 dark:text-neutral-200">
        {worstStall && (
          <div className="flex justify-between gap-3">
            <dt className="text-neutral-500 dark:text-neutral-400">
              Longest freeze
            </dt>
            <dd className="font-medium">
              {(worstStall.lateMs / 1000).toFixed(1)}s
              <span className="ml-1 font-normal text-neutral-500 dark:text-neutral-400">
                ({data.stallCount}&times;)
              </span>
            </dd>
          </div>
        )}
        {worstCall && (
          <div className="flex justify-between gap-3">
            <dt className="text-neutral-500 dark:text-neutral-400">
              Slowest crypto call
            </dt>
            <dd className="wrap-anywhere text-right font-medium">
              {(worstCall.ms / 1000).toFixed(1)}s
              <span className="ml-1 font-mono text-xs font-normal text-neutral-500 dark:text-neutral-400">
                {worstCall.label}
              </span>
            </dd>
          </div>
        )}
      </dl>

      <div className="mt-3 flex gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            void navigator.clipboard
              .writeText(JSON.stringify(readDiagnostics(), null, 2))
              .then(() => {
                setCopied(true);
              })
              .catch(() => {
                // Denied or unavailable. The numbers above are still on
                // screen to read out by hand.
              });
          }}
        >
          {copied ? "Copied" : "Copy details"}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            clearDiagnostics();
            setData(readDiagnostics());
            setCopied(false);
          }}
        >
          Reset
        </Button>
      </div>
    </PanelSection>
  );
}

/** Only where the shell can make them; every client shows them regardless. */
function LinkPreviewSection() {
  const supported = useLinkPreviewSupported();
  const enabled = useSyncExternalStore(
    subscribeLinkPreviews,
    linkPreviewsEnabled,
    () => true,
  );
  if (!supported) return null;

  return (
    <PanelSection
      title="Link previews"
      description="When you send a link, this app fetches its title and picture and seals them in your message. The site sees a visit from this device; Wherry's server does not see the link."
    >
      <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
        <input
          type="checkbox"
          checked={enabled}
          onChange={() => setLinkPreviewsEnabled(!enabled)}
          className="h-4 w-4"
        />
        Make previews for links I send
      </label>
    </PanelSection>
  );
}

function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 * 1024 * 1024)
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function Settings({
  session,
  onClose,
  onSignedOut,
}: {
  session: StoredSession;
  onClose: () => void;
  /** Revoking the device you are on is a sign-out, and the app has to follow. */
  onSignedOut: () => void;
}) {
  const [displayName, setDisplayName] = useState(session.user.displayName);
  const [bio, setBio] = useState("");
  // ?? null because a session stored before the field existed has undefined.
  const [hue, setHue] = useState<number | null>(session.user.avatarHue ?? null);
  // Same ?? null as the hue: a session stored before the field existed.
  const [avatarKey, setAvatarKey] = useState<string | null>(
    session.user.avatarKey ?? null,
  );
  const [avatarBusy, setAvatarBusy] = useState(false);
  // Device-local, so it is read from storage rather than from the account:
  // see ui/text-scale.ts for why text size is not an account setting.
  const [textScale, setTextScale] = useState<TextScale>(() => storedScale());
  // Device-local too (ui/theme.ts), and subscribed rather than copied into
  // state because another tab can change it while this screen is open.
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const avatarInput = useRef<HTMLInputElement>(null);
  const avatarUrl = useAvatarUrl(session.user.id, avatarKey);
  const [receipts, setReceipts] = useState<boolean | null>(null);
  const [dmPolicy, setDmPolicyState] = useState<DmPolicy | null>(null);
  const [emailAddress, setEmailAddress] = useState("");
  const [emailVerified, setEmailVerified] = useState<boolean | null>(null);
  const [savedEmail, setSavedEmail] = useState<string | null>(null);
  const [devices, setDevices] = useState<AccountDevice[] | null>(null);
  const [usage, setUsage] = useState<AttachmentUsage | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Starts hidden rather than shown: this is a server-side flag specifically
  // so it can be turned off for people who should not see it, and defaulting
  // to visible until the fetch resolves would flash it at exactly them.
  const [tipJarEnabled, setTipJarEnabled] = useState(false);
  /** This account's camera ceiling outside any hub, or null for no camera
   *  anywhere -- what decides whether Settings shows a camera section at
   *  all. Advisory: the per-call token is what actually decides. */
  const [cameraLimit, setCameraLimit] = useState<{ maxHeight: number; maxFps: number } | null>(null);

  // The minimal announcements surface: a section that exists only while
  // there are announcements to show (the feature flag off means the engine
  // stored none, so this is dark exactly when the feature is). Its real
  // face is a UI-reform design question -- this is the framework's proof it
  // works, not the presentation.
  const { announcements, markSeen } = useAnnouncements();
  // The voice flags, from this panel's own /account/settings read below
  // rather than a useFeatures() of its own, which made a second identical
  // request on every open. Off until it answers, as useFeatures is.
  const [features, setFeatures] = useState({ voice: false, voiceQuality: false });

  // Bottom-of-page sign-out asks first, in the account menu's words
  // (ui/sign-out.ts), and so does the Devices row for this device, which is
  // the same action by way of the revoke route. "Revoke" on another device
  // does not ask, on purpose (see sign-out.ts).
  const { requestSignOut, signOutDialog } = useConfirmedSignOut(onSignedOut);
  const { confirm: confirmThisDeviceSignOut, confirmDialog: thisDeviceDialog } =
    useConfirm();
  // A recovery code just minted by RecoveryCodeSection, held only until the
  // person confirms they have written it down. Never persisted: leaving
  // Settings before Continue loses it, and the answer to that is to make
  // another one, which the section below always offers.
  const [issuedCode, setIssuedCode] = useState<string | null>(null);

  // Opening Settings with the section visible is what "seen" means. Keyed on
  // the newest id so a new announcement published while the panel is open is
  // marked too.
  const newestAnnouncement = announcements[0]?.id;
  useEffect(() => {
    if (newestAnnouncement) markSeen();
  }, [newestAnnouncement, markSeen]);

  useEffect(() => {
    void (async () => {
      try {
        const [settings, deviceList, attachmentUsage] = await Promise.all([
          fetchAccountSettings(),
          fetchDevices(),
          fetchAttachmentUsage(),
        ]);
        setDisplayName(settings.displayName);
        setBio(settings.bio ?? "");
        setHue(settings.avatarHue ?? null);
        setAvatarKey(settings.avatarKey ?? null);
        setReceipts(settings.readReceiptsEnabled);
        setDmPolicyState(settings.dmPolicy ?? null);
        setEmailAddress(settings.email ?? "");
        setSavedEmail(settings.email);
        setEmailVerified(settings.emailVerified);
        setDevices(deviceList.devices);
        setUsage(attachmentUsage);
        setTipJarEnabled(settings.features.tipJar);
        // Older servers answer no `voice` at all: off, never undefined.
        setFeatures({
          voice: settings.features.voice === true,
          voiceQuality: settings.features.voiceQuality === true,
        });
        setCameraLimit(
          settings.videoLimits?.sources.includes("camera")
            ? (settings.videoLimits.camera ?? null)
            : null,
        );
      } catch {
        setError("Could not load your settings.");
      }
    })();
  }, []);

  function report(caught: unknown, fallback: string): void {
    setNote(null);
    setError(caught instanceof ApiError ? caught.message : fallback);
  }

  async function submitBio(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const result = await changeBio(bio.trim() || null);
      setBio(result.bio ?? "");
      setNote(result.bio ? "Saved." : "Bio cleared.");
    } catch (caught) {
      report(caught, "Could not save that.");
    }
  }

  async function submitName(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const result = await changeDisplayName(displayName.trim());
      setDisplayName(result.displayName);
      // Said out loud because it is surprising otherwise: the name is carried
      // by conversation metadata, not by messages, so what other people see
      // updates when their client next refreshes rather than immediately.
      setNote("Saved. Other people will see it the next time their app syncs.");
    } catch (caught) {
      report(caught, "Could not save that name.");
    }
  }


  async function submitEmail(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      await setEmail(emailAddress.trim());
      setSavedEmail(emailAddress.trim());
      setEmailVerified(false);
      // Deliberately vague, because the server is deliberately vague: an
      // address somebody else already uses returns the same 204 as a fresh
      // one, so that this screen cannot be used to test whether an address is
      // registered. Promising "we sent you a link" would be a lie in that
      // case; "check your email" is true either way.
      setNote("Check that inbox for a confirmation link.");
    } catch (caught) {
      report(caught, "Could not save that address.");
    }
  }

  async function resend() {
    setError(null);
    try {
      await resendVerification();
      setNote("Sent again. The previous link no longer works.");
    } catch (caught) {
      report(caught, "Could not send that email.");
    }
  }

  /**
   * The picture is prepared in the browser -- cropped, scaled and encoded as
   * JPEG (ui/media.ts) -- rather than sent as picked. The server will only
   * accept a JPEG, because it serves these bytes back under that content
   * type, and a 4 MB phone photo has no business being uploaded to be drawn
   * at 40 pixels.
   */
  async function pickAvatar(file: File | undefined) {
    if (!file) return;
    setError(null);
    setNote(null);
    setAvatarBusy(true);
    try {
      const prepared = await prepareAvatar(file);
      if ("kind" in prepared) {
        setError(prepared.message);
        return;
      }
      const { avatarKey: key } = await uploadAvatar(prepared.bytes);
      setAvatarKey(key);
      // Keep the stored snapshot honest, exactly as the hue does: the header
      // avatar is drawn from it, and the account frame the server sends
      // covers this account's OTHER devices rather than this one.
      markAvatarKey(session, key);
      setNote("Saved. Other people will see it the next time their app syncs.");
    } catch (caught) {
      report(caught, "Could not save that picture.");
    } finally {
      setAvatarBusy(false);
    }
  }

  async function dropAvatar() {
    setError(null);
    setAvatarBusy(true);
    try {
      await removeAvatar();
      setAvatarKey(null);
      markAvatarKey(session, null);
      setNote("Picture removed.");
    } catch (caught) {
      report(caught, "Could not remove that picture.");
    } finally {
      setAvatarBusy(false);
    }
  }

  function pickTextScale(next: TextScale): void {
    setTextScale(next);
    // Applied to the document immediately -- there is nothing to save and
    // nothing to fail, so there is no note and no optimistic revert either.
    applyTextScale(next);
  }

  async function pickHue(next: number | null) {
    setError(null);
    const previous = hue;
    // Optimistic: the preview repaints on the tap, and reverts on failure.
    setHue(next);
    try {
      await changeAvatarColor(next);
      // Keep the stored session snapshot honest too, so the header avatar
      // is right on the next load rather than the next sign-in. The
      // in-memory App session updates on reload -- same lag the display
      // name already accepts.
      markAvatarHue(session, next);
      setNote("Saved. Other people will see it the next time their app syncs.");
    } catch (caught) {
      setHue(previous);
      report(caught, "Could not save that colour.");
    }
  }

  async function changeDmPolicy(next: DmPolicy) {
    const previous = dmPolicy;
    setError(null);
    setDmPolicyState(next);
    try {
      await setDmPolicy(next);
      setNote(null);
    } catch (caught) {
      setDmPolicyState(previous);
      report(caught, "Could not change that setting.");
    }
  }

  async function toggleReceipts(next: boolean) {
    setError(null);
    setReceipts(next);
    try {
      await setReadReceipts(next);
      setNote(null);
    } catch (caught) {
      setReceipts(!next);
      report(caught, "Could not change that setting.");
    }
  }

  async function revoke(device: AccountDevice) {
    setError(null);
    try {
      await revokeDevice(device.id);
      if (device.current) {
        // Revoking this device killed this session. Anything else the app does
        // from here would be a request that 401s.
        onSignedOut();
        return;
      }
      setDevices((await fetchDevices()).devices);
      setNote("That device has been signed out and will stop receiving messages.");
    } catch (caught) {
      report(caught, "Could not revoke that device.");
    }
  }

  if (issuedCode !== null) {
    // Registration's screen, inside the panel so Back still leaves Settings
    // the way it always does.
    return (
      <Panel title="Settings" onClose={onClose}>
        <RecoveryCodeScreen
          code={issuedCode}
          replacesOld
          onDone={() => {
            setIssuedCode(null);
            setError(null);
            setNote("New recovery code saved. The old one no longer works.");
          }}
        />
      </Panel>
    );
  }

  return (
    <Panel title="Settings" onClose={onClose}>
      <div>
        {(note || error) &&
          (error ? (
            <ErrorText className="px-4 py-2">{error}</ErrorText>
          ) : (
            <Note className="px-4 py-2">{note}</Note>
          ))}

        <PanelSection
          title="Display name"
          description={
            <>
              Signed in as{" "}
              <span className="font-mono">@{session.user.username}</span>
            </>
          }
        >
          <form onSubmit={submitName} className="flex gap-2">
            <Input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={60}
            />
            <Button
              type="submit"
              size="sm"
              disabled={displayName.trim().length === 0}
            >
              Save
            </Button>
          </form>
        </PanelSection>

        <PanelSection
          title="About"
          description="A line on your profile card, shown to anyone who can open it. Plain text the server can read, like your name."
        >
          <form onSubmit={submitBio} className="flex gap-2">
            <Input
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              maxLength={160}
              placeholder="Something about you"
            />
            <Button type="submit" size="sm">
              Save
            </Button>
          </form>
        </PanelSection>

        <PanelSection
          title="Profile picture"
          description="Shown to anyone who can see your name. Not encrypted."
        >
          <div className="flex items-center gap-3">
            <Avatar
              name={displayName || session.user.displayName}
              userId={session.user.id}
              hue={hue}
              src={avatarUrl}
              size="lg"
            />
            <div className="flex flex-wrap items-center gap-2">
              {/* Hidden input driven by a real Button, the composer's
                  pattern -- a styled <label> would be a second thing that
                  has to look like a button. */}
              <input
                ref={avatarInput}
                type="file"
                accept="image/*"
                className="hidden"
                onInput={(event) => {
                  const input = event.currentTarget;
                  const file = input.files?.[0];
                  // Cleared so picking the same file twice fires again --
                  // which is exactly what somebody does after a failure.
                  input.value = "";
                  void pickAvatar(file);
                }}
              />
              <Button
                type="button"
                size="sm"
                disabled={avatarBusy}
                onClick={() => avatarInput.current?.click()}
              >
                {avatarKey ? "Change" : "Choose"}
              </Button>
              {avatarKey && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={avatarBusy}
                  onClick={() => void dropAvatar()}
                >
                  Remove
                </Button>
              )}
            </div>
          </div>
        </PanelSection>

        <PanelSection
          title="Avatar colour"
          description="Yours on every device — it saves to your account, not this browser."
        >
          <div className="flex items-center gap-3">
            <Avatar
              name={displayName || session.user.displayName}
              userId={session.user.id}
              hue={hue}
            />
            <HuePicker
              seedId={session.user.id}
              hue={hue}
              onPick={(next) => void pickHue(next)}
            />
          </div>
        </PanelSection>

        <PanelSection
          title="Text size"
          description="For this device. Pinch-zoom is off in the app so the layout stays put; this is the way to make everything bigger."
        >
          <div className="flex flex-wrap items-center gap-2">
            {TEXT_SCALES.map((scale) => (
              <button
                key={scale}
                type="button"
                aria-pressed={textScale === scale}
                onClick={() => pickTextScale(scale)}
                className={`rounded-md border px-3 py-1.5 text-sm ${
                  textScale === scale
                    ? "border-accent-600 text-accent-700 dark:border-accent-400 dark:text-accent-300"
                    : "border-neutral-300 text-neutral-700 dark:border-neutral-700 dark:text-neutral-200"
                }`}
                // Each button is drawn at the size it selects, so the row is
                // its own preview -- and the whole screen behind it changes
                // the moment one is tapped, which is the real preview.
                style={{ fontSize: `${scale}rem` }}
              >
                {TEXT_SCALE_LABELS[scale]}
              </button>
            ))}
          </div>
        </PanelSection>

        <PanelSection
          title="Email"
          description="Used to sign in and to reset your password. Nothing else."
        >
          <form onSubmit={submitEmail} className="flex gap-2">
            <Input
              type="email"
              value={emailAddress}
              onChange={(e) => setEmailAddress(e.target.value)}
              placeholder="you@example.com"
            />
            <Button
              type="submit"
              size="sm"
              disabled={
                emailAddress.trim().length === 0 ||
                emailAddress.trim() === savedEmail
              }
            >
              Save
            </Button>
          </form>

          {savedEmail && emailVerified === false && (
            <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
              Not confirmed yet — until it is, this address cannot sign you in
              or reset your password.{" "}
              <button
                onClick={() => void resend()}
                className="underline underline-offset-2"
              >
                Send the link again
              </button>
            </p>
          )}

          {savedEmail && emailVerified && (
            <p className="mt-2 text-xs text-neutral-500 dark:text-neutral-400">
              Confirmed.
            </p>
          )}
        </PanelSection>

        <PasswordSection onDone={setNote} onError={setError} />

        <RecoveryCodeSection onIssued={setIssuedCode} />

        {dmPolicy !== null && (
          <PanelSection
            title="Who can message you"
            description="Who can start a new conversation with you or add you to a group. Conversations you are already in are not affected."
          >
            <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
              <Select
                value={dmPolicy}
                onChange={(e) => void changeDmPolicy(e.target.value as DmPolicy)}
                className="py-1 text-sm"
                aria-label="Who can message you"
              >
                <option value="everyone">Everyone</option>
                <option value="friends">Friends only</option>
              </Select>
            </label>
          </PanelSection>
        )}

        {/* Not in the phone shells: their status bar follows the phone's own
            setting, so a forced theme could leave the clock unreadable. */}
        {SHELL !== "ios" && SHELL !== "android" && (
          <PanelSection title="Appearance" description="On this device.">
            <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
              Theme
              <Select
                value={theme}
                onChange={(e) => chooseTheme(parseChoice(e.target.value))}
                className="py-1 text-sm"
              >
                {THEME_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {THEME_LABELS[choice]}
                  </option>
                ))}
              </Select>
            </label>
          </PanelSection>
        )}

        <PanelSection
          title="Read receipts"
          description="When off, other people cannot see how far you have read. You can still see theirs."
        >
          <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
            <input
              type="checkbox"
              checked={receipts ?? false}
              disabled={receipts === null}
              onChange={(e) => void toggleReceipts(e.target.checked)}
              className="h-4 w-4"
            />
            Let others see when I have read their messages
          </label>
        </PanelSection>

        <PanelSection
          title="Notifications"
          description={`This device: ${session.device.displayName}.`}
        >
          <NotificationSetting />
        </PanelSection>

        <LinkPreviewSection />

        {features.voice && (
          <PanelSection
            title="Voice"
            description="Calls and voice rooms, on this device."
          >
            <VoiceSettings
              canChooseQuality={features.voiceQuality}
              cameraLimit={cameraLimit}
            />
          </PanelSection>
        )}

        <PanelSection
          title="Devices"
          description="Revoking a device signs it out and stops it receiving new messages."
        >
          {devices === null ? (
            <LoadingLine className="text-xs" />
          ) : (
            <ul className="space-y-2">
              {devices.map((device) => (
                <li
                  key={device.id}
                  className="flex items-center justify-between gap-3"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm text-neutral-900 dark:text-neutral-100">
                      {device.displayName}
                      {device.current && (
                        <span className="ml-1 text-xs text-neutral-500">
                          · this device
                        </span>
                      )}
                    </span>
                    <span className="block truncate text-xs text-neutral-500 dark:text-neutral-400">
                      {device.revokedAt
                        ? "Revoked"
                        : device.lastSeenAt
                          ? `Last used ${new Date(device.lastSeenAt).toLocaleDateString()}`
                          : "Never used"}
                    </span>
                  </span>
                  {!device.revokedAt && (
                    <Button
                      variant="ghost-danger"
                      size="sm"
                      onClick={() => {
                        if (!device.current) {
                          void revoke(device);
                          return;
                        }
                        void confirmThisDeviceSignOut(SIGN_OUT_CONFIRM).then(
                          (ok) => {
                            if (ok) void revoke(device);
                          },
                        );
                      }}
                      className="shrink-0 hover:underline"
                    >
                      {device.current ? "Sign out" : "Revoke"}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </PanelSection>

        {usage && (
          <PanelSection
            title="Storage"
            description={`Attachments are deleted after ${usage.retentionDays} days.`}
          >
            <p className="text-sm text-neutral-700 dark:text-neutral-200">
              {bytes(usage.usedBytes)} of {bytes(usage.quotaBytes)} used ·{" "}
              {bytes(usage.maxBytes)} per file
            </p>
          </PanelSection>
        )}

        {announcements.length > 0 && (
          <PanelSection title="What's new">
            <ul className="space-y-5">
              {announcements.map((entry) => (
                <li key={entry.id}>
                  <p className="flex items-center gap-2">
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[0.625rem] font-medium uppercase tracking-wide ${
                        entry.kind === "release"
                          ? "bg-accent-50 text-accent-700 dark:bg-accent-950 dark:text-accent-100"
                          : "bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
                      }`}
                    >
                      {entry.kind === "release" ? "Release" : "News"}
                    </span>
                    <span className="truncate text-sm font-medium text-neutral-900 dark:text-neutral-100">
                      {entry.title}
                    </span>
                  </p>
                  <p className="mt-0.5 text-xs text-neutral-500 dark:text-neutral-400">
                    {new Date(entry.publishedAt).toLocaleDateString()}
                    {entry.version && ` · ${entry.version}`}
                  </p>
                  {/* The body is markdown by contract, shown as plain text
                      for now -- whether it deserves real rendering (and the
                      dependency that costs) is the reform's call. */}
                  <p className="mt-1 whitespace-pre-wrap wrap-anywhere text-sm text-neutral-700 dark:text-neutral-200">
                    {entry.body}
                  </p>
                </li>
              ))}
            </ul>
          </PanelSection>
        )}

        <DiagnosticsSection />

        <ShellLogSection />

        {TIP_URL && tipJarEnabled && (
          <PanelSection title="Support the project">
            <a
              href={TIP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-neutral-700 underline underline-offset-2 dark:text-neutral-200"
            >
              Open tip jar ↗
            </a>
          </PanelSection>
        )}

        {/* Last, where every app keeps it. It used to be a header link on the
            main screen -- prime space for the rarest action in the app. */}
        <div className="px-4 py-5">
          <Button variant="secondary" onClick={requestSignOut} className="w-full">
            Sign out
          </Button>
        </div>
        {/* Inside the Panel, as GroupDetails renders its confirm: the
            dialog's own back layer sits above the Panel's, so Escape or Back
            cancels only the question and leaves Settings open. */}
        {signOutDialog}
        {thisDeviceDialog}

        {/* Below sign-out, not beside it -- this is trivia, not a control.
            Absent entirely before tagging starts (APP_VERSION is "unknown"
            in dev and in any build the deploy pipeline did not produce),
            same convention as the tip jar section above hiding itself. */}
        {APP_VERSION !== "unknown" && (
          <p className="px-4 pb-4 text-center text-xs text-neutral-500 dark:text-neutral-400">
            Version {APP_VERSION}
          </p>
        )}
      </div>
    </Panel>
  );
}

function PasswordSection({
  onDone,
  onError,
}: {
  onDone: (note: string) => void;
  onError: (error: string) => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      // The rewrap variant keeps the account key's password wrap in step
      // with the new password -- see crypto/account.ts. Without it, the next
      // sign-in would land on the recovery-code screen for no reason.
      const { otherSessionsRevoked } = await changePasswordWithRewrap(
        current,
        next,
      );
      setCurrent("");
      setNext("");
      // The count is the reassurance somebody changing a password after a
      // scare is actually looking for.
      onDone(
        otherSessionsRevoked > 0
          ? `Password changed. ${otherSessionsRevoked} other session${
              otherSessionsRevoked === 1 ? " was" : "s were"
            } signed out.`
          : "Password changed.",
      );
    } catch (caught) {
      onError(
        caught instanceof ApiError
          ? caught.message
          : "Could not change your password.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <PanelSection
      title="Password"
      description="Changing it signs out every other device."
    >
      <form onSubmit={submit} className="space-y-2">
        <Input
          type="password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          placeholder="Current password"
          autoComplete="current-password"
        />
        <Input
          type="password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          placeholder="New password (at least 12 characters)"
          autoComplete="new-password"
        />
        <Button
          type="submit"
          size="sm"
          loading={busy}
          disabled={current.length === 0 || next.length < 12}
        >
          Change password
        </Button>
      </form>
    </PanelSection>
  );
}

/**
 * "Make a new recovery code": for somebody who lost theirs, never wrote it
 * down, or left the app while it was on screen. The password is asked for
 * because the server requires it to replace the key row (and because a
 * borrowed, signed-in laptop must not be enough to swap the code that
 * restores history). What it costs -- the old code stops working at once --
 * is said before the button that does it, not after.
 */
function RecoveryCodeSection({
  onIssued,
}: {
  onIssued: (code: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function close() {
    setOpen(false);
    setPassword("");
    setError(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { recoveryCode } = await regenerateRecoveryCode(password);
      close();
      onIssued(recoveryCode);
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : caught instanceof KeysError && caught.code === "WRONG_SECRET"
            ? // No local key, and the password did not open the wrap: a
              // mistyped password, or a key this device never unlocked.
              "That password did not unlock your account key. Check it and try again."
            : "Could not make a new recovery code.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <PanelSection
      title="Recovery code"
      description="Brings your message history back after a password reset. Making a new one stops the old one working immediately."
    >
      {open ? (
        <form onSubmit={submit} className="space-y-2">
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Current password"
            autoComplete="current-password"
            autoFocus
          />
          {error && <ErrorText>{error}</ErrorText>}
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              loading={busy}
              disabled={password.length === 0}
            >
              Replace recovery code
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={close}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
          Make a new recovery code
        </Button>
      )}
    </PanelSection>
  );
}

/**
 * The notification toggle, and an explanation when it cannot be one.
 *
 * Never asks on load. A permission prompt that arrives before somebody knows
 * what the app is gets refused, and a refusal on iOS is permanent from the
 * page's side -- only the browser's own settings can undo it. So this is a
 * button, and the prompt happens when it is pressed.
 *
 * It lived in the conversation list's footer until the stage-2 shell work
 * (docs/ui-reform-plan.md); a per-device capability is a setting, and the
 * list's footer was debug chrome on the app's most valuable screen.
 */
function NotificationSetting() {
  // A phone shell asks APNs/FCM through the wherry-push plugin instead of
  // the browser's push service, which never delivers to a webview.
  if (nativePushAvailableHere()) return <NativeNotificationSetting />;
  return <WebNotificationSetting />;
}

/**
 * The phone shells' branch (docs/prompts/native-push-plan.md §7.2): the same
 * labels as the web states, plus "This build has no push support" for an
 * Android build made without Firebase config, and an Open settings button
 * for blocked -- which on a phone is otherwise a dead end, because the
 * prompt never comes back.
 *
 * sync/native-push.ts is loaded here, on demand, and never in a browser.
 */
function NativeNotificationSetting() {
  const [state, setState] = useState<NativePushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [notTurnedOn, setNotTurnedOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    withNativePush(async (native) => {
      const next = await native.nativeAvailability();
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const muted = "text-xs text-neutral-500 dark:text-neutral-400";

  if (state === null) return <LoadingLine className="text-xs" />;

  if (state === "unsupported") {
    return <p className={muted}>This device cannot show notifications.</p>;
  }

  const pushRow = (): ReactElement => {
    if (state === "unconfigured") {
      return <p className={muted}>This build has no push support.</p>;
    }

    if (state === "server-disabled") {
      return <p className={muted}>Notifications are not set up on this server.</p>;
    }

    if (state === "blocked") {
      return (
        <div className="space-y-2">
          <p className={muted}>Notifications are blocked in this phone&apos;s settings.</p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => withNativePush((native) => native.openNativeSettings())}
          >
            Open settings
          </Button>
        </div>
      );
    }

    const on = state === "on";

    return (
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
          <input
            type="checkbox"
            checked={on}
            disabled={busy}
            onChange={() => {
              setBusy(true);
              setNotTurnedOn(false);
              // The permission prompt answers this press and nothing else, as
              // on the web. The OS prompt is native, so unlike a browser's it
              // does not need the gesture to survive the module load.
              withNativePush(async (native) => {
                try {
                  const next = await (on ? native.disableNative() : native.enableNative());
                  setState(next);
                  // Turn on that lands back on "ready" did not work: a failed
                  // registration (the reason is in the console), or a prompt
                  // dismissed without an answer. Without this line the box
                  // just springs back.
                  setNotTurnedOn(!on && next === "ready");
                } finally {
                  setBusy(false);
                }
              });
            }}
            className="h-4 w-4"
          />
          Notify me about new messages on this device
        </label>
        {notTurnedOn && (
          <p className={muted}>Notifications could not be turned on. Try again later.</p>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {pushRow()}
      <NotificationNamesSetting />
    </div>
  );
}

/**
 * "Names in notifications" (docs/prompts/notification-names-plan.md §1.5): a
 * per-device switch, default on, shown only in a phone shell (this sits in
 * the native branch). On, a phone names a notification from the page's own
 * labels -- who, and which chat -- never what was said; off, both plugins
 * are given an empty map, so messages read "New message" and calls "Wherry
 * call". The phone bridge hears the change and rewrites both maps.
 *
 * Shown in every state but `unsupported`: the calls plugin names rings
 * whether or not message notifications are on.
 */
function NotificationNamesSetting() {
  const names = useSyncExternalStore(
    subscribeNotificationPrefs,
    () => loadNotificationPrefs().names,
    () => true,
  );
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
        <input
          type="checkbox"
          checked={names}
          onChange={() => saveNotificationPrefs({ names: !names })}
          className="h-4 w-4"
        />
        Names in notifications
      </label>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        Show who a message or call is from and which chat it is in, never what
        was said. Names come from this phone, not from the server. Whether
        they show on the lock screen follows your phone's own setting for
        hiding sensitive notification content.
      </p>
    </div>
  );
}

function WebNotificationSetting() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const available = pushAvailability();
      if (available.state !== "ready") {
        if (!cancelled) setState(available.state);
        return;
      }
      const on = await isSubscribed();
      if (!cancelled) setState(on ? "on" : "ready");
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  if (state === null || state === "unsupported") {
    return (
      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        This browser cannot show notifications.
      </p>
    );
  }

  if (state === "needs-install") {
    return (
      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        Add this to your home screen to get notifications.
      </p>
    );
  }

  if (state === "blocked") {
    return (
      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        Notifications are blocked in your browser settings.
      </p>
    );
  }

  if (state === "server-disabled") {
    return (
      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        Notifications are not set up on this server.
      </p>
    );
  }

  const on = state === "on";

  return (
    <label className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-200">
      <input
        type="checkbox"
        checked={on}
        disabled={busy}
        onChange={() => {
          setBusy(true);
          void (on ? disablePush() : enablePush())
            .then(setState)
            .catch(() => setState(on ? "on" : "ready"))
            .finally(() => setBusy(false));
        }}
        className="h-4 w-4"
      />
      Notify me about new messages on this device
    </label>
  );
}
