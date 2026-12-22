// Video on the native transport: publishing, subscribing, and the tiles
// (docs/prompts/video-next-stages-handoff.md §3, built 2026-09-08 on path
// (b) after the spike -- see render.rs for why a native view).
//
// The same rule as mod.rs: mechanism only. Which source a call may publish,
// how tall, at what frame rate, which layer a tile wants, whether a tile is
// on screen or covered -- all of that arrives decided from
// `transport-native.ts` and the session's rules, and this file opens
// devices, publishes tracks, subscribes, and puts frames on screen.
//
// **Capture and rendering are separate answers per platform, and nothing
// here knows which.** macOS does both (AVFoundation and an
// `AVSampleBufferDisplayLayer`, stage 3N). Windows shares a screen through
// its own picker (W1), draws every received tile in a child `HWND` over
// WebView2 (W3, `render_win.rs`), and opens a camera through Media
// Foundation (W4, capture.rs's `win`) -- so the probe answers `video: true`
// there as well, and the camera button stopped being the engine switch.
// Linux has neither and takes `render_stub.rs`. This file is the same code
// on all three; the `cfg` that picks a renderer is in `mod.rs` and the one
// that picks a capture is in `capture.rs`.
//
// Three shapes worth knowing:
//
// - The camera is published once and then **muted, never unpublished**,
//   the way livekit-client's `setCameraEnabled(false)` behaves, so
//   `cameraMuted` means the same thing on both transports. The capture
//   device is closed while muted so the camera light goes off.
// - The screen is **unpublished** when it stops, also matching the webview.
//   Its size is not known until the person has picked one in the OS's
//   sheet, so the publish waits on the first frame.
// - A share's **sound** is published once per call and then muted when a
//   share stops, never unpublished, whatever the webview does (row S-18;
//   `ScreenAudioPublication` says why).
// - A tile is a native view bound to a track by (identity, source). It is
//   created by the page before the track may exist -- a tile for somebody
//   whose camera is still being subscribed -- and bound when the pump sees
//   the subscription; it unbinds itself when the stream ends, and rebinds
//   on the next.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use livekit::options::{AudioEncoding, TrackPublishOptions, VideoCodec, VideoEncoding};
use livekit::prelude::*;
use livekit::track::VideoQuality;
use livekit::webrtc::stats::RtcStats;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::audio_source::{AudioSourceOptions, RtcAudioSource};
use livekit::webrtc::video_source::native::NativeVideoSource;
use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};
use livekit::webrtc::video_track::RtcVideoTrack;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::AppHandle;

use super::capture::{self, Source, SourceSlot, VideoDevice};
use super::render::{PageRect, PopoutEvent, PopoutSpec, Tile};
use super::screen_audio::{self, ScreenAudio};
use super::{apply_key_index, current, emit, Event, VoiceError, VoiceResult};

// -- state -------------------------------------------------------------------

struct Published {
  publication: LocalTrackPublication,
  track: LocalVideoTrack,
  source: NativeVideoSource,
  /// Whatever is putting frames in; `None` while the camera is muted.
  capture: Option<Source>,
  /// The screen's frame sink, so the capture thread finds the source once
  /// the publication exists.
  slot: Option<SourceSlot>,
  device_id: Option<String>,
}

/// A share's own sound, where one was asked for and the platform has it: a
/// second publication of its own, on purpose. Two tracks and two volumes is
/// requirement 1 of video-plan.md §10.2 — turning a colleague down must not
/// turn down the film they are showing you — and it is also what keeps
/// "muted" meaning the microphone, since mute reads the microphone
/// publication and this is not one.
///
/// **Published once per call, muted when a share stops and unmuted by the
/// next — never unpublished before the room closes** (row S-18). LiveKit's
/// prebuilt libwebrtc carries a patch for pushed audio sources
/// (`external_audio_source.patch`) whose `AudioSendStream::Stop()` never
/// clears `sending_`. After a mid-call unpublish, the codec setup that the
/// renegotiation brings finds the stopped stream still "sending" and
/// registers it for microphone frames. Nothing removes it, the room's close
/// frees it, and the next call's first microphone frame goes to freed
/// memory. A muted publication is never stopped, so it never gets there.
/// `client/src-tauri/patches/libwebrtc-external-audio-source-stop.md` has
/// the evidence.
///
/// **Muting it touches the microphone** (rows D-68 and D-69): libwebrtc's
/// `MuteStream` starts or stops the one device module's recording whenever
/// a transceiver's streams go all-muted or not, and this publication is its
/// transceiver's only stream. `mod.rs`'s microphone gate, and
/// `ensure_microphone_recording` / `recheck_microphone` called beside each
/// mute, unmute and publish here, keep the microphone where the page put it;
/// `client/src-tauri/patches/libwebrtc-mutestream-stops-recording.md` is the
/// upstream half.
struct ScreenAudioPublication {
  publication: LocalTrackPublication,
  source: NativeAudioSource,
  /// The loopback capture pushing into `source`; `None` while no share
  /// carries sound.
  capture: Option<ScreenAudio>,
  /// The screen instruction (`VideoState::screen_asked`) whose share started
  /// `capture`, so a start taking down its own share stops its own sound and
  /// never a later share's.
  capture_ticket: u64,
}

struct TileEntry {
  identity: String,
  source: TrackSource,
  surface: String,
  tile: Tile,
  /// When this tile's placement was last written to the log, for the rate
  /// limit in `voice_set_video_rect`. `None` until the first line.
  placement_logged: Option<std::time::Instant>,
}

#[derive(Default)]
struct VideoState {
  /// The session these belong to; a new connect starts from empty.
  session: u64,
  camera: Option<Published>,
  screen: Option<Published>,
  /// Outlives `screen` for the rest of the call: see `ScreenAudioPublication`.
  screen_audio: Option<ScreenAudioPublication>,
  /// Bumped by every `voice_set_camera`, so one that awaited a device can
  /// tell whether a later instruction arrived meanwhile. Tauri runs each
  /// command as its own task, so a mute can land while a switch is opening
  /// the new device; the latest instruction is the one that stands.
  ///
  /// "Latest" is the page's order, not arrival order, where the page numbers
  /// its instructions (`CameraArgs::seq`): Tauri's IPC can deliver an "off"
  /// ahead of the "on" sent just before it, and numbered on arrival that left
  /// the camera on (the rig, 4 of 5 tries, 2026-10-01).
  camera_asked: u64,
  /// What the latest `voice_set_camera` asked for (`camera_asked`'s ticket).
  /// An instruction still stands if it is the latest *or* asks the same as
  /// the latest: a second "on" for the device already opening does not
  /// supersede the first, it is fulfilled by it (`wish_stands`).
  camera_wish: Option<CameraWish>,
  /// The screen's twin of `camera_asked`, bumped (or set from
  /// `ScreenArgs::seq`) by every `voice_set_screen`. A start that finds it
  /// moved when it is ready to store its share -- a stop, or another start,
  /// arrived while it waited on the picker -- takes its share down instead
  /// of storing it over whatever is there (rust-shell-2).
  screen_asked: u64,
  tiles: HashMap<u64, TileEntry>,
  next_tile: u64,
  covered: HashSet<String>,
}

static VIDEO: Mutex<Option<VideoState>> = Mutex::new(None);

fn with_state<T>(session: u64, f: impl FnOnce(&mut VideoState) -> T) -> T {
  let mut guard = VIDEO.lock().unwrap();
  let state = guard.get_or_insert_with(VideoState::default);
  if state.session != session {
    *state = VideoState { session, ..VideoState::default() };
  }
  f(state)
}

/// `with_state` for a command resuming after an await: `None` once the call
/// it started in is over -- `teardown` took its state, or a newer call's
/// replaced it -- rather than a fresh state made for a dead session, which
/// would also have thrown away a newer call's tiles unclosed.
fn with_live_state<T>(session: u64, f: impl FnOnce(&mut VideoState) -> T) -> Option<T> {
  let mut guard = VIDEO.lock().unwrap();
  match guard.as_mut() {
    Some(state) if state.session == session => Some(f(state)),
    _ => None,
  }
}

/// What a camera instruction asks for. Off is off, whichever device it named.
#[derive(Clone, Debug, PartialEq, Eq)]
struct CameraWish {
  enabled: bool,
  device_id: Option<String>,
}

impl CameraWish {
  fn of(enabled: bool, device_id: Option<&str>) -> CameraWish {
    CameraWish { enabled, device_id: if enabled { device_id.map(str::to_owned) } else { None } }
  }
}

