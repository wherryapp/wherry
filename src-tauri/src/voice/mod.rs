// The native media transport -- stage 2 of docs/prompts/native-media-plan.md.
//
// This is the first Rust in the shell that is not a passthrough, and the
// rule it lives under is the plan's §7 rewrite of the old "no IPC, no Rust
// logic": **decisions in TypeScript, mechanism in Rust, and the boundary is
// a named interface.** The interface is `VoiceTransport`
// (client/src/voice/transport.ts); `transport-native.ts` is the TypeScript
// half of this implementation and every command here mirrors one of its
// methods. Nothing in this file decides anything: which key index an epoch
// maps to, whether a volume means silence, what an encryption state means,
// whether a device id is still valid -- all of that arrives already decided,
// and this file captures, encrypts, sends, receives and plays.
//
// Desktop always; a phone only when built with the `phone-media` feature
// (the `mod` site in lib.rs; phone-calls-plan.md §8.2, stage N1), audio
// alone, and dark: without the feature the phones keep the webview transport
// and the `livekit` crate is not in their dependency graph at all. Where this
// file says "the platform" for a thing a phone does differently, the phone's
// way is named beside it (the audio session is the plugin's, not ours --
// `plugins/wherry-calls/ios/.../NativeAudio.swift`).
//
// What stage 0 (the plan's §3.1) settled and this file keeps:
//
// - `KeyProviderOptions` must say `KeyDerivationAlgorithm::HKDF`. The Rust
//   default is PBKDF2; the JS side, given a buffer, uses HKDF. Leave the
//   default and every frame is silence.
// - `KeyProvider::set_shared_key(key, index)` stores the key but never moves
//   the *sender's* cryptor onto that index -- the JS SDK does both in one
//   call. `apply_key_index` is the walk, run after every key change, after
//   the microphone publishes (that is when the sender's cryptor exists) and
//   on every subscription for good measure.
// - `PlatformAudio` is held for the life of the process (`AUDIO`), never
//   per call: the macOS capture-thread teardown race the plan's §1.3
//   describes lives on the acquire/release path, and Settings needs the
//   handle for device enumeration when no call is running anyway.
// - `E2eeStateChanged` does not fire for frames that fail to open under a
//   wrong key (only `MissingKey`), so the encryption-error count in the
//   call details is weaker here than in the webview; the state names are
//   forwarded as-is and TypeScript decides which count.
// - Per-remote-track gain exists since stage 3 (`RtcAudioTrack::set_volume`,
//   carried on the fork -- see Cargo.toml): `voice_set_volume` applies a
//   playout gain at the receive stream, and `voice_set_playback` still
//   enables or disables the track outright. TypeScript decides what a
//   listener's 0..1 means in terms of the two.
// - The microphone's processing switches (echo cancellation, noise
//   suppression, gain control) are the audio *source's* options, fixed when
//   the track is created -- so they are configured in `voice_connect`,
//   before the microphone is published, and apply to that call. Upstream's
//   `configure_audio_processing` was a no-op on desktop until the fork's
//   commit made it store them (docs/prompts/native-media-plan.md §6).
// - The audio device module raises no hot-plug event. `voice_probe` starts
//   one poller for the life of the process that re-reads the device list
//   every two seconds and emits `voice-devices` when it changed, so the
//   page needs no timer of its own for it.
// - libwebrtc initialises its voice engine lazily, at the first
//   PeerConnection, and that init re-selects both devices and (on Windows)
//   turns the built-in echo canceller on. `voice_connect` therefore holds the
//   engine initialised (`MEDIA_ENGINE`) *before* it applies anything, so the
//   first call of a launch opens what the page chose, the same as every
//   later call does. See `hold_media_engine`.
// - libwebrtc starts and stops the device's recording from inside every
//   audio mute, judging one transceiver at a time, so muting a share's sound
//   stopped the microphone and sharing while muted opened it (rows D-68,
//   D-69). The shell gates recording on the microphone's own state and
//   restarts it after the share's sound is muted, after a share stops or
//   starts, and after a reconnect. See `set_microphone_gate`.
// - libwebrtc's Windows module resolves "the default output" only when it
//   initialises playout, once per call, so a call on the default did not
//   follow a change of the Windows default or the loss of the device it
//   played on (row D-72). The page decides when to follow, from
//   `voice-devices`; `playout.rs` is the mechanism. Windows only.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use livekit::e2ee::key_provider::{KeyProvider, KeyProviderOptions};
use livekit::e2ee::{E2eeOptions, EncryptionType};
use livekit::options::{AudioEncoding, TrackPublishOptions};
use livekit::prelude::*;
use livekit::rtc_engine::lk_runtime::LkRuntime;
use livekit::webrtc::native::frame_cryptor::KeyDerivationAlgorithm;
use livekit::webrtc::peer_connection::PeerConnection;
use livekit::webrtc::peer_connection_factory::native::PeerConnectionFactoryExt;
use livekit::webrtc::peer_connection_factory::RtcConfiguration;
use livekit::webrtc::stats::RtcStats;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
#[cfg(all(desktop, debug_assertions))]
use tauri::Manager;
use tokio::sync::mpsc::UnboundedReceiver;

#[cfg(desktop)]
use crate::shell_log::device_label;
/// The phones' release builds write no log.
#[cfg(not(desktop))]
fn device_label(label: &str) -> String {
  label.to_string()
}

// Video (docs/prompts/video-next-stages-handoff.md §3): the sources, the
// native tiles, and the commands that publish, subscribe and place them.
// Desktop only. A phone build with the engine (`phone-media`) carries audio
// alone: `video_phone.rs` answers, as nothing, the handful of calls this file
// makes into `video`, and capture, rendering and a share's sound are not
// compiled at all (phone-calls-plan.md §8.2: video, screen capture and render
// stay desktop-only on the phones, and `voice_probe` says so).
#[cfg(desktop)]
pub mod capture;
#[cfg(target_os = "macos")]
pub mod render;
// Windows since 2026-09-10 (stage W3): a child HWND per tile over
// WebView2, GDI presenter. Split into its own file the way `screen_audio`
// is, rather than two platform bodies in one -- the Win32 half and the
// AppKit half share a surface and not a line of mechanism.
#[cfg(target_os = "windows")]
#[path = "render_win.rs"]
pub mod render;
#[cfg(all(desktop, not(any(target_os = "macos", target_os = "windows"))))]
#[path = "render_stub.rs"]
pub mod render;
// A share's own sound (docs/prompts/screen-audio-handoff.md §4). Split the
// same way rendering is: the platform that has it, and the shape of it
// where it is still to be written. Windows first here — it is the platform
// whose browser engine cannot do this at all.
#[cfg(target_os = "windows")]
pub mod screen_audio;
// macOS since stage M (2026-12-19): our own ScreenCaptureKit stream carries
// the picture and its sound (`screen_sck.rs`), and `screen_audio_mac.rs` is
// the same `ScreenAudio` shape over that stream's tap.
#[cfg(target_os = "macos")]
pub mod screen_sck;
#[cfg(target_os = "macos")]
#[path = "screen_audio_mac.rs"]
pub mod screen_audio;
#[cfg(all(desktop, not(any(target_os = "windows", target_os = "macos"))))]
#[path = "screen_audio_stub.rs"]
pub mod screen_audio;
#[cfg(desktop)]
pub mod video;
#[cfg(not(desktop))]
#[path = "video_phone.rs"]
pub mod video;
// Following the Windows default output (rows D-72, D-73). Not split by
// platform at the `mod` site: the one Windows-only part is small and inside.
pub mod playout;

/// Which SDK revision this shell carries; shown by the probe so a call
/// details readout can name it. Bump with the `rev` in Cargo.toml.
pub const LIVEKIT_REV: &str = "rust-sdks dee418bb + wherryapp/rust-sdks wherry/mac-channels 3c3140d2 (2026-12-15)";

/// The name every per-call event from this module is emitted under.
const EVENT: &str = "voice";
/// The device list changed (not per call; carries the new `AudioDevices`).
const DEVICES_EVENT: &str = "voice-devices";
/// How often the device list is re-read for `voice-devices`.
const DEVICE_POLL_MS: u64 = 2_000;

/// Mirrors `KEYRING_SIZE` in client/src/voice/rules.ts and the
/// `keyringSize` the webview transport passes to livekit-client. The
/// *index* into the ring is computed in TypeScript and arrives with the key;
/// the ring's size is a property both sides' key providers must agree on.
const KEYRING_SIZE: i32 = 16;
/// The JS SDK's default `ratchetSalt`; the Rust default is the same bytes,
/// spelled out here so the match is visible rather than coincidental.
const RATCHET_SALT: &[u8] = b"LKFrameEncryptionKey";

// -- errors -----------------------------------------------------------------

/// Whether the three processing switches mean the platform's own processor
/// rather than WebRTC's software module. Never on a desktop (Windows' built-in
/// canceller is the thing `builtin_aec_off` exists to keep off). On iOS it is
/// the voice-processing I/O unit, which the SDK documents as "always used" and
/// recommends (`AudioProcessingOptions`' iOS default is true): it is also the
/// path the system's own call audio takes, so forcing the software module on
/// top would run two cancellers in series. **Believed**, not read on a phone:
/// row I-67 reads the heat and I-62 the sound.
const PREFER_HARDWARE_PROCESSING: bool = cfg!(target_os = "ios");

/// What a command reports when it fails: a code the TypeScript side maps to
/// the browser error names `session.ts` already understands
/// (`transport-rules.ts`), and the SDK's own words for the details panel.
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoiceError {
  pub code: &'static str,
  pub message: String,
}

impl VoiceError {
  pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
    Self { code, message: message.into() }
  }
}

pub(crate) type VoiceResult<T> = Result<T, VoiceError>;

// -- the audio device module ------------------------------------------------

/// The one `PlatformAudio` handle, created on first use and never released
/// (see the header). `None` until then, or if the platform has no audio
/// devices at all -- the SDK refuses to construct it in that case.
static AUDIO: Mutex<Option<PlatformAudio>> = Mutex::new(None);

fn platform_audio() -> VoiceResult<PlatformAudio> {
  let mut held = AUDIO.lock().unwrap();
  if let Some(audio) = held.as_ref() {
    return Ok(audio.clone());
  }
  let audio = PlatformAudio::new()
    .map_err(|e| VoiceError::new("audio_unavailable", format!("PlatformAudio::new: {e:?}")))?;
  *held = Some(audio.clone());
  Ok(audio)
}

// -- the voice engine's one-time init ----------------------------------------
//
// libwebrtc's `WebRtcVoiceEngine` is reference-counted by the PeerConnections
// that use it (`ConnectionContext::MediaEngineReference` in the pinned
// libwebrtc, webrtc-89d790b): its `Init` runs when the first one is created,
// inside `create_peer_connection`, and its `Terminate` when the last one goes.
// That `Init` does two things to the audio device module that are nobody's
// choice here:
//
// 1. `adm_helpers::Init` selects both devices again -- by *role* on Windows
//    (the communications role, which the fork's `adm_proxy.cpp` maps to the
//    console default for S-16), and by a fixed index 0 elsewhere as upstream's
//    `adm_helpers.cc` reads (believed from the source; macOS has not been
//    read in a log) -- replacing a device `voice_connect` had just chosen;
// 2. it applies the engine's default options, echo cancellation on, and where
//    the module has a built-in canceller (Windows: the voice-capture DMO) that
//    is `EnableBuiltInAEC(1)`. `InitRecording` then opens the DMO at 16 kHz
//    mono instead of plain WASAPI, and once recording is initialised the
//    module refuses to turn it off again.
//
// Before 2026-09-26 the first PeerConnection was the call's own, created
// inside `Room::connect` -- *after* `voice_connect` had applied the page's
// devices and switches -- so the first call of every launch ran on the
// default pair with Windows' canceller in series with (or instead of) the
// one the Echo cancellation switch controls. Later calls in the same process
// were right, because the engine was never terminated between them. Read on
// the rig 2026-09-26 with WHERRY_WEBRTC_LOG=1: role-form `SetPlayoutDevice`
// and `SetRecordingDevice` after the index-form ones, `EnableBuiltInAEC(1) =>
// 0` at the engine's init, `Capture device index: 0, render device index: 0`
// and `SetRecordingSampleRate(16000)` at `InitRecording` -- call one only.
//
// The fix is to take that init out of the call: create one PeerConnection of
// our own before anything is applied and keep it for the life of the process.
// Creating it runs the engine's `Init` there and then; holding it keeps the
// reference count above zero, so no later PeerConnection -- the call's, a
// reconnect's -- can run `Init` again, and the engine is never terminated
// under the shell's held `PlatformAudio` either. The PeerConnection itself is
// idle: no transceivers, no description, so it gathers nothing and sends
// nothing. It is the same factory and the same public call LiveKit's own
// transports use (`LkRuntime::pc_factory().create_peer_connection`).

/// The PeerConnection that holds the voice engine initialised. `None` until
/// the first `voice_connect`, and never closed or dropped once set -- closing
/// it would be the engine's `Terminate` if it were the last reference.
static MEDIA_ENGINE: Mutex<Option<PeerConnection>> = Mutex::new(None);

enum EngineHold {
  /// Held since an earlier connect: no engine `Init` can run in this one.
  Already,
  /// Created now; the engine's `Init` (if it had not run already) has just
  /// run, before anything this connect applies.
  Now { ms: u128 },
  /// The factory would not create one. The call goes ahead, and its own first
  /// PeerConnection runs the engine's `Init` as before this fix: the device
  /// half comes back for that call, the canceller half is still repaired by
  /// `builtin_aec_off`. Tried again once the call is connected (see
  /// `voice_connect`), and on the next connect.
  Failed(String),
}

fn hold_media_engine() -> EngineHold {
  let mut held = MEDIA_ENGINE.lock().unwrap();
  if held.is_some() {
    return EngineHold::Already;
  }
  let started = Instant::now();
  // The runtime `PlatformAudio` holds (and so the one `Room::connect` will
  // use): `LkRuntime::instance()` hands back the live one while any holder
  // exists, and `AUDIO` holds it for the life of the process.
  let runtime = LkRuntime::instance();
  match runtime.pc_factory().create_peer_connection(RtcConfiguration::default()) {
    Ok(pc) => {
      *held = Some(pc);
      EngineHold::Now { ms: started.elapsed().as_millis() }
    }
    Err(error) => EngineHold::Failed(error.to_string()),
  }
}

/// Windows' built-in canceller off, at the last moment it can still be
/// changed: the call's PeerConnections exist, and recording -- which the
/// module refuses to reconfigure once initialised -- is not initialised until
/// the microphone publishes. `configure_audio_processing` already asked for
/// this before the connect; asked again here because this is the moment that
/// decides `InitRecording`'s path, and because the SDK only logs a refusal at
/// warn level, never the state. The switch itself is passed through
/// unchanged: echo cancellation stays WebRTC's own (AEC3), on or off as the
/// page decided, and never the hardware one (`prefer_hardware_processing` is
/// false in `voice_connect`). A module with no built-in canceller (macOS,
/// Linux) is left alone and says so.
///
/// `set_echo_cancellation` also re-applies the switch to the APM, which
/// matters as much as the canceller: when the send path's `ApplyOptions`
/// gets `EnableBuiltInAEC(1)` accepted, it turns AEC3 off in the same breath
/// ("built-in EC will be used instead"). This puts both halves back.
///
/// `when` names the moment in the log line; see `before_init_recording` for
/// the ones after connect.
fn builtin_aec_off(
  audio: &PlatformAudio,
  processing: ProcessingArgs,
  engine_held: bool,
  when: &str,
) {
  let aec3 = if processing.echo_cancellation { "on" } else { "off" };
  let recording = audio.is_recording_initialized();
  // The iOS module's "built-in canceller" is the voice-processing unit the
  // call is meant to use (`PREFER_HARDWARE_PROCESSING`), so there is nothing
  // to turn off and turning it off would be the defect.
  if PREFER_HARDWARE_PROCESSING {
    log::info!(
      "voice: {when}, before recording -- the platform's own processor stays on (switches as the page set them; recording initialised {recording}, engine held {engine_held})"
    );
    return;
  }
  if !audio.is_hardware_aec_available() {
    log::info!(
      "voice: {when}, before recording -- no built-in echo canceller on this platform; AEC3 {aec3} (recording initialised {recording}, engine held {engine_held})"
    );
    return;
  }
  match audio.set_echo_cancellation(processing.echo_cancellation, false) {
    Ok(()) => log::info!(
      "voice: {when}, before recording -- built-in echo canceller off (EnableBuiltInAEC(0) accepted); AEC3 {aec3} (recording initialised {recording}, engine held {engine_held})"
    ),
    Err(error) => log::warn!(
      "voice: {when} -- built-in echo canceller NOT turned off ({error:?}; recording initialised {recording}, engine held {engine_held}): this call may capture through Windows' voice-capture DMO at 16 kHz"
    ),
  }
}

/// The same repair at every later moment recording is about to be
/// initialised again in this call, which is every `start_recording` that
/// finds it uninitialised: an unmute (mute stopped recording, and stopping
/// clears the Windows module's `_recIsInitialized`), and the start after the
/// first publish if the publish had not already initialised it.
///
/// Why once at connect is not enough: the microphone's source carries
/// `echo_cancellation` equal to the switch in its `AudioOptions` (the fork's
/// `create_device_audio_track`), and `WebRtcVoiceSendChannel` re-applies
/// those through `ApplyOptions` on every `SetSenderParameters` -- every
/// renegotiation of the publisher PeerConnection, such as starting the
/// camera or a share. With the switch on and a built-in canceller available,
/// that is `EnableBuiltInAEC(1)`, refused while recording is initialised and
/// **accepted** while it is not, i.e. while muted. The next `InitRecording`
/// would then take the voice-capture DMO path with AEC3 off. Believed from
/// upstream's `webrtc_voice_engine.cc` and the fork's own comment; not read
/// in a log (row D-67, leg C).
///
/// When recording is already initialised nothing is asked: the module would
/// refuse, and the path was decided at that `InitRecording`, which this
/// function (or the connect's call) preceded. A mid-call capture switch
/// (`voice_set_input_device`) no longer uses the SDK's
/// `switch_recording_device` and re-initialises through `restart_recording`,
/// so it has the repair in front too.
///
/// That last argument holds only while nothing but this file initialises
/// recording, which was not true before the microphone gate (below): a share
/// started while muted had libwebrtc initialise it through the DMO, and the
/// skip here then hid it (row D-69 (b), rig 2026-09-26). The skip is logged
/// now, so a reading that expects the repair can see why there was none.
fn before_init_recording(
  audio: &PlatformAudio,
  processing: ProcessingArgs,
  engine_held: bool,
  when: &str,
) {
  if audio.is_recording_initialized() {
    log::info!(
      "voice: {when} -- recording already initialised, so the built-in echo canceller was not asked again (that InitRecording chose the path)"
    );
    return;
  }
  builtin_aec_off(audio, processing, engine_held, when);
}

