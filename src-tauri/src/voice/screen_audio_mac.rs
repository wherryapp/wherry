// A screen share's own sound on macOS (stage M; docs/prompts/
// screen-audio-handoff.md §6). The same shape as Windows' `screen_audio.rs`,
// so `video.rs` publishes, mutes and unmutes it with no `cfg` -- published
// once per call, muted when a share stops, never unpublished mid-call (row
// S-18).
//
// The difference is where the samples come from. Windows opens a loopback
// stream of its own beside the picture; here the picture's stream carries
// the sound too (`screen_sck.rs`, one `SCStream` with `capturesAudio`), so
// "starting" the sound is pointing that stream's tap at the call's source,
// and stopping it is pointing it away. The stream was asked for the sound at
// the start of the share (`capture::Screen::start`'s `audio`), because that
// is when the configuration is made.
//
// **The mode is not used here.** On Windows it picks between two loopbacks.
// On macOS the filter the person chose in the OS sheet decides what is
// heard, and requirement 3 -- never the call itself -- is
// `excludesCurrentProcessAudio` on every share whatever was picked. What a
// *window* share's sound contains on macOS (that application's alone, as
// Windows does, or more) is ScreenCaptureKit's answer and is unmeasured:
// screen-audio-handoff.md §6, "the window case".

use std::sync::atomic::Ordering;
use std::sync::Arc;

use livekit::webrtc::audio_source::native::NativeAudioSource;

use super::screen_sck::{current_tap, AudioTap};
use super::VoiceError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
  ExcludeSelf,
  IncludeTarget,
}

impl Mode {
  pub fn parse(word: &str) -> Option<Mode> {
    match word {
      "exclude-self" => Some(Mode::ExcludeSelf),
      "include-target" => Some(Mode::IncludeTarget),
      _ => None,
    }
  }
}

pub struct ScreenAudio {
  tap: Arc<AudioTap>,
  /// The tap's count when this capture began: the tap lives for the share,
  /// this for one publish of its sound.
  base: u64,
}

impl ScreenAudio {
  pub fn start(
    mode: Mode,
    _window: Option<u64>,
    source: NativeAudioSource,
  ) -> Result<ScreenAudio, VoiceError> {
    let Some(tap) = current_tap() else {
      // A share on libwebrtc's capturer (macOS before 14), or one started
      // without its sound: there is no stream carrying any.
      return Err(VoiceError::new(
        "screen_audio_unsupported",
        "this share was started without its sound",
      ));
    };
    let base = tap.frames.load(Ordering::Relaxed);
    tap.connect(source);
    log::info!(
      "voice: screen audio capturing from the share's own stream, excluding our own process ({mode:?} asked; the sheet's filter decides)"
    );
    Ok(ScreenAudio { tap, base })
  }

  /// 10 ms frames pushed since this start, for the log and the stats readout.
  pub fn frames(&self) -> u64 {
    self.tap.frames.load(Ordering::Relaxed).saturating_sub(self.base)
  }

  pub fn stop(self) {
    self.tap.disconnect();
  }
}