/// Whether the camera instruction holding `ticket` and asking `mine` should
/// still act: it is the latest, or the latest asks exactly what it asks.
fn wish_stands(asked: u64, latest: Option<&CameraWish>, ticket: u64, mine: &CameraWish) -> bool {
  asked == ticket || latest == Some(mine)
}

/// Serialises the camera instructions of the call. Before this, each ran as
/// its own task, and two "on"s for a camera not yet published (the page's
/// button pressed twice before the first had settled) both took the
/// first-open path and opened the device at once: on the rig the second
/// reader preempted the first (`0xC00D3EA3`) and a camera read "on" with no
/// picture, or the second's first read hung to `OPEN_TIMEOUT`, or both
/// published and one was left muted and unrecorded (rig-1001 finding 2).
/// Serialised, the second waits, and `wish_stands` lets the first fulfil it.
/// Tickets are still taken on arrival, before the wait, so a late arrival is
/// still dropped as stale.
static CAMERA_OPS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Take a ticket for an instruction: the page's own number where it sent one
/// (`None` back if an instruction numbered later has already arrived, so this
/// one is stale), else the next number on arrival, as before page numbers.
fn take_ticket(asked: &mut u64, seq: Option<u64>) -> Option<u64> {
  match seq {
    Some(seq) if seq <= *asked => None,
    Some(seq) => {
      *asked = seq;
      Some(seq)
    }
    None => {
      *asked += 1;
      Some(*asked)
    }
  }
}

fn source_of(word: &str) -> VoiceResult<TrackSource> {
  match word {
    "camera" => Ok(TrackSource::Camera),
    "screen" => Ok(TrackSource::Screenshare),
    other => Err(VoiceError::new("bad_source", format!("unknown video source {other}"))),
  }
}

fn word_of(source: TrackSource) -> &'static str {
  match source {
    TrackSource::Screenshare => "screen",
    _ => "camera",
  }
}

/// The SDK's own presets, by height: what livekit-client asks for at the
/// same resolution (`VideoPresets`), so a shell and a browser at 720p cost
/// the SFU the same.
fn camera_bitrate(height: u32) -> u64 {
  match height {
    h if h <= 180 => 160_000,
    h if h <= 360 => 450_000,
    h if h <= 720 => 1_700_000,
    _ => 3_000_000,
  }
}

/// **A fallback only.** The bitrate is the page's decision: since
/// 2026-12-18 `voice_set_screen` carries `maxBitrate` from the one table in
/// transport-rules.ts (`screenEncodingFor`), and this runs only for a page
/// that sends none (one built before that). Its numbers are the table as it
/// was then: livekit-client's `ScreenSharePresets` up to 1080p, 30 fps given
/// the 30 fps rung's bitrate rather than the 15 fps one spread over twice
/// the frames.
fn screen_bitrate(height: u32, fps: u32) -> u64 {
  let fast = fps > 15;
  match height {
    h if h <= 360 => 400_000,
    h if h <= 720 => if fast { 2_000_000 } else { 1_500_000 },
    _ => if fast { 5_000_000 } else { 3_000_000 },
  }
}

/// A 16:9 frame at `height`, even on both sides.
fn landscape(height: u32) -> (u32, u32) {
  let height = height.max(2) & !1;
  let width = ((height as f64 * 16.0 / 9.0).round() as u32) & !1;
  (width, height)
}

// -- devices -------------------------------------------------------------------

#[tauri::command]
pub fn voice_video_devices() -> VoiceResult<Vec<VideoDevice>> {
  #[cfg(target_os = "macos")]
  {
    Ok(capture::mac::devices())
  }
  #[cfg(target_os = "windows")]
  {
    Ok(capture::win::devices())
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    Ok(Vec::new())
  }
}

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSource {
  /// `screen:<id>` or `window:<id>`. The prefix is not decoration: the two
  /// are different capturers with different id spaces (capture.rs), and it
  /// is also what `transport-rules.ts` reads to decide the audio mode.
  pub id: String,
  pub title: String,
  /// True for a whole display, so the page can head the two groups without
  /// parsing the id.
  pub is_screen: bool,
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn screen_id(kind: capture::ScreenKind, id: u64) -> String {
  match kind {
    capture::ScreenKind::Screen => format!("screen:{id}"),
    capture::ScreenKind::Window => format!("window:{id}"),
  }
}

fn parse_screen_id(id: &str) -> VoiceResult<capture::PickedSource> {
  let (word, rest) = id
    .split_once(':')
    .ok_or_else(|| VoiceError::new("bad_source", format!("unrecognised screen source {id}")))?;
  let kind = match word {
    "screen" => capture::ScreenKind::Screen,
    "window" => capture::ScreenKind::Window,
    _ => return Err(VoiceError::new("bad_source", format!("unrecognised screen source {id}"))),
  };
  let id = rest
    .parse::<u64>()
    .map_err(|_| VoiceError::new("bad_source", format!("unrecognised screen source {id}")))?;
  Ok(capture::PickedSource { kind, id })
}

/// Empty on macOS on purpose: the system picker is the interface there
/// (capture.rs), so the bar opens it directly rather than drawing a list.
/// On Windows there is no OS picker to open — not in the shell and not in
/// WebView2 either (S-00) — so this is the list our own picker draws.
#[tauri::command]
pub fn voice_screen_sources() -> VoiceResult<Vec<ScreenSource>> {
  #[cfg(target_os = "macos")]
  {
    Ok(Vec::new())
  }
  #[cfg(not(target_os = "macos"))]
  {
    Ok(
      capture::screen_sources()
        .into_iter()
        .map(|source| ScreenSource {
          id: screen_id(source.kind, source.id),
          title: source.title,
          is_screen: source.kind == capture::ScreenKind::Screen,
        })
        .collect(),
    )
  }
}

// -- the camera --------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraArgs {
  pub enabled: bool,
  pub device_id: Option<String>,
  pub max_height: u32,
  pub max_fps: u32,
  /// The page's number for this instruction (`camera_asked`); absent from a
  /// page that numbers none.
  #[serde(default)]
  pub seq: Option<u64>,
}

fn open_camera(
  device_id: Option<&str>,
  max_height: u32,
  max_fps: u32,
  size: (u32, u32),
  source: NativeVideoSource,
) -> VoiceResult<Source> {
  if capture::dev_sweep_requested() {
    log::warn!("voice: WHERRY_DEV_CAMERA=sweep -- the synthetic sweep stands in for the camera");
    return Ok(Source::Sweep(capture::Sweep::start(source, size.0, size.1, max_fps)));
  }
  #[cfg(target_os = "macos")]
  {
    capture::mac::Camera::open(device_id, max_height, source).map(Source::Camera)
  }
  #[cfg(target_os = "windows")]
  {
    capture::win::Camera::open(device_id, max_height, source).map(Source::Camera)
  }
  #[cfg(not(any(target_os = "macos", target_os = "windows")))]
  {
    let _ = (device_id, max_height);
    Err(VoiceError::new("unsupported", "no native camera on this platform yet"))
  }
}

/// `WHERRY_DEV_CAMERAS=open` (mod.rs's probe), debug builds only: the same
/// `open_camera` a call uses, into a source nothing publishes, for five
/// seconds. It proves the capture half alone -- a device opened, a mode
/// chosen, frames copied, the device released -- which is D-61's log line,
/// D-63's pitch and D-64's branch. A peer decoding the picture is still
/// D-59's, and needs a call.
#[cfg(debug_assertions)]
pub fn dev_open_camera(max_height: u32) {
  let size = landscape(max_height);
  let source = NativeVideoSource::new(VideoResolution { width: size.0, height: size.1 }, false);
  log::info!("voice: dev camera opening for 5 s at a {max_height}p ceiling");
  match open_camera(None, max_height, 30, size, source) {
    Ok(capture) => {
      std::thread::sleep(std::time::Duration::from_secs(5));
      log::info!("voice: dev camera delivered {} frame(s) in 5 s", capture.frames());
      capture.stop();
    }
    Err(error) => log::warn!("voice: dev camera did not open: {} ({})", error.code, error.message),
  }
}