// -- the microphone gate -----------------------------------------------------
//
// The prebuilt libwebrtc (webrtc-sdk's `m150_release` at `webrtc-89d790b`)
// starts and stops the audio device module's recording **from inside every
// mute**, and counts one transceiver at a time when it decides.
// `WebRtcVoiceSendChannel::MuteStream`, which runs whenever a local audio
// track is enabled or disabled (`AudioRtpSender::OnChanged` -> `SetSend` ->
// `SetAudioSend`), ends with, where `adm()` is the one process-wide module:
//
//     if (adm->IsStopOnMuteModeEnabled()) {          // true: AdmProxy keeps
//       if (!is_all_muted && !adm->Recording()) {    // the interface default
//         adm->InitRecording(); adm->StartRecording();
//       } else if (is_all_muted && adm->Recording()) {
//         adm->StopRecording();
//       }
//     }
//
// and `is_all_muted` is taken over that channel's `send_streams_` only. Under
// unified plan every transceiver has its own channel, so the microphone and
// the share's sound (`video.rs`'s `ScreenAudioPublication`, a pushed source
// that never reads the device) are each "all the streams there are". Two
// defects follow, both read on the rig on 2026-09-26:
//
// - **Stopping a share stops the microphone (D-68).** S-18's rule mutes the
//   share's sound rather than unpublishing it; that mute is its channel's
//   last stream muted, so the module's recording stops while the microphone
//   is unmuted, and the far end hears digital silence for the rest of the
//   call.
// - **Sharing while muted opens the microphone (D-69).** Publishing or
//   unmuting the share's sound is an unmuted stream in its channel with the
//   module not recording, so libwebrtc runs `InitRecording` -- through the
//   voice-capture DMO at 16 kHz when a renegotiation while muted had the
//   built-in canceller accepted, and without `before_init_recording` in
//   front of it -- and `StartRecording`, capturing the muted microphone.
//
// **What the rig's log shows, and in what order.** The fix-build run of
// 2026-09-27 (`0812575`, `WHERRY_WEBRTC_LOG=1`, three shares with audio in
// one process) reads, at every *Stop sharing* with the microphone unmuted:
// `AudioRtpSender::OnChanged reapplying send state, enabled_changed=1`, then
// `WebRtcVoiceSendChannel::MuteStream: ADM:1` (the value printed is
// `is_all_muted`: true, under an unmuted microphone), then
// `AudioDeviceModuleImpl::StopRecording` and `total recording time:` (the
// whole call) -- all *before* the shell's `screen audio muted after N
// frame(s), kept published`, which is logged only once the capture thread
// has stopped. So the stop happens inside the mute, synchronously: `mute()`
// -> `set_enabled` -> `OnChanged` -> `SetSend` -> `MuteStream`, with the log
// sink forwarding on the calling thread. A share *started* while muted reads
// `MuteStream: ADM:0`, `InitRecording`, `StartRecording`, and those come
// **after** `screen published ... with audio`: a new sender's send state is
// applied at the publisher's next `SetLocalDescription` (`SetSsrc` ->
// `SetSend`), which the SDK runs after its 150 ms negotiation debounce, not
// inside `publish_track`. Read in that log: the order, and `is_all_muted`
// true under an unmuted microphone. Believed from the source: that the
// reason is the per-channel `send_streams_` (the log does not print which
// streams a channel holds).
//
// The right fix is libwebrtc's: a pushed source has nothing to do with the
// device, so its mute should not start or stop the device, and the decision
// should count every channel. That is outward-facing, so it is a patch note
// (`client/src-tauri/patches/libwebrtc-mutestream-stops-recording.md`), and
// the shell does three things instead, all mechanism behind `voice_set_mic`
// and `voice_set_screen`, which already carry the page's decisions:
//
// 1. **The gate.** The SDK's `AdmProxy` already has a switch that makes every
//    `InitRecording` and `StartRecording` that reaches it a no-op returning
//    success (`set_adm_recording_enabled`, exposed on the factory as
//    `PeerConnectionFactoryExt`). The shell holds it open exactly while this
//    call's microphone is published and unmuted, and closed from the connect,
//    on mute and at hang-up. So whatever libwebrtc starts while the
//    microphone is closed -- the share's unmute, a renegotiation's
//    `AddSendingStream`, a reconnect's republish -- opens nothing, and the
//    next `InitRecording` is the shell's own on unmute, with the repair in
//    front of it. Opening the gate starts nothing by itself
//    (`SwitchRecordingAdm` returns early unless the proxy was recording), so
//    the unmute's order stays: open, repair, start. The gate is also the
//    shell's record of what the page asked for, so the checks below read it
//    rather than the microphone's publication, which a reconnect replaces.
// 2. **Restarting.** The gate cannot refuse the stop: the microphone is open,
//    so the proxy passes `StopRecording` through.
//    `ensure_microphone_recording` starts recording again, with the repair in
//    front, when the microphone is open and recording was stopped. It runs
//    straight after the share's sound is muted, which is when the log above
//    says the stop happens, so the microphone loses milliseconds.
// 3. **Checking again once a renegotiation has landed.** A (re)published
//    sender's `MuteStream` comes with the next offer, so a check when a
//    command returns is too early to see it. `recheck_microphone` checks at
//    once and again at each of `RECHECK_AFTER_MS`: after a share stops (its
//    video's unpublish renegotiates), after the share's sound is published
//    or unmuted, and after `RoomEvent::Reconnected`. A full reconnect
//    republishes every local track (the SDK's `handle_restarted`), the
//    parked, muted share's sound included, and that republish's
//    `MuteStream` would stop recording under an unmuted microphone as the
//    share's stop does.
//
// Every check, and `voice_set_mic`'s mute and unmute, hold `MIC_RECORDING`,
// so a check can never start recording between a mute's stop and the gate
// closing behind it.
//
// Not yet read on Windows with the fix in. The reconnect case is believed
// from the SDK's `handle_restarted` and the order above; it has never been
// read at all.

/// Serialises the shell's own recording sequences: `voice_set_mic`'s mute and
/// unmute, `ensure_microphone_recording`, and the stop at hang-up. Each device
/// call is already serialised on libwebrtc's worker thread
/// (`AdmProxy::RunOnWorker`); this keeps a *sequence* of them whole.
static MIC_RECORDING: Mutex<()> = Mutex::new(());

fn mic_recording_lock() -> std::sync::MutexGuard<'static, ()> {
  MIC_RECORDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// When `recheck_microphone` looks again, after its first look. The SDK hands
/// a publish or an unpublish to libwebrtc at a publisher offer debounced
/// 150 ms after the call returns (`PUBLISHER_NEGOTIATION_FREQUENCY`,
/// `rtc_session.rs`). On the rig the share's `MuteStream` was logged in the
/// same second as `screen published` (the log has one-second stamps), two
/// offers later. 1 s is past that with room; 3 s covers a slower round or a
/// slower machine.
const RECHECK_AFTER_MS: [u64; 2] = [1000, 3000];

/// Opens or closes the microphone gate (see above). Idempotent in the proxy,
/// and logged only when it changes.
fn set_microphone_gate(open: bool, when: &str) {
  // The runtime `AUDIO` holds, so the proxy the call's engine uses: every
  // caller has been through `platform_audio()` first.
  let runtime = LkRuntime::instance();
  let factory = runtime.pc_factory();
  if factory.adm_recording_enabled() == open {
    return;
  }
  factory.set_adm_recording_enabled(open);
  log::info!(
    "voice: {when} -- microphone gate {} (libwebrtc's own InitRecording/StartRecording {})",
    if open { "opened" } else { "closed" },
    if open { "reach the device again" } else { "are no-ops until the microphone is unmuted" }
  );
}

fn microphone_gate_open() -> bool {
  LkRuntime::instance().pc_factory().adm_recording_enabled()
}

/// Put the microphone back where the page left it, after something that
/// libwebrtc answers by starting or stopping the device's recording from one
/// transceiver's view (see the gate above).
///
/// - Microphone open and recording stopped: the D-68 case. Start it again,
///   with `before_init_recording` in front, as an unmute would.
/// - Microphone open and recording running: nothing happened to it -- unless
///   the shell's last start failed (`Session::mic_start_failed`): then
///   "initialised" may be D-74's initialised-but-not-started, and it is asked
///   to start again.
/// - Microphone muted or never published: the gate kept libwebrtc's start
///   from reaching the device, and this only says so.
///
/// "Open" is the gate (published, then unmuted, by `voice_set_mic`) with a
/// microphone publication in the session. Not `publication.is_muted()`: a
/// full reconnect republishes the track under a new publication and leaves
/// the session's copy without one.
///
/// The log line carries whether recording was still initialised at this
/// point, which is the reading that tells the mechanism above from anything
/// else: `false` right after `screen audio muted` with the microphone open.
/// What `ensure_microphone_recording` found and did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MicCheck {
  /// No call, or the microphone muted or never published.
  Closed,
  /// Open, and recording read as initialised: nothing was done.
  Running,
  /// Open, and recording was started again here (or its start was retried).
  Restarted,
}

pub(crate) fn ensure_microphone_recording(when: &str) -> MicCheck {
  // Before the snapshot, so a hang-up or a mute is either wholly before this
  // or wholly after it.
  let _sequence = mic_recording_lock();
  let snapshot = SESSION.lock().unwrap().as_ref().map(|session| {
    (
      session.id,
      session.mic.is_some(),
      session.processing,
      session.engine_held,
      session.mic_start_failed,
    )
  });
  let Some((id, published, processing, engine_held, start_failed)) = snapshot else { return MicCheck::Closed };
  let Ok(audio) = platform_audio() else { return MicCheck::Closed };
  let recording = audio.is_recording_initialized();
  let open = published && microphone_gate_open();
  if !open {
    log::info!(
      "voice: {when} -- microphone {}, left closed (recording initialised {recording})",
      if published { "muted" } else { "not published" }
    );
    return MicCheck::Closed;
  }
  if recording && !start_failed {
    log::info!("voice: {when} -- microphone open, recording still initialised: nothing to restart");
    return MicCheck::Running;
  }
  if recording {
    // D-74's state: `InitRecording` succeeded and `StartRecording` was
    // refused. Initialised, so there is nothing to repair in front of it (the
    // path was chosen at that init) and `start_recording` goes straight to
    // `StartRecording`, which returns at once if something else has started
    // recording since -- so asking again is safe either way.
    log::info!(
      "voice: {when} -- microphone open, recording initialised but its last start failed: starting it again"
    );
  } else {
    log::info!(
      "voice: {when} -- microphone open but its recording was stopped (recording initialised false): starting it again"
    );
    // libwebrtc stopped it (D-68's stop inside a mute), at a moment this
    // does not know and was most likely just now: the whole settle, not the
    // remainder of one (`RECORDING_SETTLE_MS`).
    std::thread::sleep(std::time::Duration::from_millis(RECORDING_SETTLE_MS));
    before_init_recording(&audio, processing, engine_held, when);
  }
  let started = match audio.start_recording() {
    Ok(()) => {
      log::info!(
        "voice: {when} -- microphone recording restarted (recording initialised {})",
        audio.is_recording_initialized()
      );
      true
    }
    Err(error) => {
      log::warn!("voice: start_recording {when}: {error:?}");
      false
    }
  };
  set_mic_start_failed(id, !started);
  MicCheck::Restarted
}

/// Records whether the shell's last start of the open microphone failed
/// (`Session::mic_start_failed`), for the call `id` only.
fn set_mic_start_failed(id: u64, failed: bool) {
  if let Some(session) = SESSION.lock().unwrap().as_mut() {
    if session.id == id {
      session.mic_start_failed = failed;
    }
  }
}

/// `ensure_microphone_recording` now, and again at each of `RECHECK_AFTER_MS`
/// while the same call lasts: for anything whose effect on the device arrives
/// with the publisher's next offer rather than inside the command (point 3
/// above).
pub(crate) fn recheck_microphone(when: &'static str) {
  ensure_microphone_recording(when);
  let Some(id) = session_id() else { return };
  tauri::async_runtime::spawn(async move {
    let mut waited = 0;
    for at in RECHECK_AFTER_MS {
      tokio::time::sleep(std::time::Duration::from_millis(at - waited)).await;
      waited = at;
      if session_id() != Some(id) {
        return;
      }
      let label = format!("{when} (+{at} ms)");
      if take_share_stop_pending(id) {
        // Blocking (it holds the recording lock across the settle).
        tauri::async_runtime::spawn_blocking(move || restart_open_microphone(&label)).await.ok();
      } else {
        ensure_microphone_recording(&label);
      }
    }
  });
}

// -- a share's sound muted before its sender was negotiated -------------------
//
// Row "quick share" (rig-1001 finding 3, 2026-09-30): Share with audio, then
// Stop within ~100-200 ms, left the microphone silent (-140 at the peer) for
// the rest of the call. The libwebrtc log (`WHERRY_WEBRTC_LOG=1`) showed why.
// A share's sound muted that soon has a sender whose send state has not been
// applied yet, so the mute stops nothing and `ensure_microphone_recording`
// reads "initialised: nothing to restart". The send state lands with the
// publisher's next negotiation, and there, in order: `MuteStream: ADM:1` ->
// `StopRecording` (D-68's stop, late), `EnableBuiltInAEC(1)` accepted (the
// module is no longer initialised, so the refusal D-67 relies on is gone)
// with AEC3 turned off beside it, then an `InitRecording` from libwebrtc's own
// sending-stream bookkeeping and **no** `StartRecording`. The +1 s and +3 s
// looks then read "initialised" again and did nothing -- initialised is not
// recording, and nothing the SDK exposes tells the two apart.
//
// So when the share's sound is muted and recording still reads initialised,
// the stop is taken to be still coming, and the +1 s look (after the
// negotiation, `RECHECK_AFTER_MS`) restarts recording through the shell's own
// path -- stop, the repair, init and start -- instead of trusting the reading.
// If no stop came after all, that restart costs the microphone a few tens of
// milliseconds once. S-18's rule is untouched: the share's sound stays
// published and muted.

static SHARE_STOP_PENDING: Mutex<Option<u64>> = Mutex::new(None);

/// The share's sound was muted with recording still reading initialised, in
/// call `id`: its stop may still be coming (above).
#[cfg(desktop)]
pub(crate) fn mark_share_stop_pending(id: u64) {
  *SHARE_STOP_PENDING.lock().unwrap() = Some(id);
}

fn take_share_stop_pending(id: u64) -> bool {
  let mut pending = SHARE_STOP_PENDING.lock().unwrap();
  match *pending {
    Some(marked) if marked == id => {
      *pending = None;
      true
    }
    _ => false,
  }
}

/// The one way the shell stops the microphone.
///
/// **On Windows an initialised module is started before it is stopped.** A
/// late negotiation can stop recording and initialise it again with the
/// built-in canceller and never start it (above). That capture is the DMO,
/// and libwebrtc lets go of it only as its capture thread ends (believed from
/// `StopRecording`, which with no thread releases just the WASAPI clients).
/// Never started, there is no thread: Windows went on listing the microphone
/// as in use by this process, its sign lit, through the hang-up and the next
/// call until the app quit (rig, 2026-12-22). Starting a module that is
/// already recording does nothing, so the ordinary stop is unchanged.
fn stop_microphone(audio: &PlatformAudio, when: &str) {
  #[cfg(target_os = "windows")]
  if audio.is_recording_initialized() {
    if let Err(error) = audio.start_recording() {
      log::warn!("voice: start_recording before the stop {when}: {error:?}");
    }
  }
  if let Err(error) = audio.stop_recording() {
    log::debug!("voice: stop_recording {when}: {error:?}");
  }
  note_recording_stopped();
}

/// Recording stopped and started again through the shell's own path, if the
/// microphone is open: the repair in front of the init, as on an unmute.
fn restart_open_microphone(when: &str) {
  let _sequence = mic_recording_lock();
  let snapshot = SESSION.lock().unwrap().as_ref().map(|session| {
    (session.id, session.mic.is_some(), session.processing, session.engine_held)
  });
  let Some((id, published, processing, engine_held)) = snapshot else { return };
  let Ok(audio) = platform_audio() else { return };
  if !(published && microphone_gate_open()) {
    log::info!("voice: {when} -- microphone not open, nothing to restart");
    return;
  }
  log::info!(
    "voice: {when} -- the share's sound was muted before its sender was negotiated, so recording is restarted rather than read (initialised {})",
    audio.is_recording_initialized()
  );
  stop_microphone(&audio, when);
  restart_recording(&audio, id, processing, engine_held, when);
}

/// The start half the shell uses everywhere it restarts recording itself:
/// the repair, then `start_recording`, which initialises (on the selected
/// device) and starts. True if it started.
fn restart_recording(
  audio: &PlatformAudio,
  id: u64,
  processing: ProcessingArgs,
  engine_held: bool,
  when: &str,
) -> bool {
  settle_before_start();
  before_init_recording(audio, processing, engine_held, when);
  let started = match audio.start_recording() {
    Ok(()) => true,
    Err(error) => {
      log::warn!("voice: start_recording {when}: {error:?}");
      false
    }
  };
  set_mic_start_failed(id, !started);
  log::info!(
    "voice: {when} -- recording restarted (initialised {}){}",
    audio.is_recording_initialized(),
    if started { "" } else { ", START FAILED" }
  );
  started
}

// -- the session ------------------------------------------------------------

/// Counts connects for the life of the process. Every event carries the
/// session it belongs to, so a listener that outlives a call cannot mistake
/// the next call's events for its own.
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