#[tauri::command]
pub async fn voice_set_camera(_app: AppHandle, args: CameraArgs) -> VoiceResult<()> {
  let (session, room, shared) = current()?;
  let mine = CameraWish::of(args.enabled, args.device_id.as_deref());
  let taken = with_state(session, |state| {
    let ticket = take_ticket(&mut state.camera_asked, args.seq)?;
    state.camera_wish = Some(mine.clone());
    Some(ticket)
  });
  let Some(ticket) = taken else {
    log::info!(
      "voice: camera {} arrived after a later instruction -- stale, dropped",
      if args.enabled { "on" } else { "off" }
    );
    return Ok(());
  };
  let stands = |state: &VideoState| wish_stands(state.camera_asked, state.camera_wish.as_ref(), ticket, &mine);
  // One at a time (`CAMERA_OPS`), and what the camera is read only once this
  // one's turn has come.
  let _turn = CAMERA_OPS.lock().await;
  let existing = match with_live_state(session, |state| {
    stands(state).then(|| {
      state.camera.as_ref().map(|c| (c.capture.is_some(), c.device_id.clone(), c.source.clone()))
    })
  }) {
    None => return Ok(()),
    Some(None) => {
      log::info!(
        "voice: camera {} superseded while an earlier instruction ran -- dropped",
        if args.enabled { "on" } else { "off" }
      );
      return Ok(());
    }
    Some(Some(existing)) => existing,
  };

  if let Some((capturing, device, source)) = existing {
    if !args.enabled {
      let capture = with_state(session, |state| {
        state.camera.as_mut().and_then(|c| {
          c.publication.mute();
          c.capture.take()
        })
      });
      if let Some(capture) = capture {
        tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
      }
      log::info!("voice: camera muted, device closed");
      return Ok(());
    }
    // On, or on again: reopen the device into the same source unless it is
    // already delivering from the device asked for.
    if capturing && device == args.device_id {
      with_state(session, |state| {
        if let Some(c) = state.camera.as_ref() {
          c.publication.unmute();
        }
      });
      return Ok(());
    }
    let previous = with_state(session, |state| state.camera.as_mut().and_then(|c| c.capture.take()));
    if let Some(previous) = previous {
      tauri::async_runtime::spawn_blocking(move || previous.stop()).await.ok();
    }
    // Checked before the open as well as after, so a mute that arrived while
    // the old device was closing does not light the camera at all.
    if with_live_state(session, |state| !stands(state)).unwrap_or(true) {
      log::info!("voice: camera switch superseded before opening");
      return Ok(());
    }
    let size = landscape(args.max_height);
    let wanted = args.device_id.clone();
    let capture = tauri::async_runtime::spawn_blocking(move || {
      open_camera(wanted.as_deref(), args.max_height, args.max_fps, size, source)
    })
    .await
    .map_err(|e| VoiceError::new("camera_failed", e.to_string()))??;
    // Installed only if nothing was asked while the device opened. A later
    // mute found no capture to close and muted the publication; unmuting it
    // here would undo that, so the fresh device is closed instead. A later
    // switch opens its own device and installs that.
    // Held outside the closure so that a call which ended while the device
    // opened (no live state, the closure never runs) still gets it back to
    // close: a `Source` has no `Drop`, and one dropped running keeps its
    // capture thread for the life of the process.
    let mut fresh = Some(capture);
    with_live_state(session, |state| {
      if !stands(state) {
        return;
      }
      if let Some(c) = state.camera.as_mut() {
        c.capture = fresh.take();
        c.device_id = args.device_id.clone();
        c.publication.unmute();
      }
    });
    let stale = fresh;
    if let Some(stale) = stale {
      tauri::async_runtime::spawn_blocking(move || stale.stop()).await.ok();
      log::info!("voice: camera switch superseded while opening, device closed");
      return Ok(());
    }
    // Which kind, not which: a Windows camera's id is its device path.
    log::info!("voice: camera unmuted on {}", if args.device_id.is_some() { "a chosen camera" } else { "default" });
    return Ok(());
  }

  if !args.enabled {
    return Ok(());
  }

  // First time: the device, then the track, then the publication.
  let size = landscape(args.max_height);
  let source = NativeVideoSource::new(VideoResolution { width: size.0, height: size.1 }, false);
  let wanted = args.device_id.clone();
  let opened = source.clone();
  let capture = tauri::async_runtime::spawn_blocking(move || {
    open_camera(wanted.as_deref(), args.max_height, args.max_fps, size, opened)
  })
  .await
  .map_err(|e| VoiceError::new("camera_failed", e.to_string()))??;
  // A mute that arrived while the device opened found no camera to mute;
  // nothing is published yet, so honouring it is closing the device. So is a
  // call that ended meanwhile.
  if with_live_state(session, |state| !stands(state)).unwrap_or(true) {
    tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
    log::info!("voice: camera superseded while opening, device closed");
    return Ok(());
  }

  let track = LocalVideoTrack::create_video_track("camera", RtcVideoSource::Native(source.clone()));
  let options = TrackPublishOptions {
    source: TrackSource::Camera,
    // H.264 while frames are encrypted, for the reason transport-rules.ts's
    // videoCodecFor gives; simulcast so a viewer's `low` layer costs a
    // fraction of the pinned one.
    video_codec: VideoCodec::H264,
    simulcast: true,
    video_encoding: Some(VideoEncoding {
      max_bitrate: camera_bitrate(size.1),
      max_framerate: args.max_fps.max(1) as f64,
    }),
    ..Default::default()
  };
  let publication = match room
    .local_participant()
    .publish_track(LocalTrack::Video(track.clone()), options)
    .await
  {
    Ok(publication) => publication,
    Err(error) => {
      tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
      return Err(VoiceError::new("camera_failed", format!("publish: {error}")));
    }
  };
  // The sender's cryptor exists now: the same walk the microphone does.
  let index = *shared.key_index.lock().unwrap();
  let cryptors = apply_key_index(&room, index);
  log::info!(
    "voice: camera published as {} at {}x{} simulcast, {cryptors} cryptor(s) on index {index}",
    publication.sid(),
    size.0,
    size.1
  );
  // The publication is recorded either way -- one dropped unrecorded could
  // never be muted or unpublished -- but if something was asked while it
  // published, it is recorded muted with its device closed, as a mute that
  // had found it would have left it.
  // A call that ended while this published has no state to record it in;
  // its room is closed, and the device is closed below all the same.
  let mut fresh = Some(capture);
  let recorded = with_live_state(session, |state| {
    let superseded = !stands(state);
    if superseded {
      publication.mute();
    }
    let installed = if superseded { None } else { fresh.take() };
    state.camera = Some(Published {
      publication,
      track,
      source,
      capture: installed,
      slot: None,
      device_id: args.device_id,
    });
  });
  if let Some(stale) = fresh {
    tauri::async_runtime::spawn_blocking(move || stale.stop()).await.ok();
    if recorded.is_none() {
      log::info!("voice: the call ended while the camera published; device closed");
      return Ok(());
    }
    log::info!("voice: camera superseded while publishing, published muted with the device closed");
  }
  rebind_tiles(session, &room);
  Ok(())
}

// -- the screen ----------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenArgs {
  pub enabled: bool,
  pub max_height: u32,
  pub max_fps: u32,
  /// The encoder's bitrate ceiling, decided by the page
  /// (transport-rules.ts's `screenEncodingFor`); `None` from an older page,
  /// which falls back to `screen_bitrate`.
  #[serde(default)]
  pub max_bitrate: Option<u64>,
  /// `screen:<id>` or `window:<id>` from `voice_screen_sources`; `None` on
  /// macOS, where the OS's own sheet does the choosing.
  #[serde(default)]
  pub source: Option<String>,
  /// Publish the shared thing's sound beside its picture.
  #[serde(default)]
  pub audio: bool,
  /// `exclude-self` or `include-target`, decided by `transport-rules.ts`'s
  /// `screenAudioMode` and never inferred here. Absent is treated as the
  /// safer of the two: an exclusion can never carry the call back to the
  /// far end, and an unrecognised include has no target anyway.
  #[serde(default)]
  pub audio_mode: Option<String>,
  /// The page's number for this instruction (`VideoState::screen_asked`).
  #[serde(default)]
  pub seq: Option<u64>,
}

// **A capture with no consent interface is the thing to keep impossible
// here.** libwebrtc's `DesktopCapturer` is implemented on Windows as well as
// macOS, so until 2026-09-09 this command's danger was that a Windows caller
// would start it with no source and no picker and capture a display nobody
// had chosen. That is now structural rather than guarded: off macOS the
// command **requires** `args.source`, and the only thing that produces one is
// `voice_screen_sources` feeding a list a person picked from.
#[tauri::command]
pub async fn voice_set_screen(app: AppHandle, args: ScreenArgs) -> VoiceResult<()> {
  let picked = match args.source.as_deref() {
    Some(id) => Some(parse_screen_id(id)?),
    None => {
      // macOS opens the system picker with no source; nowhere else has one
      // to open, and starting a capturer without a pick is what would take
      // a display unasked.
      #[cfg(not(target_os = "macos"))]
      if args.enabled {
        return Err(VoiceError::new(
          "bad_source",
          "a screen or window must be chosen on this platform",
        ));
      }
      None
    }
  };

  let (session, room, shared) = current()?;
  let Some(ticket) = with_state(session, |state| take_ticket(&mut state.screen_asked, args.seq)) else {
    log::info!(
      "voice: screen {} arrived after a later instruction -- stale, dropped",
      if args.enabled { "start" } else { "stop" }
    );
    return Ok(());
  };
  if stop_share(session, &room).await {
    // Whichever step stops the microphone, it is back after this: the
    // picture's unpublish renegotiates about 150 ms after it returns, and the
    // look again at +1 s and +3 s is after that. The rig's log has shown no
    // stop from it; this costs a log line if there is none.
    super::recheck_microphone("after the share stopped");
  }
  if !args.enabled {
    return Ok(());
  }

  // The picker first: nothing about the screen's size is known until the
  // person has chosen one, and that can take as long as they like.
  let slot: SourceSlot = SourceSlot::default();
  let (first_tx, first_rx) = std::sync::mpsc::channel::<(u32, u32)>();
  let max_height = args.max_height;
  let (screen, captured) = {
    let slot = slot.clone();
    tauri::async_runtime::spawn_blocking(move || {
      let screen =
        capture::Screen::start(args.max_fps.max(1), max_height, picked, args.audio, slot, first_tx)?;
      // Our own picker has already been dismissed by the time this is
      // called, so on Windows the wait is only ever the capturer's first
      // frame; on macOS it is the person in front of the OS sheet.
      //
      // Looked at four times a second rather than waited out, because the
      // sheet is the OS's and stays up after a hang-up, a reload or a stop:
      // what the person then chose started a capture for a call that was
      // over, and until the two minutes ran out the next call's Share button
      // did nothing.
      let opened = std::time::Instant::now();
      loop {
        match first_rx.recv_timeout(std::time::Duration::from_millis(250)) {
          Ok(size) => return Ok((screen, size)),
          Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            if opened.elapsed() < std::time::Duration::from_secs(120)
              && !screen_superseded(session, ticket) => {}
          Err(_) => {
            screen.stop();
            return Err(VoiceError::new("screen_cancelled", "no screen was chosen"));
          }
        }
      }
    })
    .await
    .map_err(|e| VoiceError::new("screen_failed", e.to_string()))??
  };
  // A stop or another start arrived while the person was choosing, or the
  // call ended: this share is not wanted, and nothing of it is published yet.
  if screen_superseded(session, ticket) {
    tauri::async_runtime::spawn_blocking(move || screen.stop()).await.ok();
    log::info!("voice: screen share superseded while its picker was open; capture stopped, nothing published");
    return Ok(());
  }

  // Fit the grant: a display or window taller than the ceiling is scaled by
  // the capture thread before it reaches the encoder, so the encoder never
  // sees pixels the policy did not allow. The same function runs on every
  // frame there (capture.rs's `fit_height`), which is what keeps a window
  // that is resized mid-share inside the ceiling too.
  let (width, height) = capture::fit_height(captured.0, captured.1, max_height);
  let source = NativeVideoSource::new(VideoResolution { width, height }, true);
  *slot.lock().unwrap() = Some(source.clone());
  let track = LocalVideoTrack::create_video_track("screen", RtcVideoSource::Native(source.clone()));
  let options = TrackPublishOptions {
    source: TrackSource::Screenshare,
    video_codec: VideoCodec::H264,
    // One layer: a screen is asked for at `high` by every viewer that can
    // read it, and simulcast would only add an encode nobody subscribes to.
    simulcast: false,
    video_encoding: Some(VideoEncoding {
      max_bitrate: args.max_bitrate.unwrap_or_else(|| screen_bitrate(height, args.max_fps)),
      max_framerate: args.max_fps.max(1) as f64,
    }),
    ..Default::default()
  };
  let publication = match room
    .local_participant()
    .publish_track(LocalTrack::Video(track.clone()), options)
    .await
  {
    Ok(publication) => publication,
    Err(error) => {
      tauri::async_runtime::spawn_blocking(move || screen.stop()).await.ok();
      return Err(VoiceError::new("screen_failed", format!("publish: {error}")));
    }
  };
  let gone = screen.gone_flag();
  let published = Published {
    publication,
    track,
    source,
    capture: Some(Source::Screen(screen)),
    slot: Some(slot),
    device_id: None,
  };
  if screen_superseded(session, ticket) {
    take_down(session, &room, published).await;
    log::info!("voice: screen share superseded while publishing; taken down again");
    return Ok(());
  }
  // The share's sound, if it was asked for. A failure here costs the audio
  // and never the picture: somebody who pressed Share is sharing, and a
  // platform that cannot capture sound (or a window that closed between the
  // pick and the publish) is a line in the log rather than a share that
  // did not happen.
  let audio = if args.audio {
    match start_screen_audio(session, &room, &args, picked, ticket).await {
      Ok(sid) => {
        // Publishing or unmuting the share's sound is an unmuted stream on
        // its transceiver, which libwebrtc answers by starting the device's
        // recording if it was not running. The microphone gate turns that
        // into nothing while the microphone is muted (row D-69). An unmute
        // does it inside the call; a first publish does it with the next
        // offer, after this returns (the rig's log has `MuteStream: ADM:0`
        // after `screen published`), so the log gets the state now and again
        // once that offer has landed.
        super::recheck_microphone("after the share's sound was published or unmuted");
        Some(sid)
      }
      Err(error) => {
        log::warn!("voice: screen audio not started: {}", error.message);
        None
      }
    }
  } else {
    None
  };

  // **After both publishes, never between them.** A sender's cryptor exists
  // only once `publish_track` has returned, so walking the ring before the
  // audio track is published leaves that sender with no key and the peer
  // hears silence with `MissingKey` in their log -- the same shape as the
  // microphone's first publish.
  let index = *shared.key_index.lock().unwrap();
  let cryptors = apply_key_index(&room, index);
  log::info!(
    "voice: screen published as {} at {width}x{height} (captured {}x{}){}, {cryptors} cryptor(s) on index {index}",
    published.publication.sid(),
    captured.0,
    captured.1,
    match &audio {
      Some(sid) => format!(" with audio as {sid}"),
      None => String::new(),
    }
  );
  // Stored only if it is still the latest instruction and the call is still
  // this one. Before this the store was unconditional, so a second start
  // that finished after the first overwrote it -- dropping a `Published`
  // whose track stayed published and whose capture thread ran on, with
  // nothing left that could stop either (rust-shell-2).
  let mut fresh = Some(published);
  let replaced = with_live_state(session, |state| {
    if state.screen_asked != ticket {
      return None;
    }
    fresh.take().and_then(|published| state.screen.replace(published))
  })
  .flatten();
  if let Some(stale) = fresh {
    // Superseded while its sound started: the picture comes down, and the
    // sound this start began is muted again and its capture stopped.
    take_down(session, &room, stale).await;
    if stop_share_sound(session, Some(ticket)).await {
      super::recheck_microphone("after a superseded share's sound was stopped");
    }
    log::info!("voice: screen share superseded before it was stored; taken down again");
    return Ok(());
  }
  if let Some(replaced) = replaced {
    // Nothing should be here (the stop above took any share, and a later
    // start moves the ticket), but a share replaced is a share taken down,
    // never one left published with no owner.
    log::warn!("voice: a stored screen share was replaced -- taking the old one down");
    take_down(session, &room, replaced).await;
  }
  let _ = &app;
  rebind_tiles(session, &room);
  watch_share_target(session, ticket, gone);
  Ok(())
}