/// State the event pump and the commands both touch.
#[derive(Default)]
struct Shared {
  /// The local participant's last reported connection quality, lowercased
  /// (`excellent`, `good`, `poor`, `lost`); `unknown` before the first.
  quality: Mutex<String>,
  /// Whether audio should play, keyed by `audio_kind_key` -- identity and
  /// kind, not identity alone, since 2026-09-09. Applied when a track is
  /// subscribed as well as on demand, so a participant who joins after the
  /// listener turned them down stays turned down.
  playback: Mutex<HashMap<String, bool>>,
  /// The playout gain on the same key (WebRTC's range, 1.0 is unity;
  /// TypeScript never sends above it). Applied the same way.
  volume: Mutex<HashMap<String, f64>>,
  /// The key index every cryptor should sit on; walked onto new cryptors
  /// as they appear.
  key_index: Mutex<i32>,
  /// The call's newest SFU token: the join token, then each refresh. Kept
  /// for a page that picks the call up after a reload (`voice_current`),
  /// which asks the SFU about the room with it as the page before it did.
  /// Never logged.
  token: Mutex<String>,
  /// The SDK's reason for `RoomEvent::Disconnected`, once the room has ended:
  /// a page loaded after that reads it from `voice_current`, since the event
  /// itself went to the page that is gone.
  disconnect_reason: Mutex<Option<String>>,
}

// A debug-only synthesised tone once stood in for the microphone here
// (`WHERRY_VOICE_TONE=1`), because the dev Mac had no input device while
// stages 0 and 2 were built. It was deleted on 2026-09-07 once a real
// microphone had been through this path (docs/prompts/native-media-plan.md
// §5.1). A machine without a microphone gets `no_microphone` below, the
// same answer the browser gives.

struct Session {
  id: u64,
  room: Arc<Room>,
  keys: Option<KeyProvider>,
  shared: Arc<Shared>,
  /// The microphone, once it has been published; `None` before the first
  /// `voice_set_mic(true)` (or the join's muted publish).
  mic: Option<LocalTrackPublication>,
  /// The page's number on the latest `voice_set_mic` it sent, for the one
  /// that arrives out of order (`voice_set_mic`'s `seq`). Zero after a new
  /// page adopts the call, which numbers its own from one.
  mic_asked: u64,
  max_bitrate: u64,
  /// The call's processing switches and whether the engine was held, kept so
  /// `voice_set_mic` can repair the built-in canceller before every
  /// `InitRecording` (`before_init_recording`).
  processing: ProcessingArgs,
  engine_held: bool,
  /// The shell's last `start_recording` for the open microphone failed and
  /// nothing has started it since. Read by `ensure_microphone_recording`,
  /// which otherwise takes "recording initialised" to mean "recording": a
  /// start refused *after* `InitRecording` succeeded (row D-74, "Playout
  /// must be started before recording") leaves the module initialised and
  /// not recording, and nothing the SDK exposes tells those apart. Cleared by
  /// a start that succeeds and by a mute, which stops recording and makes the
  /// next unmute a whole init-and-start.
  mic_start_failed: bool,
  pump: tauri::async_runtime::JoinHandle<()>,
  started: Instant,
  /// The SFU this call is on, for `voice_current`.
  url: String,
  /// The page's opaque note about this call (`ConnectArgs::handoff`), handed
  /// back to whichever page asks `voice_current`. Held here only, for the
  /// session's life; never logged or written anywhere.
  handoff: Option<String>,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

/// Whether a `voice_connect` is running: at most one is, and only it may
/// store a session. A session is stored only at the end of its connect
/// (about 2 s on the rig), so a check of `SESSION` alone cannot keep a
/// second connect out -- Tauri spawns every async command as its own task,
/// so two invocations run concurrently even from one page, and both would
/// pass the check and the second store would drop the first's room without
/// closing it. This is also how a reading taken meanwhile (`voice_current`)
/// learns that a call is on its way. That matters across a page reload:
/// Tauri does not cancel a command when the page that invoked it goes, so
/// the old page's connect can land after the new page has asked -- and
/// leave a call no page knows about.
static CONNECT_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

/// A `voice_disconnect` arrived while a connect was in flight: the page hung
/// up during "Connecting…". That connect must not store its session -- it
/// closes its room and answers `cancelled` instead. Before this the
/// disconnect found no session, answered zeros, and the connect then stored a
/// live room that no page knew about, whose microphone the page went on to
/// publish (client-voice-1, rust-shell-1). Set and read only under the
/// `SESSION` lock, so a disconnect sees either the stored session or a connect
/// still to store one, never neither; cleared by the next connect's claim.
static CONNECT_CANCELLED: AtomicBool = AtomicBool::new(false);

/// Wakes a connect waiting inside `Room::connect` when `CONNECT_CANCELLED` is
/// set, so the hang-up ends it at once instead of when the SDK gives up. Before
/// this, a hang-up that landed inside `Room::connect` was only read at the
/// store: the page's leave had the server evict the joining device, so the
/// SDK waited out its 15 s PeerConnection timeout, retried the join with the
/// old token, and only then was closed -- and `CONNECT_IN_FLIGHT` kept the
/// next call out for all of it (mac-1001 F2). `notify_waiters` stores no
/// permit, so a wake meant for one connect cannot reach the next: it is sent
/// under the `SESSION` lock, and the next connect enables its waiter only
/// after its own claim has cleared the flag under that lock.
static CONNECT_CANCEL: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// The one connect's claim on `CONNECT_IN_FLIGHT` for as long as this lives:
/// dropped on every way out of `voice_connect`, including its future being
/// dropped unfinished.
struct ConnectInFlight;

impl ConnectInFlight {
  /// None when another connect holds the claim.
  fn claim() -> Option<Self> {
    CONNECT_IN_FLIGHT.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).ok()?;
    Some(Self)
  }
}

impl Drop for ConnectInFlight {
  fn drop(&mut self) {
    CONNECT_IN_FLIGHT.store(false, Ordering::SeqCst);
  }
}

fn session_id() -> Option<u64> {
  SESSION.lock().unwrap().as_ref().map(|s| s.id)
}

/// The room and the shared state of the current session, cloned out so no
/// lock is held across an await.
fn current() -> VoiceResult<(u64, Arc<Room>, Arc<Shared>)> {
  let guard = SESSION.lock().unwrap();
  let session = guard.as_ref().ok_or_else(|| VoiceError::new("not_connected", "no call"))?;
  Ok((session.id, session.room.clone(), session.shared.clone()))
}

/// The JS twin is `onSetEncryptionKey(key, undefined, index)`, which also
/// moves every cryptor onto the index; here that is a separate walk.
fn apply_key_index(room: &Room, index: i32) -> usize {
  let cryptors = room.e2ee_manager().frame_cryptors();
  for cryptor in cryptors.values() {
    cryptor.set_key_index(index);
  }
  cryptors.len()
}

// -- what the webview sees --------------------------------------------------

/// One remote participant, as `TransportParticipant` wants it minus the
/// `userId`, which TypeScript parses out of `metadata` exactly as the
/// webview transport does (the server puts `{ userId }` there).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RosterEntry {
  identity: String,
  name: String,
  metadata: String,
  speaking: bool,
  /// No audio publication, or every one of them muted -- the same reading
  /// `transport-webview.ts` takes from `audioTrackPublications`.
  mic_muted: bool,
  encrypted: bool,
  audio_level: f32,
  /// Whether their audio track is enabled for playout here.
  playing: Option<bool>,
  /// A camera publication exists for them, muted or not -- and likewise a
  /// screen. What the page's tiles are built from (`TransportParticipant`'s
  /// `camera` and `screen`); `camera_muted` below says whether the camera is
  /// actually sending.
  has_camera: bool,
  has_screen: bool,
  /// Their screen share carries a second audio track, unmuted. A separate
  /// volume from their voice, never folded into `mic_muted`. Unmuted because
  /// this engine keeps a share's sound published but muted after the share
  /// stops (video.rs, row S-18), and a muted one has nothing to turn down.
  has_screen_audio: bool,
  /// Their camera publication is muted -- camera off, or their app in the
  /// background. Read the same way the webview reads `isMuted`, since
  /// 2026-09-08 when this transport learned to render.
  camera_muted: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Roster {
  participants: Vec<RosterEntry>,
  local_level: f32,
}

/// A remote's audio publications of one source.
///
/// Split by source since 2026-09-09, and the distinction is load-bearing
/// rather than tidy: a screen share may carry a second audio track
/// (`ScreenshareAudio`), and everything this file says about "their audio"
/// meant *their microphone*. Reading the microphone's mute state from
/// "every audio publication is muted" would call somebody unmuted because
/// they are sharing a video's soundtrack, and a volume applied to every
/// publication would move their voice and the thing they are sharing
/// together. The maintainer's decision on 2026-09-09 is that those are two
/// controls, so they are two keys everywhere below.
fn audio_publications_of(
  participant: &RemoteParticipant,
  source: TrackSource,
) -> Vec<RemoteTrackPublication> {
  participant
    .track_publications()
    .into_values()
    .filter(|publication| publication.kind() == TrackKind::Audio && publication.source() == source)
    .collect()
}

fn mic_publications(participant: &RemoteParticipant) -> Vec<RemoteTrackPublication> {
  audio_publications_of(participant, TrackSource::Microphone)
}

/// The audio kind a command names, as TypeScript spells it. Unknown words
/// fall back to the microphone, which is what every caller before
/// 2026-09-09 meant.
fn audio_source_of(word: &str) -> TrackSource {
  match word {
    "screen" => TrackSource::ScreenshareAudio,
    _ => TrackSource::Microphone,
  }
}

fn audio_kind_key(identity: &str, source: TrackSource) -> String {
  match source {
    TrackSource::ScreenshareAudio => format!("{identity}/screen"),
    _ => format!("{identity}/microphone"),
  }
}

fn has_video_source(participant: &RemoteParticipant, source: TrackSource) -> bool {
  participant
    .track_publications()
    .into_values()
    .any(|publication| publication.kind() == TrackKind::Video && publication.source() == source)
}

/// Whether they are sharing a screen. A share its owner stops is unpublished
/// and nobody mutes one, so a muted share was stopped by the SFU and no frame
/// is coming: `transport-rules.ts`'s `screenLive`, for this engine.
fn has_live_screen(participant: &RemoteParticipant) -> bool {
  participant.track_publications().into_values().any(|publication| {
    publication.kind() == TrackKind::Video
      && publication.source() == TrackSource::Screenshare
      && !publication.is_muted()
  })
}

fn roster(room: &Room) -> Roster {
  let mut participants: Vec<RosterEntry> = room
    .remote_participants()
    .into_iter()
    .map(|(identity, participant)| {
      let audio = mic_publications(&participant);
      let playing = audio.iter().find_map(|publication| match publication.track() {
        Some(RemoteTrack::Audio(track)) => Some(track.rtc_track().enabled()),
        _ => None,
      });
      RosterEntry {
        identity: identity.to_string(),
        name: participant.name(),
        metadata: participant.metadata(),
        speaking: participant.is_speaking(),
        mic_muted: audio.is_empty() || audio.iter().all(|publication| publication.is_muted()),
        encrypted: participant.is_encrypted(),
        audio_level: participant.audio_level(),
        playing,
        has_camera: has_video_source(&participant, TrackSource::Camera),
        has_screen: has_live_screen(&participant),
        has_screen_audio: audio_publications_of(&participant, TrackSource::ScreenshareAudio)
          .iter()
          .any(|publication| !publication.is_muted()),
        camera_muted: video::camera_muted(&participant),
      }
    })
    .collect();
  participants.sort_by(|a, b| a.identity.cmp(&b.identity));
  Roster { participants, local_level: room.local_participant().audio_level() }
}

/// Everything the pump tells the webview. `session` is on every variant so
/// the listener can drop what is not its own.
///
/// Two renames, because serde keeps them apart: `rename_all` names the
/// *variants* (the `kind` tag, snake_case: `video_changed`), and
/// `rename_all_fields` names every variant's *fields* (camelCase, as the page
/// reads them: `micOpen`). Without the second a multi-word field goes out in
/// snake_case and the page reads `undefined` -- which is how a moderator's
/// mute once never reached the button (mac-1001 F1). `event_wire_names` pins
/// every variant's keys to what `transport-native.ts` reads.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
enum Event {
  /// The roster changed: somebody joined or left, a track came or went, a
  /// mute or encryption status moved. Carries the whole snapshot.
  Roster { roster: Roster },
  /// Active speakers moved; the roster's `speaking` and levels are fresh.
  Speakers { roster: Roster },
  ParticipantJoined,
  ParticipantLeft,
  /// The local connection: `connected`, `reconnecting` or `disconnected`,
  /// with the last known quality word. `reason` is the SDK's
  /// `DisconnectReason` by name, on `disconnected` only: whether it means
  /// somebody already knows the call is over is TypeScript's decision
  /// (transport-rules.ts's `disconnectWasTold`).
  Connection {
    state: String,
    quality: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
  },
  /// The SDK's frame-cryption state for one participant, by name
  /// (`Ok`, `MissingKey`, `DecryptionFailed`, ...). TypeScript decides which
  /// of these count as a frame that failed to open.
  Encryption { identity: String, state: String },
  /// A video publication appeared, went, muted, or was (un)subscribed: the
  /// seam's `videoChanged`, kept apart from the roster event because a tile
  /// remounting is expensive where a name changing is not. Never raised on a
  /// phone, which draws no tile (`video_phone.rs`).
  #[cfg_attr(not(desktop), allow(dead_code))]
  VideoChanged,
  /// The SFU refreshed this call's token, as it does every few minutes. The
  /// page asks the SFU's `rtc/validate` whether a room still exists
  /// (transport-native.ts), and the join token it started with expires after
  /// 15 minutes, which would make every longer call's answer a 401. Never
  /// logged.
  Token { token: String },
  /// This device's own media after one of its tracks was muted, unmuted,
  /// published or unpublished: the seam's `localChanged`. The page made most
  /// of these changes itself and knows; this is for the ones it did not --
  /// a moderator's mute or stop-video, which the SFU applies and the SDK
  /// mirrors onto the local publication with no other word to the page
  /// (client-voice-2). Read when sent, not taken from the event.
  ///
  /// `screen_stopped`: a share is still published here and the SFU has muted
  /// it, which only a moderator or the grant's police does. Its own word, and
  /// not `screen: false`, because that has innocent readings: this event goes
  /// out for a share being published before the command publishing it has
  /// stored it. The page ends a share on this and on nothing less.
  Local { mic_open: bool, camera: bool, screen: bool, screen_stopped: bool },
}

#[derive(Serialize, Clone, Debug)]
struct Envelope {
  session: u64,
  #[serde(flatten)]
  event: Event,
}

/// A connection word with no disconnect reason: everything but `disconnected`.
fn connection(state: &str, quality: String) -> Event {
  Event::Connection { state: state.into(), quality, reason: None }
}

/// `Event::Local`, read now. The microphone is open when it is published,
/// unmuted and the gate is open -- read from the room's own publications, not
/// `Session::mic`, which a full reconnect's republish leaves behind.
fn local_media(session: u64, room: &Room) -> Event {
  let mic_unmuted = room
    .local_participant()
    .track_publications()
    .into_values()
    .any(|publication| publication.source() == TrackSource::Microphone && !publication.is_muted());
  let (camera, held) = video::local_video(session);
  let shares: Vec<bool> = room
    .local_participant()
    .track_publications()
    .into_values()
    .filter(|publication| publication.source() == TrackSource::Screenshare)
    .map(|publication| publication.is_muted())
    .collect();
  Event::Local {
    mic_open: mic_unmuted && microphone_gate_open(),
    camera,
    // The room's word as well as ours: a share is on from its publish, a
    // moment before `voice_set_screen` stores it, and stays on while a full
    // reconnect has it unpublished.
    screen: held || shares.contains(&false),
    screen_stopped: !shares.is_empty() && !shares.contains(&false),
  }
}

/// Points the handle that named `previous` at the publication that replaced
/// it. Nothing else changes: the track, its source and its capture are the
/// ones the SDK carried across. False when nothing here held it.
fn adopt_republished(session: u64, previous: &TrackSid, publication: &LocalTrackPublication) -> bool {
  {
    let mut guard = SESSION.lock().unwrap();
    if let Some(live) = guard.as_mut().filter(|s| s.id == session) {
      if live.mic.as_ref().is_some_and(|mic| mic.sid() == *previous) {
        live.mic = Some(publication.clone());
        return true;
      }
    }
  }
  video::adopt_republished(session, previous, publication)
}

/// The SFU muted this device's microphone -- a moderator (`moderateVoice`'s
/// `mute`), since the page's own mutes close the gate under `MIC_RECORDING`
/// before this can look. The SDK has already muted the publication; this
/// does the rest of what a mute here does, so the device stops recording and
/// the OS indicator stops saying the microphone is live. The page learns it
/// from `Event::Local`, and its next unmute is an ordinary one.
fn on_microphone_muted_remotely(session: u64, room: &Room) {
  let _sequence = mic_recording_lock();
  if session_id() != Some(session) || !microphone_gate_open() {
    return;
  }
  let muted = room
    .local_participant()
    .track_publications()
    .into_values()
    .any(|publication| publication.source() == TrackSource::Microphone && publication.is_muted());
  if !muted {
    return;
  }
  if let Ok(audio) = platform_audio() {
    // The unmute's `settle_before_start` measures from this stop.
    stop_microphone(&audio, "after a remote mute");
  }
  set_mic_start_failed(session, false);
  set_microphone_gate(false, "after the SFU muted the microphone");
}

fn emit(app: &AppHandle, session: u64, event: Event) {
  if let Err(error) = app.emit(EVENT, Envelope { session, event }) {
    log::warn!("voice: emit failed: {error}");
  }
}

fn apply_playback(shared: &Shared, participant: &RemoteParticipant) {
  for source in [TrackSource::Microphone, TrackSource::ScreenshareAudio] {
    apply_playback_of(shared, participant, source);
  }
}