/// Ends the share when its window closes: the capture thread raises `gone`
/// and stops itself, and this takes the share down the way a Stop press does,
/// so the page learns it from `Event::Local` and the far end sees the picture
/// leave rather than freeze (row S-12 kept the freeze until 2026-10-03, when
/// the maintainer decided a closed window ends its share). Gives up when the
/// instruction is superseded or the call ends; takes only the share whose
/// flag it holds, so a newer share is never its victim.
fn watch_share_target(session: u64, ticket: u64, gone: std::sync::Arc<std::sync::atomic::AtomicBool>) {
  tauri::async_runtime::spawn(async move {
    loop {
      tokio::time::sleep(std::time::Duration::from_millis(500)).await;
      if screen_superseded(session, ticket) {
        return;
      }
      if !gone.load(std::sync::atomic::Ordering::Relaxed) {
        continue;
      }
      let Ok((_, room, _)) = current() else { return };
      let ours = with_live_state(session, |state| {
        let mine = matches!(
          state.screen.as_ref().and_then(|p| p.capture.as_ref()),
          Some(Source::Screen(screen)) if std::sync::Arc::ptr_eq(&screen.gone_flag(), &gone)
        );
        mine.then(|| state.screen.take()).flatten()
      })
      .flatten();
      let Some(published) = ours else { return };
      log::info!("voice: the shared window closed -- ending the share");
      stop_share_sound(session, Some(ticket)).await;
      take_down(session, &room, published).await;
      super::recheck_microphone("after the shared window closed");
      return;
    }
  });
}

/// Whether the screen instruction `ticket` is no longer the one to act on: a
/// later stop or start arrived, or the call it belongs to ended.
fn screen_superseded(session: u64, ticket: u64) -> bool {
  with_live_state(session, |state| state.screen_asked != ticket).unwrap_or(true)
}

/// Stop whatever share is running: its sound muted and its capture stopped
/// (the publication stays: `ScreenAudioPublication`), then the picture
/// unpublished and its capture stopped. Sound first on the way out, so the
/// last thing a viewer loses is the sound of a picture that has already
/// stopped rather than the reverse. True if there was anything to stop.
async fn stop_share(session: u64, room: &Room) -> bool {
  let stopped_sound = stop_share_sound(session, None).await;
  let existing = with_live_state(session, |state| state.screen.take()).flatten();
  let stopped_picture = existing.is_some();
  if let Some(published) = existing {
    take_down(session, room, published).await;
  }
  stopped_sound || stopped_picture
}

/// The share's sound muted and its capture stopped, if one is running -- and,
/// with `only`, only if that screen instruction started it. True if one was.
async fn stop_share_sound(session: u64, only: Option<u64>) -> bool {
  let sound = with_live_state(session, |state| {
    state.screen_audio.as_mut().and_then(|audio| {
      if only.is_some_and(|ticket| ticket != audio.capture_ticket) {
        return None;
      }
      let capture = audio.capture.take();
      if capture.is_some() {
        audio.publication.mute();
      }
      capture
    })
  })
  .flatten();
  let Some(capture) = sound else { return false };
  // That mute was the last unmuted stream on the share's transceiver, and
  // libwebrtc answers that by stopping the device's recording -- the
  // microphone's -- inside the mute (row D-68; the rig's log has the
  // `StopRecording` before the line below). Put it back before anything
  // else, so the microphone loses milliseconds rather than the time the
  // capture thread takes to stop. mod.rs, above `set_microphone_gate`.
  if super::ensure_microphone_recording("after the share's sound was muted") == super::MicCheck::Running {
    // Nothing stopped yet: a sender not negotiated yet takes its stop to the
    // next negotiation, where libwebrtc re-initialises without starting
    // (mod.rs, "a share's sound muted before its sender was negotiated").
    super::mark_share_stop_pending(session);
  }
  let frames = capture.frames();
  tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
  log::info!("voice: screen audio muted after {frames} frame(s), kept published");
  true
}

/// A share's picture taken down: unpublished, its capture stopped, and the
/// tiles that drew it unbound. Its own, and never left to a drop: a
/// `Source` has no `Drop`, so one dropped running keeps its thread.
async fn take_down(session: u64, room: &Room, published: Published) {
  if let Err(error) = room.local_participant().unpublish_track(&published.publication.sid()).await {
    log::warn!("voice: unpublish screen: {error}");
  }
  if let Some(capture) = published.capture {
    tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
  }
  log::info!("voice: screen unpublished");
  rebind_tiles(session, room);
}

/// The share's own sound: a fresh capture into the call's screen-audio
/// publication, unmuting the one an earlier share this call left, or
/// publishing it the first time. Returns the publication's sid.
///
/// The three publish numbers are `transport-rules.ts`'s `screenAudioPublish`
/// mirrored by hand, the way `rules.ts` mirrors the SDK's audio presets: no
/// DTX, because silence suppression audibly clips a soundtrack's quiet
/// passages and the tails of notes; no RED, because redundancy is for a
/// voice on a lossy link and pure overhead here; and 128 kbps stereo, which
/// is four times a speech bitrate because music needs it. They are
/// **copied**, not derived — this file must not become a second place the
/// webview's numbers live — and they have to be changed together.
///
/// `ScreenAudio::start` runs through `spawn_blocking`, as `Screen::start`
/// does: it waits up to 8 s for the loopback to be ready, which on an async
/// worker stalled every other command queued behind it (rust-shell-6).
async fn start_screen_audio(
  session: u64,
  room: &Room,
  args: &ScreenArgs,
  picked: Option<capture::PickedSource>,
  ticket: u64,
) -> VoiceResult<TrackSid> {
  let mode = args
    .audio_mode
    .as_deref()
    .and_then(screen_audio::Mode::parse)
    .unwrap_or(screen_audio::Mode::ExcludeSelf);
  // Only a window has a process tree to follow; a display share is the
  // exclusion, and the id is not a window handle.
  let window = picked
    .filter(|p| p.kind == capture::ScreenKind::Window)
    .map(|p| p.id);
  let start = |source: NativeAudioSource| async move {
    tauri::async_runtime::spawn_blocking(move || ScreenAudio::start(mode, window, source))
      .await
      .map_err(|e| VoiceError::new("screen_audio_failed", e.to_string()))?
  };

  // An earlier share this call: the same source and publication, and a
  // fresh capture, since the mode and the window can differ from last time.
  let parked = with_live_state(session, |state| state.screen_audio.as_ref().map(|audio| audio.source.clone())).flatten();
  if let Some(source) = parked {
    let capture = start(source).await?;
    let mut fresh = Some(capture);
    let resumed = with_live_state(session, |state| {
      if state.screen_asked != ticket {
        return None;
      }
      let audio = state.screen_audio.as_mut()?;
      audio.capture = fresh.take();
      audio.capture_ticket = ticket;
      audio.publication.unmute();
      Some(audio.publication.sid())
    })
    .flatten();
    if let Some(sid) = resumed {
      return Ok(sid);
    }
    if let Some(capture) = fresh {
      tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
    }
    return Err(VoiceError::new(
      "screen_audio_failed",
      "the share was stopped, or the call ended, while the sound was starting",
    ));
  }

  // Requirement 2 is met by construction: a pushed source never passes
  // through the ADM's processing path, so there is no canceller,
  // suppressor or gain control between the shared sound and the encoder.
  let source = NativeAudioSource::new(
    AudioSourceOptions {
      echo_cancellation: false,
      noise_suppression: false,
      auto_gain_control: false,
    },
    48_000,
    2,
    0,
  );
  let capture = start(source.clone()).await?;
  let track =
    LocalAudioTrack::create_audio_track("screen-audio", RtcAudioSource::Native(source.clone()));
  let options = TrackPublishOptions {
    source: TrackSource::ScreenshareAudio,
    dtx: false,
    red: false,
    audio_encoding: Some(AudioEncoding { max_bitrate: 128_000 }),
    ..Default::default()
  };
  match room.local_participant().publish_track(LocalTrack::Audio(track), options).await {
    Ok(publication) => {
      let sid = publication.sid();
      // Kept whatever happens next, while the call lasts: a published share
      // sound is never unpublished mid-call (row S-18). If a stop or another
      // start came meanwhile it is kept muted with its capture stopped, as a
      // stop would have left it; if another start already stored one, this
      // one stays published, muted, with nothing holding it until the room
      // closes -- the one shape the page's own one-request-at-a-time rule
      // (session.ts) keeps from arising.
      let mut fresh = Some(capture);
      let kept = with_live_state(session, |state| {
        let current = state.screen_asked == ticket && state.screen_audio.is_none();
        if !current {
          publication.mute();
        }
        if state.screen_audio.is_none() {
          state.screen_audio = Some(ScreenAudioPublication {
            publication,
            source,
            capture: if current { fresh.take() } else { None },
            capture_ticket: ticket,
          });
        }
        current
      });
      if let Some(capture) = fresh {
        tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
      }
      match kept {
        Some(true) => Ok(sid),
        Some(false) => {
          super::recheck_microphone("after a superseded share's sound was muted");
          Err(VoiceError::new("screen_audio_failed", "the share was stopped while the sound was starting"))
        }
        None => Err(VoiceError::new("screen_audio_failed", "the call ended while the sound was starting")),
      }
    }
    Err(error) => {
      tauri::async_runtime::spawn_blocking(move || capture.stop()).await.ok();
      Err(VoiceError::new("screen_audio_failed", format!("publish: {error}")))
    }
  }
}