fn apply_playback_of(shared: &Shared, participant: &RemoteParticipant, source: TrackSource) {
  let key = audio_kind_key(participant.identity().as_str(), source);
  let enabled = shared.playback.lock().unwrap().get(&key).copied();
  let volume = shared.volume.lock().unwrap().get(&key).copied();
  if enabled.is_none() && volume.is_none() {
    return;
  }
  for publication in audio_publications_of(participant, source) {
    if let Some(RemoteTrack::Audio(track)) = publication.track() {
      if let Some(enabled) = enabled {
        track.rtc_track().set_enabled(enabled);
      }
      if let Some(volume) = volume {
        track.rtc_track().set_volume(volume);
      }
    }
  }
}

async fn pump(
  app: AppHandle,
  session: u64,
  room: Arc<Room>,
  shared: Arc<Shared>,
  mut rx: UnboundedReceiver<RoomEvent>,
) {
  let quality = || shared.quality.lock().unwrap().clone();
  while let Some(event) = rx.recv().await {
    match event {
      RoomEvent::Connected { .. } => {
        emit(&app, session, connection("connected", quality()));
        emit(&app, session, Event::Roster { roster: roster(&room) });
      }
      RoomEvent::ParticipantConnected(_) => {
        emit(&app, session, Event::ParticipantJoined);
        emit(&app, session, Event::Roster { roster: roster(&room) });
      }
      RoomEvent::ParticipantDisconnected(_) => {
        emit(&app, session, Event::ParticipantLeft);
        emit(&app, session, Event::Roster { roster: roster(&room) });
      }
      RoomEvent::TrackSubscribed { participant, publication, .. } => {
        log::info!(
          "voice: subscribed to {} from {} ({:?})",
          publication.sid(),
          participant.identity(),
          publication.encryption_type()
        );
        // A cryptor was just created for this track; put it on the index
        // everything else is on. Harmless for a receiver (the frame trailer
        // names its own index), and what makes the walk complete.
        let index = *shared.key_index.lock().unwrap();
        apply_key_index(&room, index);
        apply_playback(&shared, &participant);
        emit(&app, session, Event::Roster { roster: roster(&room) });
        if publication.kind() == TrackKind::Video {
          video::on_video_event(&app, session, &room);
        }
      }
      RoomEvent::TrackUnsubscribed { publication, participant, .. } => {
        log::info!("voice: unsubscribed from {} from {}", publication.sid(), participant.identity());
        emit(&app, session, Event::Roster { roster: roster(&room) });
        if publication.kind() == TrackKind::Video {
          video::on_unsubscribed(session, participant.identity().as_str(), publication.source());
          video::on_video_event(&app, session, &room);
        }
      }
      RoomEvent::TrackPublished { publication, .. }
      | RoomEvent::TrackUnpublished { publication, .. } => {
        emit(&app, session, Event::Roster { roster: roster(&room) });
        if publication.kind() == TrackKind::Video {
          video::on_video_event(&app, session, &room);
        }
      }
      RoomEvent::TrackMuted { participant, publication }
      | RoomEvent::TrackUnmuted { participant, publication } => {
        emit(&app, session, Event::Roster { roster: roster(&room) });
        if matches!(participant, Participant::Local(_)) && publication.is_muted() {
          match publication.source() {
            TrackSource::Microphone => on_microphone_muted_remotely(session, &room),
            TrackSource::Camera => video::on_camera_muted_remotely(session),
            _ => {}
          }
        }
        if publication.kind() == TrackKind::Video {
          video::on_video_event(&app, session, &room);
        }
        if matches!(participant, Participant::Local(_)) {
          emit(&app, session, local_media(session, &room));
        }
      }
      RoomEvent::LocalTrackPublished { .. } | RoomEvent::LocalTrackUnpublished { .. } => {
        emit(&app, session, local_media(session, &room));
      }
      // A full reconnect published this track again, as a new publication
      // with a new sender. Two things of ours belong to the old one.
      //
      // Its cryptor is new and on slot 0, where the call's first key lives;
      // the call is on another, and a browser holds nothing at 0. Unwalked,
      // everybody else hears silence while both ends read connected and
      // unmuted, until the next key change (rig, 2026-12-22: 2 of 2 with a
      // stopped share's sound parked). It went unseen because the peer's own
      // `TrackSubscribed` usually lands after this and walks it by luck.
      //
      // And every handle we kept names a publication the server has
      // forgotten: a mute through it is never announced, and a share stopped
      // through it stays published.
      RoomEvent::LocalTrackRepublished { previous_sid, publication, .. } => {
        let index = *shared.key_index.lock().unwrap();
        let cryptors = apply_key_index(&room, index);
        log::info!(
          "voice: {previous_sid} republished as {} after a reconnect -- {cryptors} cryptor(s) on index {index}",
          publication.sid()
        );
        let ours = adopt_republished(session, &previous_sid, &publication);
        if !ours && publication.source() == TrackSource::Screenshare {
          // Stopped while it was being republished: that stop could only
          // name the old publication, so this one is a share nobody can end.
          log::info!("voice: the share was stopped during the reconnect -- unpublishing it");
          if let Err(error) = room.local_participant().unpublish_track(&publication.sid()).await {
            log::warn!("voice: unpublish a republished share: {error}");
          }
        }
        emit(&app, session, local_media(session, &room));
      }
      RoomEvent::ParticipantEncryptionStatusChanged { .. }
      | RoomEvent::ParticipantNameChanged { .. }
      | RoomEvent::ParticipantMetadataChanged { .. } => {
        emit(&app, session, Event::Roster { roster: roster(&room) });
      }
      RoomEvent::ActiveSpeakersChanged { .. } => {
        emit(&app, session, Event::Speakers { roster: roster(&room) });
      }
      RoomEvent::ConnectionQualityChanged { quality: q, participant } => {
        if matches!(participant, Participant::Local(_)) {
          let word = format!("{q:?}").to_lowercase();
          *shared.quality.lock().unwrap() = word.clone();
          emit(&app, session, connection("connected", word));
        }
      }
      RoomEvent::ConnectionStateChanged(state) => {
        let word = match state {
          ConnectionState::Connected => "connected",
          ConnectionState::Reconnecting => "reconnecting",
          // Said by `RoomEvent::Disconnected` below, which the SDK dispatches
          // straight after this one and which alone carries the reason.
          ConnectionState::Disconnected => continue,
        };
        emit(&app, session, connection(word, quality()));
      }
      RoomEvent::Reconnecting => {
        emit(&app, session, connection("reconnecting", quality()));
      }
      RoomEvent::Reconnected => {
        emit(&app, session, connection("connected", quality()));
        emit(&app, session, Event::Roster { roster: roster(&room) });
        // The SDK sends this after the last republish, so no cryptor is made
        // after this walk that nothing else will walk.
        apply_key_index(&room, *shared.key_index.lock().unwrap());
        // A full reconnect has just republished every local track, a parked
        // share's sound (muted) included, and the new senders' `MuteStream`
        // comes with the next offer: see point 3 above
        // `set_microphone_gate`. After a resume this finds nothing to do.
        recheck_microphone("after a reconnect");
      }
      RoomEvent::Disconnected { reason } => {
        log::info!("voice: disconnected ({reason:?})");
        *shared.disconnect_reason.lock().unwrap() = Some(format!("{reason:?}"));
        emit(
          &app,
          session,
          Event::Connection {
            state: "disconnected".into(),
            quality: quality(),
            reason: Some(format!("{reason:?}")),
          },
        );
      }
      RoomEvent::TokenRefreshed { token } => {
        shared.token.lock().unwrap().clone_from(&token);
        emit(&app, session, Event::Token { token });
      }
      RoomEvent::E2eeStateChanged { participant, state } => {
        log::info!("voice: e2ee state for {} is {state:?}", participant.identity());
        emit(
          &app,
          session,
          Event::Encryption {
            identity: participant.identity().to_string(),
            state: format!("{state:?}"),
          },
        );
      }
      _ => {}
    }
  }
  log::debug!("voice: pump for session {session} ended");
}

// -- commands ---------------------------------------------------------------

/// Feature detection for the TypeScript side: the command exists only in a
/// desktop shell, so `invoke` failing is the answer on the phones and on
/// the web. Also acquires the audio device module, per the header.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
  livekit_rev: &'static str,
  recording_devices: usize,
  playout_devices: usize,
  aec: String,
  agc: String,
  ns: String,
  /// Whether this shell both captures **and** renders video natively
  /// (video.rs): macOS since 2026-09-08, Windows since stage W4 opened its
  /// camera (capture.rs's `win`). Kept as one boolean because a shell older
  /// than the split answers only this, and a page reading it alone still
  /// gets a true answer. Feature-detected by the page, never derived from a
  /// platform name.
  video: bool,
  /// The shell can capture a screen or window with a picker of its own
  /// (Windows since 2026-09-09; stage W1). Split from `video` because
  /// Windows captures long before it can draw a received tile, and the
  /// page has to be able to offer the screen button while the camera
  /// button is still the engine switch.
  screen_capture: bool,
  /// The shell can draw received tiles natively (macOS; Windows after W3).
  video_render: bool,
  /// The shell can carry a screen share's own sound (`screen_audio`):
  /// Windows since W2, through our picker's checkbox; macOS 14 and later
  /// since stage M (2026-12-19), through the OS sheet, which has no checkbox
  /// -- so the page decides whether to ask (transport-rules.ts's
  /// `screenShareAudioAsk`). Absent from an older shell, which reads false,
  /// and a page then never asks a macOS shell for sound it cannot carry.
  screen_audio: bool,
  /// The shell can put a received track in a window of its own
  /// (`voice_popout_open`; call-layout-plan.md stage 5). The page offers
  /// its picture-in-picture entry on this, so a shell older than the
  /// command never shows a button that would fail.
  pop_out: bool,
}

/// Whether a share's sound can be carried: Windows' process loopback, or
/// macOS's own ScreenCaptureKit stream where the OS sheet exists (14+).
fn screen_audio_capable() -> bool {
  #[cfg(target_os = "windows")]
  return true;
  #[cfg(target_os = "macos")]
  return screen_sck::available();
  #[cfg(not(any(target_os = "windows", target_os = "macos")))]
  return false;
}

#[tauri::command]
pub fn voice_probe(app: AppHandle) -> VoiceResult<Probe> {
  let audio = platform_audio()?;
  #[cfg(desktop)]
  render::remember_app(&app);
  start_device_poller(app);
  let probe = Probe {
    livekit_rev: LIVEKIT_REV,
    video: cfg!(any(target_os = "macos", target_os = "windows")),
    // libwebrtc's `DesktopCapturer` is implemented on both, and off macOS
    // `voice_set_screen` now refuses to start without a source the person
    // chose (video.rs), which is what makes offering it safe.
    screen_capture: cfg!(any(target_os = "macos", target_os = "windows")),
    video_render: cfg!(any(target_os = "macos", target_os = "windows")),
    screen_audio: screen_audio_capable(),
    pop_out: cfg!(any(target_os = "macos", target_os = "windows")),
    recording_devices: audio.recording_devices().count(),
    playout_devices: audio.playout_devices().count(),
    aec: format!("{:?}", audio.active_aec_type()),
    agc: format!("{:?}", audio.active_agc_type()),
    ns: format!("{:?}", audio.active_ns_type()),
  };
  // Regression row D-43 reads the three capability booleans, and until
  // 2026-09-09 the only place they existed was the page's own devtools --
  // which this shell does not relay. Logged from the struct rather than
  // from the `cfg!`s again, so the line cannot come to disagree with the
  // answer the page was actually given.
  log::info!(
    "voice: probe video={} screenCapture={} videoRender={} screenAudio={} ({} input(s), {} output(s))",
    probe.video,
    probe.screen_capture,
    probe.video_render,
    probe.screen_audio,
    probe.recording_devices,
    probe.playout_devices
  );
  // `WHERRY_DEV_SCREEN_SOURCES=1`, debug builds only: log what our own
  // picker would list, at boot, so row S-09's "is there anything to show"
  // half can be read without a call and without a second person. Deliberately
  // the *same* call the picker makes rather than a probe of its own -- a
  // separate instrument would be testing a copy. Off unless asked, because
  // enumerating windows is not free and nothing else needs it at boot.
  #[cfg(all(desktop, debug_assertions))]
  if std::env::var("WHERRY_DEV_SCREEN_SOURCES").ok().as_deref() == Some("1") {
    let sources = capture::screen_sources();
    log::info!("voice: screen sources ({} found)", sources.len());
    for source in &sources {
      log::info!("voice:   {:?} {} = {:?}", source.kind, source.id, source.title);
    }
  }
  // `WHERRY_DEV_CAMERAS=1`, debug builds only: log what the camera picker
  // would list, at boot, so row D-58 can be read without opening Settings.
  // `=open` (or `=open:<height>`) goes on to open the first camera for five
  // seconds and close it, so D-61's log half, D-63's pitch and D-64's branch
  // can be read without a call. The same two calls the picker and a call
  // make, for the same reason as the knob above.
  #[cfg(all(desktop, debug_assertions))]
  if let Ok(knob) = std::env::var("WHERRY_DEV_CAMERAS") {
    let cameras = video::voice_video_devices().unwrap_or_default();
    log::info!("voice: cameras ({} found)", cameras.len());
    for camera in &cameras {
      log::info!("voice:   {:?} = {:?}", camera.label, camera.device_id);
    }
    if let Some(rest) = knob.strip_prefix("open") {
      let height = rest.strip_prefix(':').and_then(|h| h.parse().ok()).unwrap_or(720);
      // A blocking task on Tauri's runtime, never a bare thread:
      // `NativeVideoSource::new` calls `tokio::spawn` and panics without one
      // (render_win.rs's dev tile says the same), and a call's camera is
      // opened from exactly this kind of task.
      tauri::async_runtime::spawn_blocking(move || video::dev_open_camera(height));
    }
  }
  Ok(probe)
}

/// `devices.ts`'s shape: labels are real and ids are stable, with no
/// permission grant needed -- the two things the browser's enumeration
/// cannot offer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
  device_id: String,
  label: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevices {
  inputs: Vec<AudioDevice>,
  outputs: Vec<AudioDevice>,
  /// The Windows default output's id, `null` when Windows has none; absent
  /// where this shell leaves playout to the platform (`playout.rs`). The
  /// page reads its presence as "this shell can follow the default".
  #[serde(skip_serializing_if = "Option::is_none")]
  default_output: Option<Option<String>>,
  /// The Windows default input's id, `null` when Windows has none; absent
  /// where the list names the default itself (macOS's `default` entry). The
  /// page's "Default" mid-call moves the live call here (`playout.rs`).
  #[serde(skip_serializing_if = "Option::is_none")]
  default_input: Option<Option<String>>,
}

fn list_devices(audio: &PlatformAudio) -> AudioDevices {
  AudioDevices {
    inputs: audio
      .recording_devices()
      .map(|d| AudioDevice { device_id: d.id.as_str().to_string(), label: d.name })
      .collect(),
    outputs: audio
      .playout_devices()
      .map(|d| AudioDevice { device_id: d.id.as_str().to_string(), label: d.name })
      .collect(),
    default_output: None,
    default_input: None,
  }
}

#[tauri::command]
pub fn voice_devices() -> VoiceResult<AudioDevices> {
  Ok(playout::devices_with_default(&platform_audio()?))
}

static DEVICE_POLLER: AtomicBool = AtomicBool::new(false);

/// Re-read the device list every `DEVICE_POLL_MS` for the life of the
/// process and emit `voice-devices` when it differs from the last reading.
/// On Windows the reading includes the default output, so a change of the
/// Windows default is a change here too: nothing else would tell the page
/// (row D-72 -- the list is the same, only the default moved).
/// The device module raises no hot-plug event of its own (the plan's §5.1),
/// and a poll here costs a few Core Audio property reads rather than an IPC
/// round trip from a page timer that may be throttled. Started once, by the
/// first probe.
fn start_device_poller(app: AppHandle) {
  if DEVICE_POLLER.swap(true, Ordering::SeqCst) {
    return;
  }
  tauri::async_runtime::spawn(async move {
    let mut ticks = tokio::time::interval(std::time::Duration::from_millis(DEVICE_POLL_MS));
    let mut last: Option<Vec<(String, String)>> = None;
    loop {
      ticks.tick().await;
      let Ok(audio) = platform_audio() else { continue };
      let devices = playout::devices_with_default(&audio);
      let default_output = match &devices.default_output {
        Some(Some(id)) => Some(id.clone()),
        Some(None) => Some("none".to_string()),
        None => None,
      };
      // The default input too, so a change of only the Windows default
      // input reaches the page, whose "Default" reads it.
      let default_input = match &devices.default_input {
        Some(Some(id)) => Some(id.clone()),
        Some(None) => Some("none".to_string()),
        None => None,
      };
      let key: Vec<(String, String)> = devices
        .inputs
        .iter()
        .map(|d| (format!("in:{}", d.device_id), d.label.clone()))
        .chain(devices.outputs.iter().map(|d| (format!("out:{}", d.device_id), d.label.clone())))
        .chain(default_output.iter().map(|id| ("default-out".to_string(), id.clone())))
        .chain(default_input.iter().map(|id| ("default-in".to_string(), id.clone())))
        .collect();
      // The first reading is logged as an inventory rather than skipped as
      // "not a change". Only emitting on a difference is right -- the event
      // exists to re-list the pickers -- but only *logging* on a difference
      // meant a machine where nothing is ever replugged printed no device
      // line at all, so D-27 had nothing to read and no way to tell "the
      // poller is working and the list is static" from "the poller is dead".
      let first = last.is_none();
      let changed = last.as_ref().is_some_and(|previous| previous != &key);
      last = Some(key);
      // The default only where this shell reads one, so a macOS line is
      // byte-for-byte what it was.
      let default_note = format!(
        "{}{}",
        default_output.as_deref().map(|id| format!(", default output {id}")).unwrap_or_default(),
        default_input.as_deref().map(|id| format!(", default input {id}")).unwrap_or_default()
      );
      if first {
        log::info!(
          "voice: devices at start ({} input(s), {} output(s){default_note})",
          devices.inputs.len(),
          devices.outputs.len()
        );
      }
      if changed {
        log::info!(
          "voice: devices changed ({} input(s), {} output(s){default_note})",
          devices.inputs.len(),
          devices.outputs.len()
        );
        if let Err(error) = app.emit(DEVICES_EVENT, &devices) {
          log::warn!("voice: emit devices failed: {error}");
        }
      }
    }
  });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyArgs {
  /// The MLS exporter secret, 32 bytes.
  secret: Vec<u8>,
  /// Already reduced to the ring by `rules.ts`'s `keyIndexFor`.
  key_index: i32,
}

/// The microphone's processing switches, already decided (prefs.ts). They
/// are the audio source's options, so they apply to the track this call
/// publishes; the engine is WebRTC's software APM on every desktop.
#[derive(Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProcessingArgs {
  echo_cancellation: bool,
  noise_suppression: bool,
  auto_gain_control: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectArgs {
  url: String,
  token: String,
  e2ee: bool,
  max_bitrate: u64,
  processing: ProcessingArgs,
  /// Ids from `voice_devices`, already checked against the current list by
  /// the TypeScript side; `None` means the platform default.
  mic_device_id: Option<String>,
  speaker_device_id: Option<String>,
  key: Option<KeyArgs>,
  /// Opaque to the shell: what the page wants back if it is reloaded while
  /// this call runs (client/src/voice/handoff.ts). Absent from a page built
  /// before 2026-09-27, whose calls cannot be picked up and are closed by
  /// the next page instead.
  #[serde(default)]
  handoff: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
  session: u64,
  connect_ms: u64,
  roster: Roster,
}

#[tauri::command]
pub async fn voice_connect(app: AppHandle, args: ConnectArgs) -> VoiceResult<ConnectResult> {
  // First, so every way out drops it -- and a success drops it only after
  // the session is stored at the end. A connect already on its way is
  // refused with the same code as a call already running: the page has no
  // separate path for either, and a second code would be one more thing an
  // older page does not know.
  let Some(_in_flight) = ConnectInFlight::claim() else {
    return Err(VoiceError::new("already_connected", "a call is already connecting"));
  };
  {
    let guard = SESSION.lock().unwrap();
    if guard.is_some() {
      return Err(VoiceError::new("already_connected", "a call is already running"));
    }
    // A cancel meant for an earlier connect is not this one's.
    CONNECT_CANCELLED.store(false, Ordering::SeqCst);
  }
  let started = Instant::now();
  let audio = platform_audio()?;
  #[cfg(desktop)]
  render::remember_app(&app);

  // The engine's one-time init first, so that nothing below is undone by it
  // (see `hold_media_engine`). Every line below this one in the log is then a
  // choice that stands for the call.
  let engine_held = match hold_media_engine() {
    EngineHold::Now { ms } => {
      log::info!(
        "voice: media engine initialised and held in {ms} ms, before this call's devices and echo settings"
      );
      true
    }
    EngineHold::Already => {
      log::info!("voice: media engine already held -- no engine init in this call");
      true
    }
    EngineHold::Failed(error) => {
      log::warn!(
        "voice: could not hold the media engine ({error}); unless an earlier PeerConnection still holds it, the engine's init in the connect will replace this call's devices with the defaults (the built-in echo canceller is still turned off after the connect, and the hold is tried again once connected)"
      );
      false
    }
  };
  // Nothing may record until this call's microphone is published: a share
  // with audio started before that would otherwise open it (row D-69; the
  // gate is described above `set_microphone_gate`). `voice_set_mic(true)`
  // opens it.
  set_microphone_gate(false, "at connect");

  // Say which devices this call actually opened, by id and by name.
  //
  // Nothing used to. The id was set silently on success, the mid-call switch
  // commands logged nothing at all, and `voice: devices changed` prints two
  // integers and never fires on a first reading -- so on a machine where
  // nothing is replugged it never appears. That left "the call connects and
  // captures nothing" and "the call connects and captures from the wrong
  // device" indistinguishable, and a moving microphone level is not evidence
  // the intended device is open. Device ids are the one genuinely
  // platform-shaped part of this engine (macOS hands back a UID, Windows a
  // WASAPI endpoint string like `{0.0.1.00000000}.{guid}`), and Windows has
  // never run it, so this is the readout that makes the first pass there
  // falsifiable rather than merely observed.
  let devices = list_devices(&audio);
  log::info!(
    "voice: device inventory -- {} input(s), {} output(s)",
    devices.inputs.len(),
    devices.outputs.len()
  );
  for d in devices.inputs.iter().chain(devices.outputs.iter()) {
    log::info!("voice:   {} = {:?}", d.device_id, device_label(&d.label));
  }
  let name_of = |id: &str| {
    devices
      .inputs
      .iter()
      .chain(devices.outputs.iter())
      .find(|d| d.device_id == id)
      .map(|d| device_label(&d.label))
      .unwrap_or_else(|| "NOT IN THE LIST".to_string())
  };

  // `switch_*` rather than `set_*`, and it is not a preference -- it is what
  // makes the **second** call in a process work.
  //
  // Measured on Windows 2026-09-10, twice from a cold start: call one
  // connects, call two fails outright with `set_playout_device:
  // DeviceNotFound` and the person sees "Could not connect to the voice
  // server". The device is still in the shell's own inventory a line
  // earlier, so it is not gone; what has changed is that WebRTC started
  // playout during the first call and never stopped it, and the ADM
  // refuses a device change while playout is initialised. The SDK's
  // `set_playout_device` says in its own comment that it deliberately does
  // not init or start, so it has no idea it has to stop first;
  // `switch_playout_device` is the sibling that does the
  // stop/change/init/start sequence, and on a first call
  // (`playout_is_initialized()` false) it does exactly what `set_` did.
  //
  // Only bites somebody who has *chosen* a device -- the `None` arms below
  // leave the platform default alone and never call either -- which is why
  // it survived the 2026-09-09 pass. The recording side is switched for the
  // same reason rather than because it was seen to fail.
  match args.mic_device_id.as_deref() {
    Some(id) => {
      log::info!("voice: capture requested {id} ({})", name_of(id));
      audio
        .switch_recording_device(&RecordingDeviceId::from_unchecked_guid(id))
        .map_err(|e| VoiceError::new("device", format!("switch_recording_device: {e:?}")))?;
    }
    None => log::info!("voice: capture left at the platform default"),
  }
  match args.speaker_device_id.as_deref() {
    // The page checked the id against the list a moment ago; if the device
    // went in between, the call falls back to the default rather than
    // failing (the same decision the page makes mid-call).
    Some(id) if devices.outputs.iter().any(|d| d.device_id == id) => {
      log::info!("voice: playout requested {id} ({})", name_of(id));
      playout::apply(&audio, id)?;
    }
    Some(id) => {
      log::warn!("voice: playout requested {id}, which is no longer in the list -- using the default");
      if let Err(error) = playout::at_connect(&audio) {
        log::warn!("voice: playout could not be put on the default: {}", error.message);
      }
    }
    // On Windows, the default resolved now and selected by id, so a call no
    // longer inherits whatever device the last call's playout was moved to
    // (`playout.rs`); elsewhere nothing, as before. A failure here is not
    // worth failing the call over: the module's own default still stands.
    None => {
      if let Err(error) = playout::at_connect(&audio) {
        log::warn!("voice: playout could not be put on the default: {}", error.message);
      }
    }
  }
  // Zero outputs is not a warning about a preference, it is "nobody will hear
  // anything" -- and it is a real state: this project's Windows box enumerated
  // 0 active render endpoints out of 57 known ones on 2026-09-09.
  if devices.outputs.is_empty() {
    log::warn!("voice: no active output device -- the call will connect and play to nothing");
  }
  if devices.inputs.is_empty() {
    log::warn!("voice: no active input device -- the call will connect and capture nothing");
  }
  // Before the microphone track exists: these are its source's options. With
  // `prefer_hardware_processing` false this also turns a built-in canceller
  // off where the module has one (Windows' DMO; `BuiltInAECIsAvailable` is 1
  // even on the rig's VM), and after `hold_media_engine` nothing turns it back
  // on before `builtin_aec_off` checks it after the connect. The
  // `aec=Hardware` in the line below means only that one is *available*.
  let processing = args.processing;
  if let Err(error) = audio.configure_audio_processing(AudioProcessingOptions {
    echo_cancellation: processing.echo_cancellation,
    noise_suppression: processing.noise_suppression,
    auto_gain_control: processing.auto_gain_control,
    prefer_hardware_processing: PREFER_HARDWARE_PROCESSING,
  }) {
    // Only the hardware path can fail; a call is still worth having with
    // the defaults, and `builtin_aec_off` reports the canceller's state.
    log::warn!("voice: configure_audio_processing: {error:?}");
  }
  log::info!(
    "voice: audio processing modules available aec={:?} ns={:?} agc={:?} (Hardware means present, not enabled; builtin_aec_off reports the canceller)",
    audio.active_aec_type(),
    audio.active_ns_type(),
    audio.active_agc_type()
  );

  let shared = Arc::new(Shared::default());
  shared.token.lock().unwrap().clone_from(&args.token);
  *shared.quality.lock().unwrap() = "unknown".into();

  let keys = if args.e2ee {
    let key = args
      .key
      .ok_or_else(|| VoiceError::new("key_required", "e2ee is on but no key was given"))?;
    // transport-webview.ts's CallKeyProvider, parameter for parameter, plus
    // the derivation the JS side gets for free from createKeyMaterialFromBuffer.
    let options = KeyProviderOptions {
      ratchet_window_size: 0,
      ratchet_salt: RATCHET_SALT.to_vec(),
      failure_tolerance: -1,
      key_ring_size: KEYRING_SIZE,
      key_derivation_algorithm: KeyDerivationAlgorithm::HKDF,
    };
    let provider = KeyProvider::with_shared_key(options, key.secret.clone());
    provider.set_shared_key(key.secret, key.key_index);
    *shared.key_index.lock().unwrap() = key.key_index;
    Some(provider)
  } else {
    None
  };

  let mut options = RoomOptions::default();
  options.auto_subscribe = true;
  // Dynacast: the SFU tells this sender to stop encoding a simulcast layer
  // nobody subscribes to. Adaptive stream is deliberately *off*: which
  // layer a tile wants is the session's rule (rules.ts's subscriptionFor)
  // and arrives through voice_set_video_subscription; a second mechanism
  // guessing from element sizes would fight it.
  options.dynacast = true;
  options.encryption = keys
    .clone()
    .map(|key_provider| E2eeOptions { encryption_type: EncryptionType::Gcm, key_provider });
  // `WHERRY_FORCE_RELAY=1`, debug builds only (docs/prompts/turn-relay-plan.md
  // §5.1): relay-only ICE for this call, so a relay row can be read on a
  // network where a direct path works. The policy and nothing else:
  // `ice_servers` stays empty, because the SDK copies the SFU's TURN list
  // from the join (and reconnect) response only while it is empty
  // (`rtc_session.rs`'s `make_rtc_config`), so any list here would replace
  // the relay under test.
  #[cfg(debug_assertions)]
  if std::env::var("WHERRY_FORCE_RELAY").ok().as_deref() == Some("1") {
    options.rtc_config.ice_transport_type =
      livekit::webrtc::peer_connection_factory::IceTransportsType::Relay;
    log::info!("voice: WHERRY_FORCE_RELAY=1 -- this call's ICE is relay-only");
  }

  // The SDK's connect, raced against a hang-up (`CONNECT_CANCEL`). In a
  // block so the pinned futures, which borrow `args`, are gone before the
  // session takes `args.url`.
  let (room, rx) = {
    // Enabled before the flag is read: a disconnect between the read and the
    // race still wakes this waiter.
    let mut cancel = std::pin::pin!(CONNECT_CANCEL.notified());
    cancel.as_mut().enable();
    // Hung up while the devices and the key were being set up: nothing to
    // close yet, so do not open anything.
    if CONNECT_CANCELLED.load(Ordering::SeqCst) {
      log::info!("voice: connect cancelled by a hang-up before it reached the SFU");
      return Err(VoiceError::new("cancelled", "the call was hung up while it connected"));
    }
    // What dropping this future unfinished leaves, read in the pinned fork
    // (06f0a5d) -- **believed**, from the source:
    // - Before the engine exists (the signal join, `wait_pc_connection`), the
    //   drop is what the SDK itself does to a failed attempt before it
    //   retries: the half-built `RtcSession` goes without `close()`; its
    //   tasks stop on its dropped `close_tx`, its PeerConnections close when
    //   the last reference goes, and the engine stays initialised because
    //   `MEDIA_ENGINE` holds it. The signal socket's own task outlives it
    //   until the SFU closes the socket -- which the page's leave causes, as
    //   the server evicts this device from the room.
    // - Once `RtcEngine::connect` has returned, a drop would strand the
    //   engine: its task holds the engine and the engine holds the task's
    //   `close_tx`, so nothing ends either, and a connected room would stay
    //   in the process. The only suspension point after that is `Room::connect`'s
    //   last `inner.handle.lock().await`, on a mutex nobody else holds yet,
    //   which is ready on its first poll unless tokio's cooperative budget has
    //   run out and makes it yield. `unconstrained` takes the budget away,
    //   so once the engine exists this future runs to its end in the same
    //   poll and the cancel can no longer win; the store below then closes
    //   the room as it did before.
    let connecting = std::pin::pin!(tokio::task::unconstrained(Room::connect(
      &args.url,
      &args.token,
      options
    )));
    match futures_util::future::select(connecting, cancel).await {
      futures_util::future::Either::Left((connected, _)) => match connected {
        Ok(connected) => connected,
        Err(error) => {
          // Our own line: until 2026-10-01 a failed connect left only the
          // SDK's retry lines, so "why did this call never connect" (and
          // whether a hang-up was involved) had no answer in the shell's log.
          log::warn!(
            "voice: connect failed after {} ms{}: {error}",
            started.elapsed().as_millis(),
            if CONNECT_CANCELLED.load(Ordering::SeqCst) { " (after a hang-up)" } else { "" }
          );
          return Err(VoiceError::new("connect_failed", error.to_string()));
        }
      },
      futures_util::future::Either::Right(((), connecting)) => {
        drop(connecting);
        log::info!(
          "voice: connect cancelled by a hang-up inside the SDK's connect after {} ms -- dropped it, nothing stored",
          started.elapsed().as_millis()
        );
        return Err(VoiceError::new("cancelled", "the call was hung up while it connected"));
      }
    }
  };
  let room = Arc::new(room);
  let id = NEXT_SESSION.fetch_add(1, Ordering::SeqCst);
  log::info!(
    "voice: session {id} connected to {} as {} in {} ms (e2ee {}, key index {})",
    room.name(),
    room.local_participant().identity(),
    started.elapsed().as_millis(),
    keys.is_some(),
    *shared.key_index.lock().unwrap()
  );
  // A hold that failed before the connect is tried again now. The call's own
  // PeerConnection has initialised the engine and is still alive, so creating
  // the hold cannot run the engine's `Init` again -- it only adds a
  // reference. What it buys is the
  // hang-up: without a hold, the call's PeerConnection is the engine's last
  // reference, and once PeerConnections are really destroyed at hang-up
  // (patches/rust-sdks-room-session-release.md) dropping it would run the
  // engine's `Terminate` into the `PlatformAudio` this shell keeps, and the
  // next call's `Init` would repeat this call's device defect. Taken now,
  // the defect stays with this one call, as it always did. That fork change
  // is pinned (the sixth commit, 2026-09-29), so a hold taken here is what
  // keeps the engine initialised across this call's hang-up when the hold
  // before the connect failed. `engine_held` keeps its meaning: whether the
  // init ran before this call's choices.
  if !engine_held {
    match hold_media_engine() {
      EngineHold::Failed(error) => log::warn!(
        "voice: could not hold the media engine after connect either ({error}); if this call's PeerConnection is the engine's last reference, hanging up terminates the engine and the next call's init replaces its devices again"
      ),
      EngineHold::Now { ms } => log::info!(
        "voice: media engine held after connect in {ms} ms -- this call ran the engine's init, the next will not"
      ),
      EngineHold::Already => log::info!("voice: media engine already held after connect"),
    }
  }
  // Before `SESSION` is set, so before `voice_set_mic` can publish and
  // initialise recording.
  builtin_aec_off(&audio, processing, engine_held, "after connect");
  let pump_task =
    tauri::async_runtime::spawn(pump(app.clone(), id, room.clone(), shared.clone(), rx));
  // Debug builds: ask the page, from the shell's side, whether it is still
  // running -- an eval runs even when the page's own timers are throttled,
  // so a pong that stops means the page itself is suspended.
  #[cfg(all(desktop, debug_assertions))]
  {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
      let mut ticks = tokio::time::interval(std::time::Duration::from_secs(5));
      loop {
        ticks.tick().await;
        if session_id() != Some(id) {
          break;
        }
        if let Some(window) = app.webview_windows().into_values().next() {
          let script = format!(
            "window.__TAURI_INTERNALS__.invoke('voice_pong', {{ session: {id}, sentAt: {}, visibility: document.visibilityState, focus: document.hasFocus() }})",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
          );
          if let Err(error) = window.eval(&script) {
            log::warn!("voice: ping eval failed: {error}");
          }
        }
      }
    });
  }

  let result = ConnectResult {
    session: id,
    connect_ms: started.elapsed().as_millis() as u64,
    roster: roster(&room),
  };

  // Another connect could not have raced in: this one holds the only
  // `ConnectInFlight` claim, and `session_id()` was None once it had it.
  // Stored only if nobody hung up meanwhile, decided under the same lock the
  // disconnect takes (`CONNECT_CANCELLED`).
  let session = Session {
    id,
    room,
    keys,
    shared,
    mic: None,
    mic_asked: 0,
    max_bitrate: args.max_bitrate,
    processing,
    engine_held,
    mic_start_failed: false,
    pump: pump_task,
    started,
    url: args.url,
    handoff: args.handoff,
  };
  let refused = {
    let mut guard = SESSION.lock().unwrap();
    if CONNECT_CANCELLED.load(Ordering::SeqCst) {
      Some(session)
    } else {
      *guard = Some(session);
      None
    }
  };
  if let Some(Session { room, keys, pump, .. }) = refused {
    log::info!(
      "voice: session {id} was hung up while it connected -- closing it rather than keeping it"
    );
    if let Err(error) = room.close().await {
      log::warn!("voice: close after a cancelled connect: {error}");
    }
    pump.abort();
    drop(keys);
    return Err(VoiceError::new("cancelled", "the call was hung up while it connected"));
  }
  Ok(result)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectResult {
  close_ms: u64,
  lifetime_ms: u64,
}