// -- subscriptions -------------------------------------------------------------

fn find_participant(room: &Room, identity: &str) -> Option<RemoteParticipant> {
  room
    .remote_participants()
    .into_iter()
    .find(|(id, _)| id.as_str() == identity)
    .map(|(_, participant)| participant)
}

fn video_publication(participant: &RemoteParticipant, source: TrackSource) -> Option<RemoteTrackPublication> {
  participant
    .track_publications()
    .into_values()
    .find(|publication| publication.kind() == TrackKind::Video && publication.source() == source)
}

/// `quality` is the session's word: `off`, `low` or `high` (rules.ts's
/// `subscriptionFor`), already decided.
///
/// `async` although nothing here awaits: a sync command runs on the main
/// thread, and `set_subscribed` spawns the signalling request with
/// `tokio::spawn`, which panics outside a runtime -- the whole shell went
/// down the first time a tile asked for a layer (2026-09-08). An async
/// command runs on Tauri's Tokio runtime, where the spawn is legal.
#[tauri::command]
pub async fn voice_set_video_subscription(identity: String, source: String, quality: String) -> VoiceResult<()> {
  let (_, room, _) = current()?;
  let source = source_of(&source)?;
  let Some(participant) = find_participant(&room, &identity) else { return Ok(()) };
  let Some(publication) = video_publication(&participant, source) else { return Ok(()) };
  let subscribed = quality != "off";
  let was = publication.is_subscribed();
  publication.set_subscribed(subscribed);
  if subscribed {
    publication.set_video_quality(if quality == "high" { VideoQuality::High } else { VideoQuality::Low });
  }
  // A flip is worth a line at Info, a repeat is not (the page re-sends on
  // every video event). `track` is whether the SDK holds a track for it
  // now: `set_subscribed(false)` drops it locally at once, before the SFU
  // has acted, which is the half of a tile that never binds.
  if was != subscribed {
    log::info!(
      "voice: {identity}/{} subscription {} -> {quality}, track={}",
      word_of(source),
      if was { "on" } else { "off" },
      publication.track().is_some()
    );
  } else {
    log::debug!("voice: {identity}/{} subscription -> {quality}", word_of(source));
  }
  Ok(())
}

// -- tiles ---------------------------------------------------------------------

/// The webview asks for a tile before it knows whether the track exists;
/// the answer is an id it reports rects against and detaches with.
#[tauri::command]
pub fn voice_attach_video(
  app: AppHandle,
  identity: String,
  source: String,
  surface: String,
) -> VoiceResult<u64> {
  let (session, room, _) = current()?;
  let source = source_of(&source)?;
  let tile = Tile::create(&app)?;
  let covered = with_state(session, |state| state.covered.contains(&surface));
  tile.set_covered(covered);
  let id = with_state(session, |state| {
    state.next_tile += 1;
    let id = state.next_tile;
    state.tiles.insert(
      id,
      TileEntry { identity: identity.clone(), source, surface, tile, placement_logged: None },
    );
    id
  });
  rebind_tiles(session, &room);
  log::debug!("voice: tile {id} for {identity}/{}", word_of(source));
  Ok(id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectArgs {
  pub tile: u64,
  pub clip: PageRect,
  pub frame: PageRect,
  pub visible: bool,
}

#[tauri::command]
pub fn voice_set_video_rect(args: RectArgs) -> VoiceResult<()> {
  let session = super::session_id().ok_or_else(|| VoiceError::new("not_connected", "no call"))?;
  with_state(session, |state| {
    if let Some(entry) = state.tiles.get_mut(&args.tile) {
      // Where the view went, so an unattended run can read it without a
      // screenshot. The first three placements, and then **at most one
      // line every five seconds** for as long as the tile keeps moving.
      //
      // It was the first three and nothing after, which made a tile
      // geometrically invisible in the log the moment it had settled: a
      // window resize, a sidebar collapse, a chrome relayout, or entering
      // the featured slot all reported nothing, and the failure mode was
      // silence rather than a wrong number — the kind that reads as
      // "nothing happened". The cap existed to stop a drag-resize flooding
      // the log, and a time limit does that job without giving up the
      // capability. Note the page only calls this when the rect or the
      // visibility actually *changed* (transport-native.ts dedupes against
      // its last report), so a still tile writes nothing at all.
      let n = entry.tile.placements.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
      let due = entry
        .placement_logged
        .is_none_or(|at| at.elapsed() >= std::time::Duration::from_secs(5));
      if n < 3 || due {
        entry.placement_logged = Some(std::time::Instant::now());
        log::info!(
          "voice: tile {} at ({:.0},{:.0}) {:.0}x{:.0} clipped to ({:.0},{:.0}) {:.0}x{:.0}, visible={}",
          args.tile, args.frame.x, args.frame.y, args.frame.width, args.frame.height,
          args.clip.x, args.clip.y, args.clip.width, args.clip.height, args.visible
        );
      }
      entry.tile.set_rect(args.clip, args.frame, args.visible);
    }
  });
  Ok(())
}

/// `surface` is the page's name for a layer that hosts tiles (`page`,
/// `bar`); covered means something is drawn over it, and every tile on it
/// hides until it is not. Remembered, so a tile created while covered
/// starts hidden.
#[tauri::command]
pub fn voice_set_video_covered(surface: String, covered: bool) -> VoiceResult<()> {
  let session = super::session_id().ok_or_else(|| VoiceError::new("not_connected", "no call"))?;
  with_state(session, |state| {
    if covered {
      state.covered.insert(surface.clone());
    } else {
      state.covered.remove(&surface);
    }
    let mut affected = 0;
    for entry in state.tiles.values() {
      if entry.surface == surface {
        entry.tile.set_covered(covered);
        affected += 1;
      }
    }
    log::info!("voice: surface {surface} {} ({affected} tile(s))", if covered { "covered" } else { "uncovered" });
  });
  Ok(())
}

#[tauri::command]
pub fn voice_detach_video(tile: u64) -> VoiceResult<()> {
  if let Some(session) = super::session_id() {
    let entry = with_state(session, |state| state.tiles.remove(&tile));
    if let Some(entry) = entry {
      entry.tile.destroy();
    }
  }
  Ok(())
}

// -- the pop-out window (call-layout-plan.md stage 5) ---------------------------

/// The page's picture-in-picture where the pictures are native: a tile in a
/// window of its own (render.rs's `create_popout`). Everything about it is a
/// tile -- bound by `rebind_tiles`, unbound by `on_unsubscribed`, destroyed
/// by a detach, a page reload or the call's teardown, which take the window
/// with it -- on a surface of its own (`popout`) that the page never covers.
/// The window's resizes and its close are the `voice_popout` event; when the
/// person closes it the shell drops the tile itself, so a page that is gone
/// cannot leave a hidden window holding a track.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PopoutArgs {
  pub identity: String,
  pub source: String,
  pub title: String,
  pub on_top: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PopoutOpened {
  pub tile: u64,
  /// The content's height in device pixels, before any resize.
  pub height: f64,
}

/// `voice_popout`'s payload. `kind` is `resized` or `closed`.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PopoutWire {
  session: u64,
  tile: u64,
  kind: &'static str,
  height: f64,
}

const POPOUT_EVENT: &str = "voice_popout";

#[tauri::command]
pub fn voice_popout_open(app: AppHandle, args: PopoutArgs) -> VoiceResult<PopoutOpened> {
  use tauri::Emitter;
  let (session, room, _) = current()?;
  let source = source_of(&args.source)?;
  if args.identity == "self" {
    return Err(VoiceError::new("unsupported", "your own video does not pop out"));
  }
  let id = with_state(session, |state| {
    state.next_tile += 1;
    state.next_tile
  });
  let emitter = app.clone();
  let sink: super::render::PopoutSink = Arc::new(move |event| {
    let (kind, height) = match event {
      PopoutEvent::Resized { height } => ("resized", height),
      PopoutEvent::Closed => ("closed", 0.0),
    };
    let _ = emitter.emit(POPOUT_EVENT, PopoutWire { session, tile: id, kind, height });
    if let PopoutEvent::Closed = event {
      log::info!("voice: pop-out {id} closed by the person");
      // Off the AppKit / window-proc callback: the destroy goes back
      // through the main thread on its own.
      tauri::async_runtime::spawn(async move {
        let _ = voice_detach_video(id);
      });
    }
  });
  // A screen opens larger than a camera: it is usually there to be read.
  let (width, height) = if source == TrackSource::Screenshare { (640.0, 360.0) } else { (400.0, 300.0) };
  let spec = PopoutSpec { title: args.title, on_top: args.on_top, width, height };
  let (tile, height) = Tile::create_popout(&app, spec, sink)?;
  let mut tile = Some(tile);
  let stored = with_live_state(session, |state| {
    if let Some(tile) = tile.take() {
      state.tiles.insert(
        id,
        TileEntry { identity: args.identity.clone(), source, surface: "popout".into(), tile, placement_logged: None },
      );
    }
  })
  .is_some();
  if !stored {
    // The call ended while the window opened: a tile nobody holds would
    // keep its window up for the life of the process.
    if let Some(tile) = tile {
      tile.destroy();
    }
    return Err(VoiceError::new("not_connected", "the call ended while the window was opening"));
  }
  // `with_state` above makes a state where there is none, so a hang-up between
  // `current()` and there leaves one that no teardown will visit. A session
  // still current here has its teardown ahead of it, which takes this tile.
  if super::session_id() != Some(session) {
    let _ = with_live_state(session, |state| state.tiles.remove(&id)).flatten().map(|entry| entry.tile.destroy());
    return Err(VoiceError::new("not_connected", "the call ended while the window was opening"));
  }
  rebind_tiles(session, &room);
  log::info!("voice: pop-out {id} for {}/{} ({height:.0} px tall)", args.identity, word_of(source));
  Ok(PopoutOpened { tile: id, height })
}

#[tauri::command]
pub fn voice_popout_set_on_top(tile: u64, on_top: bool) -> VoiceResult<()> {
  if let Some(session) = super::session_id() {
    with_state(session, |state| {
      if let Some(entry) = state.tiles.get(&tile) {
        entry.tile.set_on_top(on_top);
      }
    });
  }
  Ok(())
}

/// The track a tile should draw, if it exists right now.
fn track_for(state: &VideoState, room: &Room, identity: &str, source: TrackSource) -> Option<RtcVideoTrack> {
  if identity == "self" {
    let published = match source {
      TrackSource::Screenshare => state.screen.as_ref(),
      _ => state.camera.as_ref(),
    }?;
    return Some(published.track.rtc_track());
  }
  let participant = find_participant(room, identity)?;
  let publication = video_publication(&participant, source)?;
  match publication.track()? {
    RemoteTrack::Video(track) => Some(track.rtc_track()),
    _ => None,
  }
}

/// Binds every tile whose track has appeared. Called on attach, on every
/// video-shaped room event, and after a local publish. A tile whose stream
/// ended unbound itself and is simply bound again here when the track is
/// back.
fn rebind_tiles(session: u64, room: &Room) {
  with_state(session, |state| {
    let mut to_bind = Vec::new();
    for (id, entry) in &state.tiles {
      if entry.tile.is_bound() {
        continue;
      }
      if let Some(track) = track_for(state, room, &entry.identity, entry.source) {
        to_bind.push((*id, track));
      }
    }
    for (id, track) in to_bind {
      if let Some(entry) = state.tiles.get(&id) {
        entry.tile.bind(track);
        log::info!("voice: tile {id} bound to {}/{}", entry.identity, word_of(entry.source));
      }
    }
  });
}

// -- what the pump and the roster ask ------------------------------------------

/// The SDK let go of a remote track: unbind every tile drawing it, so the
/// next subscription binds them afresh.
///
/// `rebind_tiles` only binds tiles that are unbound, and a tile's frame
/// task ends by itself only when its stream ends -- which an unsubscribe
/// does not reliably cause. So an `off` then `on` in quick succession left
/// the tile bound to the old track: the new one arrived, `TrackSubscribed`
/// fired, the Details row read frames flowing, and the picture stayed frozen
/// on its last frame for good (reproduced on the rig 2026-09-18,
/// `scripts/rig/tile-bind.mjs burst`).
pub fn on_unsubscribed(session: u64, identity: &str, source: TrackSource) {
  with_state(session, |state| {
    for (id, entry) in &state.tiles {
      if entry.identity == identity && entry.source == source && entry.tile.is_bound() {
        entry.tile.unbind();
        log::info!("voice: tile {id} unbound from {identity}/{} (unsubscribed)", word_of(source));
      }
    }
  });
}

/// A video-shaped room event: rebind what can be bound, and tell the page.
pub fn on_video_event(app: &AppHandle, session: u64, room: &Room) {
  rebind_tiles(session, room);
  emit(app, session, Event::VideoChanged);
}

/// What this device is sending, for `voice_current` and `Event::Local`: a
/// camera that is capturing and unmuted (a camera turned off, or stopped by a
/// moderator, is neither), and a published screen the SFU has not muted.
/// Nothing here mutes a share, so a muted one was stopped by a moderator or
/// for being over the grant: the page reads it as ended and sends the stop
/// that closes the capture and its sound (`session.ts`'s `#releaseScreen`).
pub fn local_video(session: u64) -> (bool, bool) {
  with_live_state(session, |state| {
    let camera = state
      .camera
      .as_ref()
      .is_some_and(|c| c.capture.is_some() && !c.publication.is_muted());
    (camera, state.screen.as_ref().is_some_and(|s| !s.publication.is_muted()))
  })
  .unwrap_or((false, false))
}

/// `mod.rs`'s `adopt_republished`, for the camera, the share and its sound:
/// whichever handle named `previous` names its replacement from here on. False
/// when none did.
pub fn adopt_republished(session: u64, previous: &TrackSid, publication: &LocalTrackPublication) -> bool {
  with_live_state(session, |state| {
    let held = [
      state.camera.as_mut().map(|p| &mut p.publication),
      state.screen.as_mut().map(|p| &mut p.publication),
      state.screen_audio.as_mut().map(|a| &mut a.publication),
    ];
    for handle in held.into_iter().flatten() {
      if handle.sid() == *previous {
        *handle = publication.clone();
        return true;
      }
    }
    false
  })
  .unwrap_or(false)
}

/// The SFU muted this device's camera -- a moderator's stop-video
/// (`moderateVoice`); the page's own mutes close the device in the same step
/// as the mute, so a muted camera still capturing is someone else's doing.
/// The SDK has muted the publication; this closes the device, as
/// livekit-client's own mute of a camera does, so the camera light goes off.
/// The page learns it from `Event::Local` and turns the camera on again the
/// ordinary way.
pub fn on_camera_muted_remotely(session: u64) {
  let capture = with_live_state(session, |state| {
    state
      .camera
      .as_mut()
      .filter(|c| c.publication.is_muted())
      .and_then(|c| c.capture.take())
  })
  .flatten();
  if let Some(capture) = capture {
    log::info!("voice: camera muted by the SFU -- device closed");
    tauri::async_runtime::spawn_blocking(move || capture.stop());
  }
}

/// `voice_forget_page`'s video half: destroy every tile and forget which
/// surfaces were covered. The publications, and the share's parked sound,
/// are the call's and stay.
pub fn forget_page(session: u64) -> usize {
  let tiles: Vec<TileEntry> = with_state(session, |state| {
    state.covered.clear();
    // The new page numbers its instructions from one (`take_ticket`). A
    // command of the old page's still in flight compares unequal and stands
    // down, which is what a command superseded by a newer one does anyway.
    state.camera_asked = 0;
    state.camera_wish = None;
    state.screen_asked = 0;
    state.tiles.drain().map(|(_, entry)| entry).collect()
  });
  let count = tiles.len();
  for entry in tiles {
    entry.tile.destroy();
  }
  count
}

/// The roster's `cameraMuted`, read the way the webview reads it.
pub fn camera_muted(participant: &RemoteParticipant) -> bool {
  video_publication(participant, TrackSource::Camera).map(|p| p.is_muted()).unwrap_or(false)
}

/// The stats readout's video rows, in `TransportVideoStats`'s shape.
pub async fn stats_rows(room: &Room) -> Vec<Value> {
  let mut rows = Vec::new();
  let session = super::session_id().unwrap_or(0);
  let local: Vec<(TrackSource, LocalVideoTrack)> = with_state(session, |state| {
    let mut out = Vec::new();
    if let Some(c) = state.camera.as_ref() {
      out.push((TrackSource::Camera, c.track.clone()));
    }
    if let Some(s) = state.screen.as_ref() {
      out.push((TrackSource::Screenshare, s.track.clone()));
    }
    out
  });
  for (source, track) in local {
    if let Ok(stats) = track.get_stats().await {
      let codecs = codec_names(&stats);
      for entry in &stats {
        if let RtcStats::OutboundRtp(s) = entry {
          if s.stream.kind != "video" {
            continue;
          }
          rows.push(json!({
            "identity": "self",
            "source": word_of(source),
            "direction": "sent",
            "width": nullable(s.outbound.frame_width),
            "height": nullable(s.outbound.frame_height),
            "fps": s.outbound.frames_per_second,
            "codec": codecs.get(&s.stream.codec_id),
            "layer": if s.outbound.rid.is_empty() { Value::Null } else { json!(s.outbound.rid) },
            "implementation": if s.outbound.encoder_implementation.is_empty() { Value::Null } else { json!(s.outbound.encoder_implementation) },
            "limitedBy": format!("{:?}", s.outbound.quality_limitation_reason).to_lowercase(),
          }));
        }
      }
    }
  }
  for (identity, participant) in room.remote_participants() {
    for source in [TrackSource::Camera, TrackSource::Screenshare] {
      let Some(publication) = video_publication(&participant, source) else { continue };
      let Some(RemoteTrack::Video(track)) = publication.track() else { continue };
      let Ok(stats) = track.get_stats().await else { continue };
      let codecs = codec_names(&stats);
      for entry in &stats {
        if let RtcStats::InboundRtp(s) = entry {
          if s.stream.kind != "video" {
            continue;
          }
          rows.push(json!({
            "identity": identity.to_string(),
            "source": word_of(source),
            "direction": "received",
            "width": nullable(s.inbound.frame_width),
            "height": nullable(s.inbound.frame_height),
            "fps": s.inbound.frames_per_second,
            "codec": codecs.get(&s.stream.codec_id),
            "layer": Value::Null,
            "implementation": if s.inbound.decoder_implementation.is_empty() { Value::Null } else { json!(s.inbound.decoder_implementation) },
            "limitedBy": Value::Null,
          }));
        }
      }
    }
  }
  rows
}

/// The shell's own counters beside the RTC rows, for the log and D-30:
/// frames captured per local source, and the tiles' bound/drawn/dropped.
pub fn native_summary() -> Value {
  let guard = VIDEO.lock().unwrap();
  let Some(state) = guard.as_ref() else {
    return json!({ "cameraFrames": null, "screenFrames": null, "screenAudioFrames": null, "tiles": 0, "bound": 0, "drawn": 0, "dropped": 0, "skipped": 0 });
  };
  let frames = |p: &Option<Published>| p.as_ref().and_then(|p| p.capture.as_ref()).map(|c| c.frames());
  let bound = state.tiles.values().filter(|e| e.tile.is_bound()).count();
  let drawn: u64 =
    state.tiles.values().map(|e| e.tile.frames.load(std::sync::atomic::Ordering::Relaxed)).sum();
  let dropped: u64 =
    state.tiles.values().map(|e| e.tile.dropped.load(std::sync::atomic::Ordering::Relaxed)).sum();
  let skipped: u64 =
    state.tiles.values().map(|e| e.tile.skipped.load(std::sync::atomic::Ordering::Relaxed)).sum();
  json!({
    "cameraFrames": frames(&state.camera),
    "screenFrames": frames(&state.screen),
    // 10 ms frames pushed into the share's audio source. Null where no
    // share is carrying sound, and **zero is the reading that matters**: the
    // capture activated and initialised but nothing is flowing, which is
    // exactly what a machine with no active render endpoint does (D-27b).
    "screenAudioFrames": state.screen_audio.as_ref().and_then(|a| a.capture.as_ref()).map(|c| c.frames()),
    "tiles": state.tiles.len(),
    "bound": bound,
    "drawn": drawn,
    "dropped": dropped,
    "skipped": skipped,
  })
}

fn nullable(value: u32) -> Value {
  if value == 0 {
    Value::Null
  } else {
    json!(value)
  }
}

fn codec_names(stats: &[RtcStats]) -> HashMap<String, String> {
  stats
    .iter()
    .filter_map(|entry| match entry {
      RtcStats::Codec(c) => Some((
        c.rtc.id.clone(),
        c.codec.mime_type.trim_start_matches("video/").to_string(),
      )),
      _ => None,
    })
    .collect()
}

/// On disconnect: devices closed, tiles gone. The room's close unpublishes
/// the tracks.
pub async fn teardown() {
  let state = VIDEO.lock().unwrap().take();
  let Some(state) = state else { return };
  for entry in state.tiles.into_values() {
    entry.tile.destroy();
  }
  let mut captures = Vec::new();
  if let Some(camera) = state.camera {
    if let Some(capture) = camera.capture {
      captures.push(capture);
    }
    drop(camera.publication);
    drop(camera.source);
    drop(camera.slot);
  }
  if let Some(screen) = state.screen {
    if let Some(capture) = screen.capture {
      captures.push(capture);
    }
  }
  // The share's sound is stopped here as well as on the way out of a share:
  // `ScreenAudio` has no `Drop`, so one dropped while running would leave its
  // loopback thread going for the life of the process. The publication goes
  // with the room's close and never before it (`ScreenAudioPublication`).
  let sound = state.screen_audio.and_then(|audio| audio.capture);
  if !captures.is_empty() || sound.is_some() {
    let _ = tauri::async_runtime::spawn_blocking(move || {
      if let Some(sound) = sound {
        let frames = sound.frames();
        sound.stop();
        log::info!("voice: screen audio stopped at teardown after {frames} frame(s)");
      }
      for capture in captures {
        capture.stop();
      }
    })
    .await;
  }
}

#[cfg(test)]
mod ticket_tests {
  use super::{take_ticket, wish_stands, CameraWish};

  #[test]
  fn an_off_overtaken_by_the_on_before_it_is_dropped() {
    // The rig's case: the page sent on (#1) then off (#2), and the off arrived
    // first. The on is stale; the camera stays off.
    let mut asked = 0;
    assert_eq!(take_ticket(&mut asked, Some(2)), Some(2));
    assert_eq!(take_ticket(&mut asked, Some(1)), None);
    assert_eq!(asked, 2);
  }

  #[test]
  fn in_order_instructions_each_take_their_own_number() {
    let mut asked = 0;
    assert_eq!(take_ticket(&mut asked, Some(1)), Some(1));
    assert_eq!(take_ticket(&mut asked, Some(3)), Some(3));
    assert_eq!(take_ticket(&mut asked, Some(3)), None);
  }

  #[test]
  fn a_second_on_for_the_same_camera_lets_the_first_stand() {
    // The page's button pressed twice before the first "on" settled: on #2,
    // on #3, same device. The first is no longer the latest, but it asks
    // what the latest asks, so its open is kept and fulfils both (finding 2).
    let a = CameraWish::of(true, Some("A"));
    assert!(wish_stands(3, Some(&a), 2, &a));
    // An off in between and an on after it: the first on stands again,
    // because the latest asks for what it opened; the off does not.
    let off = CameraWish::of(false, Some("A"));
    assert!(!wish_stands(4, Some(&a), 3, &off));
  }

  #[test]
  fn a_later_off_or_other_device_supersedes() {
    let a = CameraWish::of(true, Some("A"));
    let b = CameraWish::of(true, Some("B"));
    let off = CameraWish::of(false, None);
    assert!(!wish_stands(3, Some(&off), 2, &a));
    assert!(!wish_stands(3, Some(&b), 2, &a));
    assert!(wish_stands(3, Some(&off), 3, &off));
    // Off is off whichever device an off names.
    assert_eq!(CameraWish::of(false, Some("A")), CameraWish::of(false, Some("B")));
    // An adopting page cleared the wish: an old page's command stands down.
    assert!(!wish_stands(0, None, 2, &a));
  }

  #[test]
  fn an_unnumbered_instruction_is_numbered_on_arrival() {
    let mut asked = 4;
    assert_eq!(take_ticket(&mut asked, None), Some(5));
    assert_eq!(take_ticket(&mut asked, None), Some(6));
  }
}