/// Idempotent: a second call, or one with no session, answers zeros. With no
/// session but a connect in flight, that connect is the call being hung up:
/// it is told to close instead of storing its session (`CONNECT_CANCELLED`),
/// and woken if it is waiting inside `Room::connect` (`CONNECT_CANCEL`), so it
/// answers `cancelled` and lets go of its claim at once.
#[tauri::command]
pub async fn voice_disconnect() -> VoiceResult<DisconnectResult> {
  // Call details at hang-up, for the release log (shell_log.rs): read before
  // the session is taken, bounded so a stuck stats call cannot hold the
  // hang-up, and logged once the room is closed.
  //
  // The microphone goes silent first: the person has pressed Hang up, and up
  // to 300 ms of stats is up to 300 ms more of them. The track is disabled
  // rather than muted, so the reading still says what the microphone was
  // doing and nobody is sent a mute they would see for a third of a second.
  #[cfg(desktop)]
  let health = {
    // Read first, for the line below: with no other live sender, disabling
    // the track stops the device's recording, and the reading then called
    // every healthy call's microphone SILENT (rig, 2026-12-22).
    let recording = platform_audio().map(|audio| audio.is_recording_initialized()).unwrap_or(false);
    let mic = SESSION.lock().unwrap().as_ref().and_then(|s| s.mic.clone());
    if let Some(LocalTrack::Audio(track)) = mic.as_ref().and_then(|p| p.track()) {
      track.rtc_track().set_enabled(false);
    }
    tokio::time::timeout(std::time::Duration::from_millis(300), voice_stats())
      .await
      .ok()
      .and_then(Result::ok)
      .map(|mut stats| {
        if recording {
          stats["mic"]["systemMuted"] = json!(false);
        }
        stats
      })
  };
  let taken = {
    let mut guard = SESSION.lock().unwrap();
    let taken = guard.take();
    if taken.is_none() && CONNECT_IN_FLIGHT.load(Ordering::SeqCst) {
      CONNECT_CANCELLED.store(true, Ordering::SeqCst);
      // Under the lock, after the flag: see `CONNECT_CANCEL`.
      CONNECT_CANCEL.notify_waiters();
      log::info!("voice: disconnect requested while a connect is in flight -- it will close instead of storing its call");
    }
    taken
  };
  let Some(session) = taken else {
    return Ok(DisconnectResult { close_ms: 0, lifetime_ms: 0 });
  };
  let Session { room, keys, mic, pump, started, .. } = session;
  log::info!("voice: disconnect requested after {} ms", started.elapsed().as_millis());
  // Video first: devices closed and tiles gone before the room closes
  // under their tracks.
  video::teardown().await;
  // The microphone first, so the sender's channel is torn down through the
  // SDK's own unpublish path before the peer connection closes under it.
  if let Some(publication) = mic {
    if let Err(error) = room.local_participant().unpublish_track(&publication.sid()).await {
      log::warn!("voice: unpublish on disconnect: {error}");
    }
    log::info!("voice: microphone unpublished");
  }
  if let Ok(audio) = platform_audio() {
    // After any check already under way, which read the session before it
    // was taken above; every later one finds no session.
    let _sequence = mic_recording_lock();
    // A call started straight after this one waits out the settle too.
    stop_microphone(&audio, "on disconnect");
    // After the stop, so the stop reaches the device (a closed gate turns
    // the proxy's `StopRecording` into bookkeeping only).
    set_microphone_gate(false, "at hang-up");
  }
  log::info!("voice: closing room");
  let t0 = Instant::now();
  if let Err(error) = room.close().await {
    log::warn!("voice: close: {error}");
  }
  let close_ms = t0.elapsed().as_millis() as u64;
  log::info!("voice: session closed in {close_ms} ms after {} ms", started.elapsed().as_millis());
  #[cfg(desktop)]
  log::info!("{}", crate::shell_log::call_summary_line(health.as_ref(), started.elapsed().as_millis()));
  pump.abort();
  drop(keys);
  drop(room);
  Ok(DisconnectResult { close_ms, lifetime_ms: started.elapsed().as_millis() as u64 })
}

/// The microphone: published on the first `true`, then muted and unmuted
/// in place. Recording is stopped while muted so the OS privacy indicator
/// tells the truth (the SDK's own documented pattern), and started again
/// on unmute.
///
/// `publish_muted`: the join's first publish in a call it joins muted
/// (`enabled` false). The track is published muted with the microphone gate
/// left closed, so the device never records and no unmuted frame is ever
/// sent; the next `true` is an ordinary unmute. Without it a `false` with
/// nothing published does nothing, as before (Connor's decision on
/// client-voice-15: joining muted never publishes the microphone unmuted).
///
/// `seq`: the page's number for this instruction. Tauri's IPC does not keep
/// two commands in order, so one numbered below the latest already seen is
/// stale and is dropped; absent (an older page) is taken as it comes.
#[tauri::command]
pub async fn voice_set_mic(
  enabled: bool,
  publish_muted: Option<bool>,
  seq: Option<u64>,
) -> VoiceResult<()> {
  let (id, room, shared) = current()?;
  let (existing, max_bitrate, processing, engine_held) = {
    let mut guard = SESSION.lock().unwrap();
    let session = guard.as_mut().ok_or_else(|| VoiceError::new("not_connected", "no call"))?;
    if let Some(seq) = seq {
      if seq <= session.mic_asked {
        log::info!(
          "voice: microphone {} (#{seq}) arrived after #{} -- stale, dropped",
          if enabled { "on" } else { "off" },
          session.mic_asked
        );
        return Ok(());
      }
      session.mic_asked = seq;
    }
    (session.mic.clone(), session.max_bitrate, session.processing, session.engine_held)
  };
  let audio = platform_audio()?;

  if let Some(publication) = existing {
    // Whole, against `ensure_microphone_recording`: a check that started
    // recording between the mute's stop and the gate closing would leave a
    // muted microphone open.
    let _sequence = mic_recording_lock();
    if enabled {
      // The gate first: opening it starts nothing, and a closed one would
      // turn the start below into a no-op that reports success.
      set_microphone_gate(true, "on unmute");
      // Not straight after the mute's stop (`settle_before_start`).
      settle_before_start();
      // Mute stopped recording, so this start initialises it again: repair
      // anything a renegotiation while muted turned on (`before_init_recording`).
      // With the gate, nothing else can have initialised it while muted --
      // a share's sound included (row D-69 (b)).
      before_init_recording(&audio, processing, engine_held, "on unmute");
      let start_failed = match audio.start_recording() {
        Ok(()) => false,
        Err(error) => {
          log::warn!("voice: start_recording on unmute: {error:?}");
          true
        }
      };
      set_mic_start_failed(id, start_failed);
      publication.unmute();
      if start_failed {
        // After the lock is released: the recheck takes it itself.
        drop(_sequence);
        recheck_microphone("after a failed start on unmute");
      }
    } else {
      publication.mute();
      stop_microphone(&audio, "on mute");
      // Stopped on purpose: a failed start before this is moot, and the
      // unmute initialises and starts afresh.
      set_mic_start_failed(id, false);
      // After the stop, which has to reach the device; from here until the
      // unmute, libwebrtc's own starts (a share's sound being published or
      // unmuted, a renegotiation) open nothing.
      set_microphone_gate(false, "on mute");
    }
    return Ok(());
  }

  let muted = !enabled;
  if muted && publish_muted != Some(true) {
    // Muted before it was ever published: nothing to publish silence from,
    // and the gate stays as the connect left it, closed.
    return Ok(());
  }
  if audio.recording_devices().next().is_none() {
    return Err(VoiceError::new("no_microphone", "no recording device"));
  }
  let track = LocalAudioTrack::create_audio_track("microphone", audio.rtc_source());
  if muted {
    // Muted before it is published, so its AddTrackRequest says muted and its
    // sender never carries a frame. The gate stays closed: the publish's
    // `AddSendingStream` initialises nothing on the device, and the unmute
    // opens it and starts recording with the repair in front, as after any
    // mute (the `existing` branch above).
    track.mute();
  } else {
    // Before the publish, whose `AddSendingStream` is what initialises
    // recording for a device track (the connect's `builtin_aec_off` has
    // already run in front of it).
    set_microphone_gate(true, "before the microphone's publish");
  }
  let options = TrackPublishOptions {
    source: TrackSource::Microphone,
    // dtx and red stay on at every tier, as in the webview transport:
    // silence suppression and the redundant frame are about loss, not
    // fidelity.
    dtx: true,
    red: true,
    audio_encoding: Some(AudioEncoding { max_bitrate }),
    ..Default::default()
  };
  let published = room
    .local_participant()
    .publish_track(LocalTrack::Audio(track), options)
    .await;
  let publication = match published {
    Ok(publication) => publication,
    Err(error) => {
      // No microphone to be open for; a share's sound must not open it.
      set_microphone_gate(false, "after a failed microphone publish");
      return Err(VoiceError::new("mic_failed", format!("publish: {error}")));
    }
  };
  if muted {
    let index = *shared.key_index.lock().unwrap();
    let cryptors = apply_key_index(&room, index);
    log::info!(
      "voice: microphone published muted as {} (recording {}, gate closed), {cryptors} cryptor(s) on index {index}",
      publication.sid(),
      audio.is_recording_initialized()
    );
    let mut guard = SESSION.lock().unwrap();
    if let Some(session) = guard.as_mut().filter(|session| session.id == id) {
      session.mic = Some(publication);
      session.mic_start_failed = false;
    }
    return Ok(());
  }
  // Held from here to the start, and the call re-read under it: a hang-up
  // that landed while the publish was in flight has closed the gate and
  // stopped recording under this same lock, and a start after it would
  // light the device for a call that is over (mac-1001, "a mic publish can
  // race a hang-up"). The publication goes with the closed room.
  let _sequence = mic_recording_lock();
  if session_id() != Some(id) {
    log::info!(
      "voice: microphone published as {} after the call ended -- recording not started",
      publication.sid()
    );
    return Ok(());
  }
  // On the rig's pre-fix reading the publish had initialised recording by
  // this point (status §3.3), so this should ask nothing; it is here so that no `start_recording` in this file can
  // initialise recording without the repair in front of it.
  // Normally a no-op: only a call started within the settle of the last
  // one's hang-up has anything to wait for.
  settle_before_start();
  before_init_recording(&audio, processing, engine_held, "after publish");
  let start_failed = match audio.start_recording() {
    Ok(()) => false,
    Err(error) => {
      // Publishing a device-sourced track initialises recording on its own;
      // an explicit start that then fails is worth a log line, not a
      // failed call -- and a second look once the publication is recorded
      // below, because nothing else would ever start it (row D-73: a
      // failed start at publish left the microphone silent for the call).
      log::warn!("voice: start_recording after publish: {error:?}");
      true
    }
  };
  // The sender's cryptor exists now: put it on the current index.
  let index = *shared.key_index.lock().unwrap();
  let cryptors = apply_key_index(&room, index);
  log::info!(
    "voice: microphone published as {} (recording {}), {cryptors} cryptor(s) on index {index}",
    publication.sid(),
    audio.is_recording_initialized()
  );

  let stored = {
    let mut guard = SESSION.lock().unwrap();
    match guard.as_mut() {
      Some(session) if session.id == id => {
        session.mic = Some(publication);
        session.mic_start_failed = start_failed;
        true
      }
      _ => {
        // The call ended while the publish was in flight; the room is closed
        // or closing and the publication goes with it.
        false
      }
    }
  };
  drop(_sequence);
  if stored && start_failed {
    // After the publication is in the session, which is what makes
    // `ensure_microphone_recording` count the microphone as open, and with
    // `mic_start_failed` set, which is what makes it ask again even though
    // the publish left recording initialised (D-74's state: the log line
    // above reads `recording true` right after the refusal).
    recheck_microphone("after a failed start at publish");
  }
  Ok(())
}

// The mid-call switches, unlike `voice_connect`'s pair, do NOT validate the id
// against the live list upstream in the SDK -- and the C++ under them
// (`webrtc-sys/src/audio_device_controller.cpp`) answers a guid it cannot find
// by selecting device *index 0* and returning success. So an id from the wrong
// id space does not fail here, it quietly opens some other device. Checking the
// id against the list first turns that into an error with a name in it, which
// is the same thing `voice_connect` gets for free by being handed an id the
// TypeScript side already filtered through `knownDeviceId`.
#[tauri::command]
pub async fn voice_set_input_device(device_id: String) -> VoiceResult<()> {
  let audio = platform_audio()?;
  let devices = list_devices(&audio);
  let Some(found) = devices.inputs.iter().find(|d| d.device_id == device_id) else {
    log::warn!("voice: capture switch refused, {device_id} is not in the list");
    return Err(VoiceError::new(
      "device",
      format!("switch_recording_device: {device_id} is not an active capture device"),
    ));
  };
  // Only ever logged.
  let label = device_label(&found.label);
  let id = RecordingDeviceId::from_unchecked_guid(&device_id);
  if sdk_mic_switch() {
    log::info!("voice: capture switched to {device_id} ({label}) -- WHERRY_MIC_SWITCH=sdk");
    return audio
      .switch_recording_device(&id)
      .map_err(|e| VoiceError::new("device", format!("switch_recording_device: {e:?}")));
  }
  // Blocking: the switch holds the recording lock across the settle.
  tauri::async_runtime::spawn_blocking(move || switch_capture(&audio, &id, &device_id, &label))
    .await
    .map_err(|e| VoiceError::new("device", e.to_string()))?
}

/// How long recording stays stopped before it is initialised again, when
/// the shell stops and restarts it itself (a capture switch, the restart after
/// a share's late stop).
///
/// Row D-77 (rig-1001 finding 1, 2026-09-30): the SDK's
/// `switch_recording_device` runs `StopRecording`, `SetRecordingDevice`,
/// `InitRecording` and `StartRecording` back to back, and on the rig every
/// other such restart came up silent -- the capture thread received buffers at
/// the full rate (libwebrtc's `[REC]` line: 985 callbacks in 10 s) whose peak
/// was 1, the endpoint's own meter read 0, and the far end heard -92 to -101
/// dBFS until the next restart, which worked. The same sequence run by the
/// shell with the repair in front of the init failed the same way (5/5
/// alternating); with 50 ms between the stop and the init it did not (4/4).
/// **Believed** to be Windows' shared-mode engine still tearing down the
/// endpoint's stream when the next one is initialised on it; the shell's own
/// mute and unmute, which have an IPC round trip between them, never showed
/// it. 100 ms keeps a margin over the 50 read on the rig; a switch already
/// interrupts the microphone for about that long.
const RECORDING_SETTLE_MS: u64 = 100;

/// When the shell last stopped recording itself (a mute, a capture switch, a
/// restart), for `settle_before_start`.
static LAST_RECORDING_STOP: Mutex<Option<Instant>> = Mutex::new(None);

fn note_recording_stopped() {
  *LAST_RECORDING_STOP.lock().unwrap() = Some(Instant::now());
}

/// Wait out whatever is left of `RECORDING_SETTLE_MS` since the shell's last
/// stop, before a start that initialises recording again. The same restart
/// straight after a stop came up silent on the rig through the unmute too
/// (a mute and an unmute sent back to back: 1 of 4 at -140), so every start
/// the shell makes after its own stop goes through here. Blocking, and at
/// most 100 ms; called with the recording lock held, so nothing else starts
/// recording meanwhile.
fn settle_before_start() {
  let since = LAST_RECORDING_STOP.lock().unwrap().map(|at| at.elapsed());
  if let Some(wait) = settle_remaining(since, std::time::Duration::from_millis(RECORDING_SETTLE_MS)) {
    std::thread::sleep(wait);
  }
}

/// How long a start must still wait, `since` the last stop (`None`: no stop
/// on record).
fn settle_remaining(
  since: Option<std::time::Duration>,
  settle: std::time::Duration,
) -> Option<std::time::Duration> {
  since.filter(|since| *since < settle).map(|since| settle - since)
}

#[cfg(test)]
mod settle_tests {
  use super::settle_remaining;
  use std::time::Duration;

  #[test]
  fn a_start_right_after_a_stop_waits_the_rest_of_the_settle() {
    let settle = Duration::from_millis(100);
    assert_eq!(settle_remaining(Some(Duration::from_millis(0)), settle), Some(settle));
    assert_eq!(settle_remaining(Some(Duration::from_millis(30)), settle), Some(Duration::from_millis(70)));
  }

  #[test]
  fn a_start_long_after_a_stop_or_with_none_does_not_wait() {
    let settle = Duration::from_millis(100);
    assert_eq!(settle_remaining(Some(Duration::from_millis(100)), settle), None);
    assert_eq!(settle_remaining(Some(Duration::from_secs(5)), settle), None);
    assert_eq!(settle_remaining(None, settle), None);
  }
}

/// A mid-call capture switch through the shell's own path. Open microphone:
/// stop, select, settle, then the start an unmute runs (the repair, init,
/// start) -- whole under the recording lock, so no check starts recording in
/// the gap. Otherwise (muted, not yet published, no call): select only, and
/// the next start opens this device.
fn switch_capture(
  audio: &PlatformAudio,
  id: &RecordingDeviceId,
  device_id: &str,
  label: &str,
) -> VoiceResult<()> {
  let _sequence = mic_recording_lock();
  let snapshot = SESSION.lock().unwrap().as_ref().map(|session| {
    (session.id, session.mic.is_some(), session.processing, session.engine_held)
  });
  let open = matches!(snapshot, Some((_, true, _, _))) && microphone_gate_open();
  if audio.is_recording_initialized() {
    stop_microphone(&audio, "for a capture switch");
  }
  audio
    .set_recording_device(id)
    .map_err(|e| VoiceError::new("device", format!("set_recording_device: {e:?}")))?;
  let Some((session, true, processing, engine_held)) = snapshot.filter(|_| open) else {
    log::info!(
      "voice: capture switched to {device_id} ({label}) -- microphone not open, selected for its next start"
    );
    return Ok(());
  };
  restart_recording(audio, session, processing, engine_held, &format!("on a capture switch to {device_id} ({label})"));
  Ok(())
}

/// Debug builds: `WHERRY_MIC_SWITCH=sdk` puts back the SDK's own
/// `switch_recording_device` for a mid-call capture switch, the pre-fix path,
/// so row D-77's failure can be read again. Never in a release build.
fn sdk_mic_switch() -> bool {
  #[cfg(debug_assertions)]
  {
    std::env::var("WHERRY_MIC_SWITCH").ok().as_deref() == Some("sdk")
  }
  #[cfg(not(debug_assertions))]
  {
    false
  }
}

#[tauri::command]
pub fn voice_set_output_device(device_id: String) -> VoiceResult<()> {
  let audio = platform_audio()?;
  let devices = list_devices(&audio);
  let Some(found) = devices.outputs.iter().find(|d| d.device_id == device_id) else {
    log::warn!("voice: playout switch refused, {device_id} is not in the list");
    return Err(VoiceError::new(
      "device",
      format!("switch_playout_device: {device_id} is not an active playout device"),
    ));
  };
  log::info!("voice: playout switched to {device_id} ({})", device_label(&found.label));
  playout::apply(&audio, &device_id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyResult {
  key_index: i32,
  cryptors: usize,
}

#[tauri::command]
pub fn voice_set_epoch_key(key: KeyArgs) -> VoiceResult<KeyResult> {
  let guard = SESSION.lock().unwrap();
  let session = guard.as_ref().ok_or_else(|| VoiceError::new("not_connected", "no call"))?;
  let keys = session
    .keys
    .as_ref()
    .ok_or_else(|| VoiceError::new("encryption_off", "frame encryption is off for this call"))?;
  keys.set_shared_key(key.secret, key.key_index);
  *session.shared.key_index.lock().unwrap() = key.key_index;
  let cryptors = apply_key_index(&session.room, key.key_index);
  log::info!("voice: key set at index {}, {cryptors} cryptor(s) walked", key.key_index);
  Ok(KeyResult { key_index: key.key_index, cryptors })
}

/// Enable or disable one participant's audio at the WebRTC track level.
/// Remembered for tracks that arrive later.
#[tauri::command]
pub fn voice_set_playback(identity: String, source: String, enabled: bool) -> VoiceResult<()> {
  let (_, room, shared) = current()?;
  let source = audio_source_of(&source);
  shared.playback.lock().unwrap().insert(audio_kind_key(&identity, source), enabled);
  if let Some(participant) = room.remote_participants().get(&ParticipantIdentity::from(identity)) {
    apply_playback_of(&shared, participant, source);
  }
  Ok(())
}

/// Playout gain for one participant's audio, in WebRTC's range (1.0 is
/// unity; TypeScript clamps to it). Applied at the receive stream, so only
/// this listener hears the difference. Remembered for tracks that arrive
/// later, like the enable flag.
#[tauri::command]
pub fn voice_set_volume(identity: String, source: String, volume: f64) -> VoiceResult<()> {
  let (_, room, shared) = current()?;
  let source = audio_source_of(&source);
  shared.volume.lock().unwrap().insert(audio_kind_key(&identity, source), volume);
  if let Some(participant) = room.remote_participants().get(&ParticipantIdentity::from(identity)) {
    apply_playback_of(&shared, participant, source);
  }
  Ok(())
}

/// The page's answer to the shell's ping (see `voice_connect`). The ping
/// itself runs only in desktop debug builds; the command is always there on
/// the desktop so that handler list is one list.
#[cfg(desktop)]
#[tauri::command]
pub fn voice_pong(session: u64, sent_at: f64, visibility: String, focus: bool) {
  let now = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_millis() as f64)
    .unwrap_or(0.0);
  log::info!("voice: pong session {session} after {:.0} ms, visibility={visibility} focus={focus}", now - sent_at);
}

/// The call this shell is running, as a page that did not start it needs to
/// know it: `voice_current`'s answer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentCall {
  session: u64,
  /// `ConnectArgs::handoff`, as the page that connected left it.
  handoff: Option<String>,
  /// The room's own connection state: `connected`, `reconnecting` or
  /// `disconnected` (the SFU or the network ended it while no page listened).
  state: &'static str,
  /// `RoomEvent::Disconnected`'s reason, once there was one.
  reason: Option<String>,
  quality: String,
  roster: Roster,
  url: String,
  token: String,
  /// The microphone is published, and whether it is open (unmuted).
  mic_published: bool,
  mic_open: bool,
  /// The processing switch the call was joined with, which the readout needs.
  echo_cancellation: bool,
  /// A camera is publishing and capturing (a muted camera reads false), and a
  /// screen share is published.
  camera: bool,
  screen: bool,
}

/// `voice_current`'s answer: the call, and whether one is still connecting.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentReading {
  call: Option<CurrentCall>,
  /// A `voice_connect` was under way when this was read, so a session may be
  /// about to be stored: with no `call`, the page asks again rather than
  /// concluding there is none (handoff.ts's `settledShellReading`).
  connecting: bool,
}

/// The call that is running, if any, and whether a connect is in flight.
///
/// For a page loaded while the shell held a call -- a reload, which destroys
/// the page and none of this -- so it can take the call over or close it
/// (client/src/voice/handoff.ts decides which). A reading only: nothing about
/// the session changes, and events keep going out under its id as before.
#[tauri::command]
pub fn voice_current() -> VoiceResult<CurrentReading> {
  // Read before the session, and a connect stores its session before it
  // lets go of its claim (`ConnectInFlight`): a connect that finishes
  // between the two reads is seen as the session, and one that has not as
  // connecting. The other order could see neither.
  let connecting = CONNECT_IN_FLIGHT.load(Ordering::SeqCst);
  let snapshot = SESSION.lock().unwrap().as_ref().map(|session| {
    (
      session.id,
      session.room.clone(),
      session.shared.clone(),
      session.handoff.clone(),
      session.url.clone(),
      session.mic.is_some(),
      session.processing.echo_cancellation,
    )
  });
  let Some((id, room, shared, handoff, url, mic_published, echo_cancellation)) = snapshot else {
    if connecting {
      log::info!("voice: read by a page while a connect is still in flight");
    }
    return Ok(CurrentReading { call: None, connecting });
  };
  let state = match room.connection_state() {
    ConnectionState::Connected => "connected",
    ConnectionState::Reconnecting => "reconnecting",
    ConnectionState::Disconnected => "disconnected",
  };
  let (camera, screen) = video::local_video(id);
  let reason = shared.disconnect_reason.lock().unwrap().clone();
  let quality = shared.quality.lock().unwrap().clone();
  let token = shared.token.lock().unwrap().clone();
  log::info!(
    "voice: session {id} read by a page that did not start it ({state}, microphone {}, camera {camera}, screen {screen}, handoff {})",
    if !mic_published { "not published" } else if microphone_gate_open() { "open" } else { "muted" },
    if handoff.is_some() { "present" } else { "absent" }
  );
  let call = CurrentCall {
    session: id,
    handoff,
    state,
    reason,
    quality,
    roster: roster(&room),
    url,
    token,
    mic_published,
    mic_open: mic_published && microphone_gate_open(),
    echo_cancellation,
    camera,
    screen,
  };
  Ok(CurrentReading { call: Some(call), connecting })
}

/// The page that talked to this call is gone and another has taken it over:
/// forget what the old one told the shell about itself.
///
/// Its tiles are destroyed -- they were placed against a document that no
/// longer exists and would otherwise go on drawing over the new one at the
/// old rects -- and so are the surfaces it said were covered. The listener's
/// per-participant playback and gain choices are dropped too, so that a
/// participant who joins later plays at the default; the page resets the
/// tracks already playing (transport-native.ts). Returns how many tiles went.
#[tauri::command]
pub fn voice_forget_page() -> VoiceResult<usize> {
  let (id, _, shared) = current()?;
  shared.playback.lock().unwrap().clear();
  shared.volume.lock().unwrap().clear();
  // The old page's numbering goes with it: the new one numbers its
  // instructions from one (`voice_set_mic`'s `seq`, and video.rs's tickets).
  if let Some(session) = SESSION.lock().unwrap().as_mut().filter(|session| session.id == id) {
    session.mic_asked = 0;
  }
  let tiles = video::forget_page(id);
  log::info!("voice: session {id} taken over by a new page; {tiles} tile(s) of the old one destroyed");
  Ok(tiles)
}

fn summarize_local(stats: &[RtcStats], out: &mut Value) {
  for entry in stats {
    match entry {
      RtcStats::OutboundRtp(s) => {
        out["packetsSent"] = json!(s.sent.packets_sent);
      }
      RtcStats::RemoteInboundRtp(s) => {
        out["roundTripMs"] = json!((s.remote_inbound.round_trip_time * 1000.0).round());
      }
      RtcStats::MediaSource(s) => {
        out["echo"] = json!({
          "echoReturnLoss": s.audio.echo_return_loss,
          "echoReturnLossEnhancement": s.audio.echo_return_loss_enhancement,
        });
      }
      _ => {}
    }
  }
}

fn summarize_inbound(stats: &[RtcStats], out: &mut Value) {
  for entry in stats {
    if let RtcStats::InboundRtp(s) = entry {
      out["bytesReceived"] = json!(s.inbound.bytes_received);
      out["audioEnergy"] = json!(s.inbound.total_audio_energy);
      // Less the silent ones: a muted track sends nothing, and libwebrtc
      // counts every sample of that silence as concealed. A call with
      // somebody muted for most of it read 68.6 % (2026-12-22), which looked
      // like a broken call and was not.
      out["concealedSamples"] =
        json!(s.inbound.concealed_samples.saturating_sub(s.inbound.silent_concealed_samples));
      // The denominator for a concealed share (the release log's hang-up
      // summary); the page reads only the fields it knows.
      out["samplesReceived"] = json!(s.inbound.total_samples_received);
    }
  }
}

/// The media path from one stats report, in `TransportStats.route`'s shape
/// (transport.ts; route.ts's `RouteRaw`): the selected candidate pair's local
/// candidate, reduced to its type and its two transports in the spec's
/// lowercase words. Nothing else crosses -- no address, port or ICE server
/// URL. Mechanism only: which words Details shows is route.ts's
/// `routeLabel`, one label for both engines.
///
/// The pair is found as `parseRoute` finds it in a webview's report: the
/// transport's `selectedCandidatePairId` first (the serde default is an
/// empty string, which counts as none), then a pair that is nominated and
/// succeeded. libwebrtc reports no Firefox-style `selected` flag. `None`
/// where the report names no selected pair: not connected yet, or no path.
fn route_of(stats: &[RtcStats]) -> Option<Value> {
  use livekit::webrtc::stats::{IceCandidatePairState, IceCandidateType, IceServerTransportProtocol};
  let pair_by_id = |id: &str| {
    stats.iter().find_map(|entry| match entry {
      RtcStats::CandidatePair(pair) if !id.is_empty() && pair.rtc.id == id => Some(pair),
      _ => None,
    })
  };
  let pair = stats
    .iter()
    .find_map(|entry| match entry {
      RtcStats::Transport(t) => pair_by_id(&t.transport.selected_candidate_pair_id),
      _ => None,
    })
    .or_else(|| {
      stats.iter().find_map(|entry| match entry {
        RtcStats::CandidatePair(pair)
          if pair.candidate_pair.nominated
            && pair.candidate_pair.state == Some(IceCandidatePairState::Succeeded) =>
        {
          Some(pair)
        }
        _ => None,
      })
    })?;
  let local_id = &pair.candidate_pair.local_candidate_id;
  let local = stats.iter().find_map(|entry| match entry {
    RtcStats::LocalCandidate(c) if !local_id.is_empty() && &c.rtc.id == local_id => {
      Some(&c.local_candidate)
    }
    _ => None,
  })?;
  let candidate_type = local.candidate_type.map(|t| match t {
    IceCandidateType::Host => "host",
    IceCandidateType::Srflx => "srflx",
    IceCandidateType::Prflx => "prflx",
    IceCandidateType::Relay => "relay",
  });
  // A relay candidate's `protocol` is the relay's leg to the SFU; the
  // client's own leg is `relayProtocol`. It is passed on whatever the
  // candidate's type: when a relayed check is answered from a port the
  // allocation did not name, libwebrtc re-labels the local candidate `prflx`
  // and keeps its `relayProtocol` (turn-relay-plan.md, T4 finding 1, rows
  // D-80 to D-82). Emitting it only for `relay` made that call read
  // `direct · udp`. Which type counts as a relay is route.ts's decision.
  let relay_protocol = local.relay_protocol.map(|p| match p {
    IceServerTransportProtocol::Udp => "udp",
    IceServerTransportProtocol::Tcp => "tcp",
    IceServerTransportProtocol::Tls => "tls",
  });
  let protocol = (!local.protocol.is_empty()).then(|| local.protocol.to_lowercase());
  Some(json!({
    "candidateType": candidate_type,
    "protocol": protocol,
    "relayProtocol": relay_protocol,
  }))
}

/// One reading in `TransportStats`'s shape (transport.ts). Numbers a stats
/// call cannot produce are left null; nothing here throws for a missing
/// number.
#[tauri::command]
pub async fn voice_stats() -> VoiceResult<Value> {
  let (_, room, _) = current()?;
  let mic = {
    let guard = SESSION.lock().unwrap();
    let session = guard.as_ref().ok_or_else(|| VoiceError::new("not_connected", "no call"))?;
    session.mic.clone()
  };
  let recording = platform_audio().map(|audio| audio.is_recording_initialized()).unwrap_or(false);
  let muted = mic.as_ref().map(|p| p.is_muted()).unwrap_or(true);
  let mut out = json!({
    "mic": {
      "published": mic.is_some(),
      "muted": muted,
      // The browser's `track.muted`: the source is not delivering. Here
      // that is a published, unmuted microphone whose device is not
      // recording.
      "systemMuted": mic.is_some() && !muted && !recording,
      "ended": false,
    },
    "packetsSent": null,
    "roundTripMs": null,
    "echo": { "echoReturnLoss": null, "echoReturnLossEnhancement": null },
    "peers": [],
  });
  // The route comes from the microphone sender's report: libwebrtc's
  // per-sender selection follows the RTP stream to its transport and on to
  // the selected pair and its candidates. With nothing published, the first
  // voice arriving answers instead (below).
  let mut route: Option<Value> = None;
  if let Some(LocalTrack::Audio(track)) = mic.as_ref().and_then(|p| p.track()) {
    if let Ok(stats) = track.get_stats().await {
      summarize_local(&stats, &mut out);
      route = route_of(&stats);
    }
  }
  let mut peers = Vec::new();
  for (identity, participant) in room.remote_participants() {
    let mut peer = json!({
      "identity": identity.to_string(),
      "bytesReceived": null,
      "audioEnergy": null,
      "concealedSamples": null,
      "playing": null,
    });
    if let Some(publication) = mic_publications(&participant).into_iter().next() {
      if let Some(RemoteTrack::Audio(track)) = publication.track() {
        peer["playing"] = json!(track.rtc_track().enabled());
        if let Ok(stats) = track.get_stats().await {
          summarize_inbound(&stats, &mut peer);
          if route.is_none() {
            route = route_of(&stats);
          }
        }
      }
    }
    peers.push(peer);
  }
  out["peers"] = json!(peers);
  out["route"] = route.unwrap_or(Value::Null);
  out["video"] = json!(video::stats_rows(&room).await);
  out["native"] = video::native_summary();
  log::debug!("voice: stats sampled ({} peer(s))", peers.len());
  Ok(out)
}

// -- the page probe (debug builds only) --------------------------------------
//
// Gate 2 of the plan's §5.1: a hidden shell page's timers have been seen to
// stop -- three times mid-call, and later at boot with no call placed at all
// -- while the page process sat idle at 0% and its main thread waited in the
// run loop. The per-session ping in `voice_connect` starts only once a call
// is up, so a boot that dies before placing its call is invisible to it.
// This probe runs from `setup` for the life of the process and asks the
// page four questions every five seconds, each answered by `page_pulse`
// with how it was reached:
//
//   eval       the script itself ran -- the process still handles IPC
//   microtask  a promise queued by it drained -- the JS event loop turned
//   timeout    a zero-delay setTimeout fired -- DOM timers are scheduled
//   raf        a requestAnimationFrame fired -- the page is being painted
//              (expected to be missing while hidden; that is the spec)
//
// plus whatever the page can say about itself (`extra`: the dev trace
// buffer's length and last entry, the voice session's phase). Which answers
// go missing is what tells a suspended page from a throttled one from a
// frozen process. Nothing here decides anything -- it reports.
//
// One thing to know before reading its output: **the probe is itself a
// keepalive.** Measured 2026-09-07 (the plan's §5.1): WebKit on macOS 26
// suspends the WebContent process of a hidden view about eight seconds
// after its last activity, and an eval from the shell is an activity that
// resumes it. So a page under this probe is woken every five seconds and
// cannot show the dead-boot signature; what it shows instead is the page
// running only in the seconds after each pulse.

#[cfg(all(desktop, debug_assertions))]
mod probe {
  use std::collections::{BTreeMap, BTreeSet};
  use std::sync::Mutex;

  #[derive(Default)]
  pub struct Answers {
    pub eval: Option<f64>,
    pub microtask: Option<f64>,
    pub timeout: Option<f64>,
    pub raf: Option<f64>,
    pub visibility: String,
    pub focus: bool,
    pub ready: String,
    pub uptime_ms: f64,
    /// Whatever else the page could say about itself, as JSON built there.
    pub extra: String,
  }

  /// Answers for pulses not yet reported, by pulse number.
  pub static PENDING: Mutex<BTreeMap<u64, Answers>> = Mutex::new(BTreeMap::new());
  /// Pulses already reported, so a late answer is logged as late.
  pub static REPORTED: Mutex<BTreeSet<u64>> = Mutex::new(BTreeSet::new());
  /// Five seconds unless `WHERRY_PROBE_SECS` says otherwise -- a longer
  /// interval is how to watch the page *without* the probe keeping it
  /// awake (see the module note).
  pub fn interval_secs() -> u64 {
    std::env::var("WHERRY_PROBE_SECS").ok().and_then(|s| s.parse().ok()).filter(|&n| n > 0).unwrap_or(5)
  }

  pub fn now_ms() -> f64 {
    std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|d| d.as_millis() as f64)
      .unwrap_or(0.0)
  }
}

/// The page's answer to the boot-time probe. The command exists in every
/// desktop build so that handler list is one list; only debug builds send
/// pulses.
#[cfg(desktop)]
#[tauri::command]
#[allow(unused_variables)]
pub fn page_pulse(
  pulse: u64,
  sent_at: f64,
  via: String,
  visibility: String,
  focus: bool,
  ready: String,
  uptime: f64,
  extra: String,
) {
  #[cfg(debug_assertions)]
  {
    let after = probe::now_ms() - sent_at;
    if probe::REPORTED.lock().unwrap().contains(&pulse) {
      log::warn!("page: pulse #{pulse} LATE {via} after {after:.0} ms (visibility={visibility} focus={focus})");
      return;
    }
    let mut pending = probe::PENDING.lock().unwrap();
    let answers = pending.entry(pulse).or_default();
    match via.as_str() {
      "eval" => answers.eval = Some(after),
      "microtask" => answers.microtask = Some(after),
      "timeout" => answers.timeout = Some(after),
      "raf" => answers.raf = Some(after),
      _ => {}
    }
    answers.visibility = visibility;
    answers.focus = focus;
    answers.ready = ready;
    answers.uptime_ms = uptime;
    answers.extra = extra;
  }
}

/// Start the probe. Debug builds only, from `setup`; see the module note.
#[cfg(all(desktop, debug_assertions))]
pub fn start_page_probe(app: AppHandle) {
  tauri::async_runtime::spawn(async move {
    let mut ticks = tokio::time::interval(std::time::Duration::from_secs(probe::interval_secs()));
    let mut pulse: u64 = 0;
    loop {
      ticks.tick().await;
      if pulse > 0 {
        report_pulse(&app, pulse);
      }
      pulse += 1;
      let Some(window) = app.webview_windows().into_values().next() else {
        log::warn!("page: pulse #{pulse} not sent -- no window");
        continue;
      };
      let sent_at = probe::now_ms();
      let script = format!(
        r#"(function () {{
  var inv = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
  if (!inv) return;
  var extra = function () {{
    try {{
      var t = window.__cryptoTrace || [];
      var last = t.length ? t[t.length - 1] : null;
      var v = window.__voice ? window.__voice.getState() : null;
      return {{
        trace: t.length,
        last: last ? (last.detail.method || last.kind) + "@" + last.at.slice(11, 19) : null,
        voice: v ? v.phase + (v.error ? " (" + v.error + ")" : "") : null
      }};
    }} catch (e) {{ return {{ err: String(e) }}; }}
  }};
  var base = {{ pulse: {pulse}, sentAt: {sent_at}, visibility: document.visibilityState,
    focus: document.hasFocus(), ready: document.readyState, uptime: performance.now(),
    extra: JSON.stringify(extra()) }};
  var send = function (via) {{ inv('page_pulse', Object.assign({{ via: via }}, base)).catch(function () {{}}); }};
  send('eval');
  Promise.resolve().then(function () {{ send('microtask'); }});
  setTimeout(function () {{ send('timeout'); }}, 0);
  requestAnimationFrame(function () {{ send('raf'); }});
}})()"#
      );
      if let Err(error) = window.eval(&script) {
        log::warn!("page: pulse #{pulse} eval failed: {error}");
      }
    }
  });
}

#[cfg(all(desktop, debug_assertions))]
fn report_pulse(app: &AppHandle, pulse: u64) {
  let answers = probe::PENDING.lock().unwrap().remove(&pulse);
  {
    let mut reported = probe::REPORTED.lock().unwrap();
    reported.insert(pulse);
    reported.retain(|p| pulse.saturating_sub(*p) < 50);
  }
  let window = app
    .webview_windows()
    .into_values()
    .next()
    .map(|w| {
      format!(
        "window visible={} focused={} minimized={} occluded={}",
        w.is_visible().unwrap_or(false),
        w.is_focused().unwrap_or(false),
        w.is_minimized().unwrap_or(false),
        window_occluded(&w)
      )
    })
    .unwrap_or_else(|| "no window".to_string());
  let Some(a) = answers else {
    log::warn!("page: pulse #{pulse} UNANSWERED -- the eval did not run in {} s ({window})", probe::interval_secs());
    return;
  };
  let show = |v: Option<f64>| v.map(|ms| format!("{ms:.0}ms")).unwrap_or_else(|| "MISSING".to_string());
  let line = format!(
    "page: pulse #{pulse} eval={} microtask={} timeout={} raf={} visibility={} focus={} ready={} uptime={:.0}s {} ({window})",
    show(a.eval),
    show(a.microtask),
    show(a.timeout),
    show(a.raf),
    a.visibility,
    a.focus,
    a.ready,
    a.uptime_ms / 1000.0,
    a.extra
  );
  if a.eval.is_none() || a.microtask.is_none() || a.timeout.is_none() {
    log::warn!("{line}");
  } else {
    log::info!("{line}");
  }
}

/// Ground truth for the probe's line: is the window on screen at all, by the
/// window server's own account (`NSWindow.occlusionState`)? WebKit's log
/// stops reporting occlusion once detection is switched off, so this is the
/// only reading left that says whether the switch is being exercised.
#[cfg(all(desktop, debug_assertions))]
fn window_occluded(window: &tauri::WebviewWindow) -> String {
  #[cfg(target_os = "macos")]
  {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    let Ok(ns_window) = window.ns_window() else {
      return "?".to_string();
    };
    if ns_window.is_null() {
      return "?".to_string();
    }
    // NSWindowOcclusionStateVisible == 1 << 1.
    let state: usize = unsafe { msg_send![ns_window as *mut AnyObject, occlusionState] };
    return if state & 2 == 0 { "yes".to_string() } else { "no".to_string() };
  }
  #[cfg(not(target_os = "macos"))]
  {
    let _ = window;
    "n/a".to_string()
  }
}

#[cfg(test)]
mod route_tests {
  use super::route_of;
  use livekit::webrtc::stats::RtcStats;
  use serde_json::{json, Value};

  fn report(entries: Value) -> Vec<RtcStats> {
    serde_json::from_value(entries).expect("a report libwebrtc's serde reads")
  }

  fn candidate(id: &str, kind: &str, protocol: &str, relay: Option<&str>) -> Value {
    let mut entry = json!({
      "type": "local-candidate",
      "id": id,
      "address": "203.0.113.7",
      "port": 50000,
      "protocol": protocol,
      "candidateType": kind,
      "url": "turns:turn.example.test:443?transport=tcp",
    });
    if let Some(relay) = relay {
      entry["relayProtocol"] = json!(relay);
    }
    entry
  }

  #[test]
  fn follows_the_transports_selected_pair() {
    let stats = report(json!([
      { "type": "transport", "id": "T1", "selectedCandidatePairId": "CP2" },
      { "type": "candidate-pair", "id": "CP1", "localCandidateId": "L1", "nominated": true, "state": "succeeded" },
      { "type": "candidate-pair", "id": "CP2", "localCandidateId": "L2", "state": "succeeded" },
      candidate("L1", "host", "udp", None),
      candidate("L2", "relay", "udp", Some("tls")),
    ]));
    assert_eq!(
      route_of(&stats),
      Some(json!({ "candidateType": "relay", "protocol": "udp", "relayProtocol": "tls" }))
    );
  }

  #[test]
  fn falls_back_to_a_nominated_succeeded_pair() {
    let stats = report(json!([
      { "type": "transport", "id": "T1" },
      { "type": "candidate-pair", "id": "CP1", "localCandidateId": "L1", "nominated": true, "state": "in-progress" },
      { "type": "candidate-pair", "id": "CP2", "localCandidateId": "L2", "nominated": true, "state": "succeeded" },
      candidate("L1", "relay", "udp", Some("udp")),
      candidate("L2", "srflx", "UDP", None),
    ]));
    assert_eq!(
      route_of(&stats),
      Some(json!({ "candidateType": "srflx", "protocol": "udp", "relayProtocol": null }))
    );
  }

  #[test]
  fn a_candidate_without_a_relay_protocol_emits_null() {
    let stats = report(json!([
      { "type": "transport", "id": "T1", "selectedCandidatePairId": "CP1" },
      { "type": "candidate-pair", "id": "CP1", "localCandidateId": "L1" },
      candidate("L1", "host", "tcp", None),
    ]));
    assert_eq!(
      route_of(&stats),
      Some(json!({ "candidateType": "host", "protocol": "tcp", "relayProtocol": null }))
    );
  }

  #[test]
  fn a_relay_re_labelled_prflx_keeps_its_relay_protocol() {
    // The rig's relayed calls (T4 finding 1): libwebrtc turned `relay:udp`
    // into `prflx:udp` and kept the client-to-relay transport on it.
    let stats = report(json!([
      { "type": "transport", "id": "T1", "selectedCandidatePairId": "CP1" },
      { "type": "candidate-pair", "id": "CP1", "localCandidateId": "L1" },
      candidate("L1", "prflx", "udp", Some("tcp")),
    ]));
    assert_eq!(
      route_of(&stats),
      Some(json!({ "candidateType": "prflx", "protocol": "udp", "relayProtocol": "tcp" }))
    );
  }

  #[test]
  fn nothing_selected_is_none() {
    let stats = report(json!([
      { "type": "transport", "id": "T1" },
      { "type": "candidate-pair", "id": "CP1", "localCandidateId": "L1", "state": "in-progress" },
      candidate("L1", "host", "udp", None),
    ]));
    assert_eq!(route_of(&stats), None);
  }

  #[test]
  fn carries_no_address_port_or_url() {
    let stats = report(json!([
      { "type": "transport", "id": "T1", "selectedCandidatePairId": "CP1" },
      { "type": "candidate-pair", "id": "CP1", "localCandidateId": "L1" },
      candidate("L1", "relay", "udp", Some("tcp")),
    ]));
    let text = route_of(&stats).expect("a route").to_string();
    for leak in ["203.0.113.7", "50000", "turn.example.test", "turns:"] {
      assert!(!text.contains(leak), "{leak} leaked into {text}");
    }
  }
}

/// The `voice` event's wire names, as `transport-native.ts`'s `NativeEvent`
/// reads them: the `kind` tag in snake_case, every field in camelCase. One
/// case per variant, so a field added in snake_case fails here rather than
/// reading `undefined` on the page.
#[cfg(test)]
mod event_wire_tests {
  use super::{Envelope, Event, Roster};
  use serde_json::{json, Value};

  fn wire(event: Event) -> Value {
    serde_json::to_value(Envelope { session: 7, event }).expect("an event serialises")
  }

  fn empty_roster() -> Roster {
    Roster { participants: Vec::new(), local_level: 0.0 }
  }

  #[test]
  fn event_wire_names() {
    let roster = json!({ "participants": [], "localLevel": 0.0 });
    let cases: Vec<(Event, Value)> = vec![
      (Event::Roster { roster: empty_roster() }, json!({ "session": 7, "kind": "roster", "roster": roster })),
      (Event::Speakers { roster: empty_roster() }, json!({ "session": 7, "kind": "speakers", "roster": roster })),
      (Event::ParticipantJoined, json!({ "session": 7, "kind": "participant_joined" })),
      (Event::ParticipantLeft, json!({ "session": 7, "kind": "participant_left" })),
      (
        Event::Connection { state: "connected".into(), quality: "good".into(), reason: None },
        json!({ "session": 7, "kind": "connection", "state": "connected", "quality": "good" }),
      ),
      (
        Event::Connection {
          state: "disconnected".into(),
          quality: "lost".into(),
          reason: Some("ServerShutdown".into()),
        },
        json!({
          "session": 7, "kind": "connection", "state": "disconnected", "quality": "lost",
          "reason": "ServerShutdown",
        }),
      ),
      (
        Event::Encryption { identity: "u1".into(), state: "MissingKey".into() },
        json!({ "session": 7, "kind": "encryption", "identity": "u1", "state": "MissingKey" }),
      ),
      (Event::VideoChanged, json!({ "session": 7, "kind": "video_changed" })),
      (Event::Token { token: "t".into() }, json!({ "session": 7, "kind": "token", "token": "t" })),
      // The only multi-word field today, and the one that went out as
      // `mic_open` (mac-1001 F1).
      (
        Event::Local { mic_open: false, camera: true, screen: false, screen_stopped: true },
        json!({
          "session": 7, "kind": "local", "micOpen": false, "camera": true, "screen": false,
          "screenStopped": true,
        }),
      ),
    ];
    for (event, expected) in cases {
      assert_eq!(wire(event), expected);
    }
  }
}

/// `route_of` against a report libwebrtc really produced, not one written by
/// hand: two PeerConnections from the SDK's own factory (`LkRuntime`'s, the
/// one `Room::connect` uses, WARP field trial and all) connected to each
/// other over this machine's host candidates, one sending a pushed audio
/// track. What it settles is the claim `voice_stats` rests on: that a
/// *per-sender* report (`RtpSender::get_stats`, which webrtc-sys implements as
/// `GetStats(sender_, observer)`, the selector form) carries the transport,
/// the selected pair and its local candidate, and that a per-receiver report
/// does too. No SFU, TURN or network beyond this host: a relay route is
/// turn-relay-plan.md §7's rows (T4); this reads only that the entries arrive.
///
/// Needs UDP between two sockets on this machine's own interfaces; a host
/// with none but loopback gathers nothing and fails on the assertion after
/// 15 s rather than hanging. The runtime is `tokio`'s current-thread builder,
/// whose `rt` feature reaches this crate through livekit's `rt-multi-thread`
/// (Cargo unifies a crate's features across the graph).
#[cfg(test)]
mod route_runtime_tests {
  use super::route_of;
  use livekit::rtc_engine::lk_runtime::LkRuntime;
  use livekit::webrtc::audio_source::native::NativeAudioSource;
  use livekit::webrtc::peer_connection_factory::native::PeerConnectionFactoryExt;
  use livekit::webrtc::prelude::*;
  use serde_json::json;
  use std::sync::{Arc, Mutex};
  use std::time::{Duration, Instant};

  /// Candidates as their three strings, so the callback holds nothing of
  /// libwebrtc's across threads.
  type Gathered = Arc<Mutex<Vec<(String, i32, String)>>>;

  fn gather(pc: &PeerConnection) -> Gathered {
    let gathered: Gathered = Default::default();
    let sink = gathered.clone();
    pc.on_ice_candidate(Some(Box::new(move |c: IceCandidate| {
      sink.lock().unwrap().push((c.sdp_mid(), c.sdp_mline_index(), c.candidate()));
    })));
    gathered
  }

  async fn deliver(from: &Gathered, to: &PeerConnection, sent: &mut usize) {
    let fresh: Vec<_> = from.lock().unwrap()[*sent..].to_vec();
    for (mid, index, sdp) in fresh {
      let candidate = IceCandidate::parse(&mid, index, &sdp).expect("a candidate libwebrtc wrote");
      to.add_ice_candidate(candidate).await.expect("the peer accepts it");
      *sent += 1;
    }
  }

  #[test]
  fn a_real_sender_and_receiver_report_name_the_selected_pair() {
    let rt = tokio::runtime::Builder::new_current_thread().build().expect("a runtime");
    rt.block_on(async {
      let runtime = LkRuntime::instance();
      let factory = runtime.pc_factory();
      let sender_pc = factory.create_peer_connection(RtcConfiguration::default()).unwrap();
      let receiver_pc = factory.create_peer_connection(RtcConfiguration::default()).unwrap();
      let from_sender = gather(&sender_pc);
      let from_receiver = gather(&receiver_pc);

      // A pushed source, 48 kHz mono, fed below: RTP stats (and with them
      // the report's path to the transport) exist only once packets flow.
      let source = NativeAudioSource::new(AudioSourceOptions::default(), 48_000, 1, 0);
      let track = factory.create_audio_track("route-test", source.clone());
      let sender = sender_pc.add_track(track.into(), &["route-test"]).expect("a sender");

      let offer = sender_pc.create_offer(OfferOptions::default()).await.unwrap();
      sender_pc.set_local_description(offer.clone()).await.unwrap();
      receiver_pc.set_remote_description(offer).await.unwrap();
      let answer = receiver_pc.create_answer(AnswerOptions::default()).await.unwrap();
      receiver_pc.set_local_description(answer.clone()).await.unwrap();
      sender_pc.set_remote_description(answer).await.unwrap();

      let tone: Vec<i16> = (0..480).map(|i| ((i as f32 * 0.2).sin() * 3000.0) as i16).collect();
      let frame = AudioFrame {
        data: tone.as_slice().into(),
        sample_rate: 48_000,
        num_channels: 1,
        samples_per_channel: 480,
      };
      let (mut to_receiver, mut to_sender) = (0usize, 0usize);
      let (mut sent_route, mut received_route) = (None, None);
      let started = Instant::now();
      while started.elapsed() < Duration::from_secs(15) {
        deliver(&from_sender, &receiver_pc, &mut to_receiver).await;
        deliver(&from_receiver, &sender_pc, &mut to_sender).await;
        for _ in 0..5 {
          source.capture_frame(&frame).await.expect("a 10 ms frame");
          std::thread::sleep(Duration::from_millis(10));
        }
        if sent_route.is_none() {
          sent_route = route_of(&sender.get_stats().await.unwrap());
        }
        if received_route.is_none() {
          if let Some(receiver) = receiver_pc.receivers().first() {
            received_route = route_of(&receiver.get_stats().await.unwrap());
          }
        }
        if sent_route.is_some() && received_route.is_some() {
          break;
        }
      }
      let states = (sender_pc.ice_connection_state(), receiver_pc.ice_connection_state());
      sender_pc.close();
      receiver_pc.close();

      // Both ends of a host-to-host pair on one machine: direct, over UDP,
      // with no relay leg.
      let direct = json!({ "candidateType": "host", "protocol": "udp", "relayProtocol": null });
      assert_eq!(
        sent_route.as_ref(),
        Some(&direct),
        "the sender's report named no selected pair (ICE {states:?}, {to_receiver} candidate(s) delivered)"
      );
      assert_eq!(received_route.as_ref(), Some(&direct), "the receiver's report named no selected pair");
    });
  }
}
