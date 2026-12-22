// A screen share on macOS through our own ScreenCaptureKit stream: the
// picture and, when it was asked for, the shared thing's sound, from one
// `SCStream` behind the OS's own sheet (`SCContentSharingPicker`). Stage M of
// docs/prompts/screen-audio-handoff.md §6, the route settled on 2026-09-09.
//
// **Why our own stream.** libwebrtc's `desktop_capturer` behind
// `set_sck_system_picker` owns its `SCStream` and exposes no audio, and the
// fork's binding to it is an opaque `unique_ptr<webrtc::DesktopCapturer>`:
// there is no filter to reuse for a second stream and no audio on the first.
// Owning the stream costs nothing at the interface, because the system sheet
// hands the chosen `SCContentFilter` to an observer
// (`contentSharingPicker:didUpdateWithFilter:forStream:`) -- the sheet stays
// the consent interface and the Screen Recording grant stays the bundle's --
// and it makes the picture cheaper: the stream is asked for NV12, which the
// SDK takes as it is, where libwebrtc's path converted every ARGB frame to
// I420, and the scale to the grant's height is done by the OS.
//
// **Requirement 3** of video-plan.md §10.2 (the share must never carry the
// call's own incoming audio back to the far end) is one property here,
// `excludesCurrentProcessAudio`, applied by the OS: on the native engine the
// call is played by this process. Whether it leaves our output at the floor
// is regression row S-17 (`scripts/regress/mac-sck-audio`), which needs the
// Screen Recording grant and a person.
//
// **Requirement 2** (no processing on what is sent): the samples go from the
// stream to the `NativeAudioSource` with a format conversion and nothing
// else; the source was made with every switch off (video.rs).
//
// Mechanism only, like the rest of this directory: whether a share carries
// sound is decided by the page (transport-rules.ts's `screenShareAudioAsk`)
// and arrives as `audio`; this module captures what it is told to.
//
// macOS 14 or later (`SCContentSharingPicker`); `available()` says so at run
// time and `capture.rs` keeps libwebrtc's capturer, without sound, below it.
//
// The Objective-C is `msg_send!` against classes looked up by name, as the
// camera is (capture.rs's `mac`): this build binds no ScreenCaptureKit
// headers. **Nothing checks those messages' types at run time in the
// shell**: objc2's debug check would, but wry turns it off for the whole
// graph (`disable-encoding-assertions`), so a wrong argument type here is
// silent undefined behaviour rather than a panic. The argument types below
// are therefore the runtime's own encodings, read off the classes, and
// `tests::selectors_match_the_runtime` checks every one of them against the
// runtime without needing the grant -- run it after touching any message.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use block2::RcBlock;
use livekit::webrtc::audio_frame::AudioFrame;
use livekit::webrtc::audio_source::native::NativeAudioSource;
use livekit::webrtc::video_frame::native::VideoFrameBufferExt;
use livekit::webrtc::video_frame::{I420Buffer, NV12Buffer};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol};
use objc2::{class, define_class, msg_send, AnyThread, DefinedClass};
use objc2_foundation::NSString;

use super::capture::{fit_height, SourceSlot};
use super::VoiceError;

// -- the constants, spelled out rather than bound -----------------------------

/// `kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange` ('420v') and its
/// full-range twin ('420f'): NV12 as far as the planes go.
const FORMAT_420V: u32 = 0x3432_3076;
const FORMAT_420F: u32 = 0x3432_3066;
/// `SCStreamOutputType`.
const OUTPUT_SCREEN: isize = 0;
const OUTPUT_AUDIO: isize = 1;
/// `SCFrameStatus`: a new frame, and the first frame after a start. Every
/// other status carries no new picture.
const STATUS_COMPLETE: i64 = 0;
const STATUS_STARTED: i64 = 4;
const LOCK_READ_ONLY: u64 = 1;
/// 48 kHz stereo, asked of the stream and matched by the source video.rs
/// makes; the SDK's fast path takes exactly 10 ms of it per push.
pub const RATE: u32 = 48_000;
pub const CHANNELS: u32 = 2;
const FRAMES_PER_PUSH: usize = (RATE / 100) as usize;
/// `kAudioFormatFlagIsFloat`, `kAudioFormatFlagIsNonInterleaved`.
const FLAG_FLOAT: u32 = 1;
const FLAG_NON_INTERLEAVED: u32 = 1 << 5;
/// How long a still picture may go without a frame before the last one is
/// sent again. ScreenCaptureKit sends nothing new while nothing changes, and
/// an encoder with no input cannot answer a keyframe request -- somebody
/// joining a share of a still slide would see nothing until it moved.
/// libwebrtc's capturer repeated its last frame on its own timer; this is
/// that, at a floor rather than the full rate.
const REPEAT_AFTER: Duration = Duration::from_millis(500);

// -- CoreMedia / CoreVideo / CoreFoundation / dispatch ------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct CMTime {
  value: i64,
  timescale: i32,
  flags: u32,
  epoch: i64,
}

// SAFETY: CoreMedia's `CMTime`, field for field. The runtime encodes it as
// an anonymous struct, `{?=qiIq}`, and objc2's check compares the name too,
// so the name is `?` (the probe's `_CMTime` panicked there: that crate has no
// wry in its graph, so its debug build does check).
unsafe impl objc2::Encode for CMTime {
  const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
    "?",
    &[
      objc2::Encoding::LongLong,
      objc2::Encoding::Int,
      objc2::Encoding::UInt,
      objc2::Encoding::LongLong,
    ],
  );
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGPoint {
  x: f64,
  y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGSize {
  width: f64,
  height: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
struct CGRect {
  origin: CGPoint,
  size: CGSize,
}

// SAFETY: CoreGraphics' layout, and the runtime's encoding
// `{CGRect={CGPoint=dd}{CGSize=dd}}` for `-[SCContentFilter contentRect]`.
unsafe impl objc2::Encode for CGRect {
  const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
    "CGRect",
    &[
      objc2::Encoding::Struct("CGPoint", &[objc2::Encoding::Double, objc2::Encoding::Double]),
      objc2::Encoding::Struct("CGSize", &[objc2::Encoding::Double, objc2::Encoding::Double]),
    ],
  );
}

#[repr(C)]
struct AudioBuffer {
  number_channels: u32,
  data_byte_size: u32,
  data: *mut c_void,
}

/// An `AudioBufferList` with room for eight buffers: a stereo stream asked
/// for planar float delivers two, and over-allocating costs nothing.
#[repr(C)]
struct AudioBufferListN {
  number_buffers: u32,
  buffers: [AudioBuffer; 8],
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct AudioStreamBasicDescription {
  sample_rate: f64,
  format_id: u32,
  format_flags: u32,
  bytes_per_packet: u32,
  frames_per_packet: u32,
  bytes_per_frame: u32,
  channels_per_frame: u32,
  bits_per_channel: u32,
  reserved: u32,
}

#[link(name = "CoreMedia", kind = "framework")]
extern "C" {
  fn CMSampleBufferGetImageBuffer(sample: *mut c_void) -> *mut c_void;
  fn CMSampleBufferGetSampleAttachmentsArray(sample: *mut c_void, create: u8) -> *const c_void;
  fn CMSampleBufferGetFormatDescription(sample: *mut c_void) -> *const c_void;
  fn CMAudioFormatDescriptionGetStreamBasicDescription(
    description: *const c_void,
  ) -> *const AudioStreamBasicDescription;
  fn CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
    sample: *mut c_void,
    size_needed_out: *mut usize,
    list_out: *mut AudioBufferListN,
    list_size: usize,
    structure_allocator: *const c_void,
    block_allocator: *const c_void,
    flags: u32,
    block_buffer_out: *mut *mut c_void,
  ) -> i32;
}

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
  fn CVPixelBufferLockBaseAddress(buffer: *mut c_void, flags: u64) -> i32;
  fn CVPixelBufferUnlockBaseAddress(buffer: *mut c_void, flags: u64) -> i32;
  fn CVPixelBufferGetWidth(buffer: *mut c_void) -> usize;
  fn CVPixelBufferGetHeight(buffer: *mut c_void) -> usize;
  fn CVPixelBufferGetPixelFormatType(buffer: *mut c_void) -> u32;
  fn CVPixelBufferGetPlaneCount(buffer: *mut c_void) -> usize;
  fn CVPixelBufferGetBaseAddressOfPlane(buffer: *mut c_void, plane: usize) -> *mut u8;
  fn CVPixelBufferGetBytesPerRowOfPlane(buffer: *mut c_void, plane: usize) -> usize;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
  fn CFRelease(object: *const c_void);
  fn CFArrayGetCount(array: *const c_void) -> isize;
  fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
  fn CFDictionaryGetValue(dictionary: *const c_void, key: *const c_void) -> *const c_void;
  fn CFNumberGetValue(number: *const c_void, kind: isize, out: *mut c_void) -> u8;
}

// Already linked by webrtc-sys (its build script names ScreenCaptureKit); the
// attribute is for the one data symbol read here.
#[link(name = "ScreenCaptureKit", kind = "framework")]
extern "C" {
  static SCStreamFrameInfoStatus: *const c_void;
}

/// The pointee of a `CFStringRef`. A type of its own because the runtime
/// encodes the two colour setters' argument as `^{__CFString=}`, not `@`.
#[repr(C)]
struct CFStringOpaque {
  _private: [u8; 0],
}

// SAFETY: only ever behind a pointer, encoded as CoreFoundation's is.
unsafe impl objc2::RefEncode for CFStringOpaque {
  const ENCODING_REF: objc2::Encoding =
    objc2::Encoding::Pointer(&objc2::Encoding::Struct("__CFString", &[]));
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
  static kCGColorSpaceSRGB: *const CFStringOpaque;
}

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
  static kCVImageBufferYCbCrMatrix_ITU_R_601_4: *const CFStringOpaque;
}

extern "C" {
  fn dispatch_queue_create(label: *const std::ffi::c_char, attr: *const c_void) -> *mut c_void;
  fn dispatch_release(object: *mut c_void);
  fn dispatch_sync_f(queue: *const c_void, context: *mut c_void, work: extern "C" fn(*mut c_void));
  static _dispatch_main_q: u8;
  fn pthread_main_np() -> i32;
}

/// `kCFNumberSInt64Type`.
const CF_NUMBER_SINT64: isize = 4;

/// Runs `work` on the main thread and waits for it. AppKit-facing calls (the
/// sheet) go here; inline when already on the main thread, which a
/// synchronous dispatch onto it would deadlock.
fn on_main<F: FnOnce() + Send>(work: F) {
  // SAFETY: plain libc/libdispatch queries and calls.
  if unsafe { pthread_main_np() } != 0 {
    work();
    return;
  }
  extern "C" fn trampoline<F: FnOnce()>(context: *mut c_void) {
    // SAFETY: `context` is the `Option<F>` below, alive for the whole
    // synchronous dispatch.
    let slot = unsafe { &mut *(context as *mut Option<F>) };
    if let Some(work) = slot.take() {
      work();
    }
  }
  let mut slot = Some(work);
  // SAFETY: `dispatch_sync_f` returns only after `trampoline` has run, so
  // the stack slot it points at outlives the call.
  unsafe {
    dispatch_sync_f(
      &raw const _dispatch_main_q as *const c_void,
      &mut slot as *mut Option<F> as *mut c_void,
      trampoline::<F>,
    );
  }
}

fn describe(error: *mut AnyObject) -> String {
  if error.is_null() {
    return "no error given".into();
  }
  // SAFETY: an NSError, only messaged.
  unsafe {
    let description: *mut AnyObject = msg_send![error, localizedDescription];
    if description.is_null() {
      "unknown error".into()
    } else {
      (*(description as *const NSString)).to_string()
    }
  }
}

// -- availability ------------------------------------------------------------

/// Whether this Mac has the OS sheet that hands us the filter (macOS 14+).
/// A class lookup, never a version comparison: the thing needed is the class.
pub fn available() -> bool {
  AnyClass::get(c"SCContentSharingPicker").is_some()
    && AnyClass::get(c"SCStreamConfiguration").is_some_and(|class| {
      class.instance_method(objc2::sel!(setExcludesCurrentProcessAudio:)).is_some()
    })
}

// -- the pure parts ------------------------------------------------------------

/// The size to ask the stream for: the picked content in pixels, scaled to
/// the grant's height by `fit_height` (the same function the libwebrtc path
/// runs on every frame), so the encoder never sees pixels the policy did not
/// allow and the scale is the OS's work rather than ours.
pub fn stream_size(points: (f64, f64), scale: f64, max_height: u32) -> (u32, u32) {
  let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
  let width = (points.0 * scale).round().max(2.0) as u32;
  let height = (points.1 * scale).round().max(2.0) as u32;
  fit_height(width, height, max_height)
}

/// One sample buffer's worth of float audio, appended to `pending` as
/// interleaved stereo 16-bit -- what the source takes. `planes` is one slice
/// per channel (planar) or one interleaved slice of `channels` channels. A
/// mono stream is copied to both sides; channels past two are dropped.
/// Clamped, so a hot master bus clips rather than wrapping.
pub fn append_stereo_i16(pending: &mut Vec<i16>, planes: &[&[f32]], channels: usize, planar: bool) {
  fn to_i16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16
  }
  if channels == 0 || planes.is_empty() {
    return;
  }
  if planar {
    let frames = planes.iter().map(|p| p.len()).min().unwrap_or(0);
    let left = planes[0];
    let right = if planes.len() > 1 { planes[1] } else { planes[0] };
    pending.reserve(frames * 2);
    for i in 0..frames {
      pending.push(to_i16(left[i]));
      pending.push(to_i16(right[i]));
    }
  } else {
    let data = planes[0];
    let frames = data.len() / channels;
    pending.reserve(frames * 2);
    for i in 0..frames {
      let left = data[i * channels];
      let right = if channels > 1 { data[i * channels + 1] } else { left };
      pending.push(to_i16(left));
      pending.push(to_i16(right));
    }
  }
}

// -- the share's sound ---------------------------------------------------------

/// Where a running stream's sound goes. The stream fills it from its own
/// audio queue; `screen_audio_mac.rs`'s `ScreenAudio` points it at the
/// call's source when the share's sound is published, and away again when
/// the share stops. Until then the samples are dropped, never queued.
pub struct AudioTap {
  source: Mutex<Option<NativeAudioSource>>,
  pending: Mutex<Vec<i16>>,
  pub frames: AtomicU64,
  /// One log line for a format this cannot convert, not one per packet.
  warned: AtomicBool,
}

impl AudioTap {
  fn new() -> AudioTap {
    AudioTap {
      source: Mutex::new(None),
      pending: Mutex::new(Vec::with_capacity(FRAMES_PER_PUSH * CHANNELS as usize * 4)),
      frames: AtomicU64::new(0),
      warned: AtomicBool::new(false),
    }
  }

  pub fn connect(&self, source: NativeAudioSource) {
    *self.source.lock().unwrap() = Some(source);
  }

  pub fn disconnect(&self) {
    *self.source.lock().unwrap() = None;
    self.pending.lock().unwrap().clear();
  }

  /// One audio sample buffer from the stream.
  ///
  /// # Safety
  /// `sample` is the `CMSampleBuffer` ScreenCaptureKit handed the output
  /// callback, valid for the duration of the call.
  unsafe fn push(&self, sample: *mut c_void) {
    let Some(source) = self.source.lock().unwrap().clone() else { return };
    let description = CMSampleBufferGetFormatDescription(sample);
    let asbd = if description.is_null() {
      std::ptr::null()
    } else {
      CMAudioFormatDescriptionGetStreamBasicDescription(description)
    };
    if asbd.is_null() {
      return;
    }
    let asbd = *asbd;
    let float = asbd.format_flags & FLAG_FLOAT != 0 && asbd.bits_per_channel == 32;
    if !float || asbd.sample_rate as u32 != RATE || asbd.channels_per_frame == 0 {
      if !self.warned.swap(true, Ordering::Relaxed) {
        log::warn!("voice: screen audio arrived in a format this does not convert: {asbd:?}");
      }
      return;
    }
    let planar = asbd.format_flags & FLAG_NON_INTERLEAVED != 0;
    let mut list = AudioBufferListN {
      number_buffers: 0,
      buffers: std::array::from_fn(|_| AudioBuffer {
        number_channels: 0,
        data_byte_size: 0,
        data: std::ptr::null_mut(),
      }),
    };
    // CoreMedia wants the list's size to be exactly the size it needs, not
    // at least it: a larger one (our eight-buffer list, 136 bytes, for a
    // two-buffer stereo stream that needs 40) fails with -12737,
    // kCMSampleBufferError_ArrayTooSmall, on every buffer (measured
    // 2026-12-19 with the S-17 probe). So ask for the size first.
    let mut needed = 0usize;
    let sizing = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sample,
      &mut needed,
      std::ptr::null_mut(),
      0,
      std::ptr::null(),
      std::ptr::null(),
      0,
      std::ptr::null_mut(),
    );
    if sizing != 0 || needed == 0 || needed > std::mem::size_of::<AudioBufferListN>() {
      if !self.warned.swap(true, Ordering::Relaxed) {
        log::warn!("voice: screen audio buffer list unavailable (status {sizing}, {needed} bytes)");
      }
      return;
    }
    let mut block: *mut c_void = std::ptr::null_mut();
    let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sample,
      std::ptr::null_mut(),
      &mut list,
      needed,
      std::ptr::null(),
      std::ptr::null(),
      // kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment
      1,
      &mut block,
    );
    if status != 0 || list.number_buffers == 0 {
      if !block.is_null() {
        CFRelease(block);
      }
      return;
    }
    let count = (list.number_buffers as usize).min(list.buffers.len());
    let planes: Vec<&[f32]> = list.buffers[..count]
      .iter()
      .filter(|b| !b.data.is_null())
      .map(|b| std::slice::from_raw_parts(b.data as *const f32, (b.data_byte_size / 4) as usize))
      .collect();
    let mut pending = self.pending.lock().unwrap();
    append_stereo_i16(&mut pending, &planes, asbd.channels_per_frame as usize, planar);
    drop(planes);
    CFRelease(block);

    // Whole 10 ms frames only: the fast path refuses any other length, and
    // ScreenCaptureKit's buffers are not 10 ms (screen_audio.rs, trap 3).
    let full = FRAMES_PER_PUSH * CHANNELS as usize;
    let mut offset = 0;
    while pending.len() - offset >= full {
      let frame = AudioFrame {
        data: std::borrow::Cow::Borrowed(&pending[offset..offset + full]),
        sample_rate: RATE,
        num_channels: CHANNELS,
        samples_per_channel: FRAMES_PER_PUSH as u32,
      };
      // Synchronous underneath on the fast path (queue size 0).
      match futures_executor::block_on(source.capture_frame(&frame)) {
        Ok(()) => {
          self.frames.fetch_add(1, Ordering::Relaxed);
        }
        Err(error) => {
          if !self.warned.swap(true, Ordering::Relaxed) {
            log::warn!("voice: screen audio frame refused: {error}");
          }
        }
      }
      offset += full;
    }
    if offset > 0 {
      pending.drain(..offset);
    }
  }
}

/// The running share's tap, for `ScreenAudio::start` to find. One share at a
/// time per process (the page's `messenger.voice` lock, and video.rs stops a
/// share before it starts the next), so one slot. Registered by a stream
/// started with sound and cleared only by that same stream's stop, so a late
/// stop of an older share can never take a newer share's sound.
static CURRENT_TAP: Mutex<Option<Arc<AudioTap>>> = Mutex::new(None);

pub fn current_tap() -> Option<Arc<AudioTap>> {
  CURRENT_TAP.lock().unwrap().clone()
}

// -- the stream ----------------------------------------------------------------

struct Inner {
  /// The `SCStream`, retained, once the sheet has handed us a filter.
  stream: Option<usize>,
  /// Set by `stop`; a filter that arrives after it starts nothing.
  stopped: bool,
  /// The first frame's size goes here once. Dropped unsent when the sheet is
  /// cancelled or the stream cannot start, which video.rs reads at once as
  /// "no screen was chosen" rather than waiting out its two minutes.
  first: Option<Sender<(u32, u32)>>,
}

struct Shared {
  inner: Mutex<Inner>,
  slot: SourceSlot,
  frames: Arc<AtomicU64>,
  gone: Arc<AtomicBool>,
  tap: Option<Arc<AudioTap>>,
  fps: u32,
  max_height: u32,
  /// The last picture sent, and when, for the repeat (`REPEAT_AFTER`).
  last: Mutex<Option<(I420Buffer, Instant)>>,
  /// One log line for the first frame.
  announced: AtomicBool,
}

impl Shared {
  fn send(&self, buffer: &I420Buffer) {
    if let Some(source) = self.slot.lock().unwrap().as_ref() {
      super::capture::send_i420(source, buffer);
      self.frames.fetch_add(1, Ordering::Relaxed);
    }
  }

  /// One video sample buffer.
  ///
  /// # Safety
  /// As `AudioTap::push`.
  unsafe fn on_video(&self, sample: *mut c_void) {
    // Only a new picture: idle, blank and suspended buffers carry none.
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, 0);
    if !attachments.is_null() && CFArrayGetCount(attachments) > 0 {
      let info = CFArrayGetValueAtIndex(attachments, 0);
      let number = if info.is_null() {
        std::ptr::null()
      } else {
        CFDictionaryGetValue(info, SCStreamFrameInfoStatus)
      };
      let mut status: i64 = STATUS_COMPLETE;
      if !number.is_null() {
        CFNumberGetValue(number, CF_NUMBER_SINT64, &mut status as *mut i64 as *mut c_void);
      }
      if status != STATUS_COMPLETE && status != STATUS_STARTED {
        return;
      }
    }
    let pixels = CMSampleBufferGetImageBuffer(sample);
    if pixels.is_null() {
      return;
    }
    let format = CVPixelBufferGetPixelFormatType(pixels);
    let width = CVPixelBufferGetWidth(pixels);
    let height = CVPixelBufferGetHeight(pixels);
    if !self.announced.swap(true, Ordering::Relaxed) {
      log::info!(
        "voice: screen stream delivering {width}x{height} format {} ({} planes)",
        fourcc(format),
        CVPixelBufferGetPlaneCount(pixels)
      );
    }
    if (format != FORMAT_420V && format != FORMAT_420F)
      || CVPixelBufferGetPlaneCount(pixels) != 2
      || width < 2
      || height < 2
    {
      return;
    }
    if CVPixelBufferLockBaseAddress(pixels, LOCK_READ_ONLY) != 0 {
      return;
    }
    let src_y = CVPixelBufferGetBaseAddressOfPlane(pixels, 0);
    let src_uv = CVPixelBufferGetBaseAddressOfPlane(pixels, 1);
    if src_y.is_null() || src_uv.is_null() {
      CVPixelBufferUnlockBaseAddress(pixels, LOCK_READ_ONLY);
      return;
    }
    // Copied row by row at the pitch the buffer reports, as the camera is
    // (capture.rs's `mac`): an IOSurface's rows are padded.
    let src_stride_y = CVPixelBufferGetBytesPerRowOfPlane(pixels, 0);
    let src_stride_uv = CVPixelBufferGetBytesPerRowOfPlane(pixels, 1);
    let mut buffer = NV12Buffer::new(width as u32, height as u32);
    let (dst_stride_y, dst_stride_uv) = buffer.strides();
    let (dst_y, dst_uv) = buffer.data_mut();
    for row in 0..height {
      let src = std::slice::from_raw_parts(src_y.add(row * src_stride_y), width);
      dst_y[row * dst_stride_y as usize..][..width].copy_from_slice(src);
    }
    let chroma_rows = height.div_ceil(2);
    let chroma_bytes = width.div_ceil(2) * 2;
    for row in 0..chroma_rows {
      let src = std::slice::from_raw_parts(src_uv.add(row * src_stride_uv), chroma_bytes);
      dst_uv[row * dst_stride_uv as usize..][..chroma_bytes].copy_from_slice(src);
    }
    CVPixelBufferUnlockBaseAddress(pixels, LOCK_READ_ONLY);

    if let Some(first) = self.inner.lock().unwrap().first.take() {
      let _ = first.send((width as u32, height as u32));
    }
    // I420 from here: an NV12 buffer in our own preview aborts the process
    // (capture.rs's `send_nv12`).
    let buffer = buffer.to_i420();
    self.send(&buffer);
    *self.last.lock().unwrap() = Some((buffer, Instant::now()));
  }

  /// The sheet chose something: start a stream on it, or point the running
  /// stream at it (the person changed what they share from the menu bar).
  fn on_filter(self: &Arc<Self>, filter: *mut AnyObject, sink: &ScreenSink) {
    let mut inner = self.inner.lock().unwrap();
    if inner.stopped {
      return;
    }
    // SAFETY: an SCContentFilter, only messaged.
    let (rect, scale): (CGRect, f32) =
      unsafe { (msg_send![filter, contentRect], msg_send![filter, pointPixelScale]) };
    let (width, height) =
      stream_size((rect.size.width, rect.size.height), scale as f64, self.max_height);
    log::info!(
      "voice: screen sheet chose {}x{} points at {scale}x; streaming {width}x{height}{}",
      rect.size.width,
      rect.size.height,
      if self.tap.is_some() { " with its sound, excluding our own" } else { "" }
    );
    let config = self.configuration(width, height);
    if let Some(stream) = inner.stream {
      let stream = stream as *mut AnyObject;
      let filter_done = RcBlock::new(|error: *mut AnyObject| {
        if !error.is_null() {
          log::warn!("voice: screen stream refused the new filter: {}", describe(error));
        }
      });
      let config_done = RcBlock::new(|error: *mut AnyObject| {
        if !error.is_null() {
          log::warn!("voice: screen stream refused the new size: {}", describe(error));
        }
      });
      // SAFETY: a live stream we retain, a filter and a configuration of the
      // documented classes, and blocks the stream copies.
      unsafe {
        let _: () = msg_send![stream, updateContentFilter: filter, completionHandler: &*filter_done];
        let _: () = msg_send![stream, updateConfiguration: config, completionHandler: &*config_done];
        let _: () = msg_send![config, release];
      }
      return;
    }

    // SAFETY: every object below is built by messaging ScreenCaptureKit
    // classes with arguments of the runtime's own types (see the test), and
    // ownership is balanced in the comments.
    unsafe {
      let stream: *mut AnyObject = msg_send![class!(SCStream), alloc];
      let stream: *mut AnyObject =
        msg_send![stream, initWithFilter: filter, configuration: config, delegate: sink];
      // The stream copied the configuration; ours goes.
      let _: () = msg_send![config, release];
      if stream.is_null() {
        log::warn!("voice: screen stream could not be created");
        inner.first.take();
        return;
      }
      let video_queue = dispatch_queue_create(c"app.wherry.screen.video".as_ptr(), std::ptr::null());
      let mut error: *mut AnyObject = std::ptr::null_mut();
      let added_video: bool = msg_send![
        stream, addStreamOutput: sink, type: OUTPUT_SCREEN,
        sampleHandlerQueue: video_queue as *mut AnyObject, error: &mut error
      ];
      // The stream holds the queue now; ours goes.
      dispatch_release(video_queue);
      let mut added_audio = true;
      if self.tap.is_some() {
        // A queue of its own, so a slow encode of the picture never delays
        // the sound's 10 ms pushes.
        let audio_queue = dispatch_queue_create(c"app.wherry.screen.audio".as_ptr(), std::ptr::null());
        added_audio = msg_send![
          stream, addStreamOutput: sink, type: OUTPUT_AUDIO,
          sampleHandlerQueue: audio_queue as *mut AnyObject, error: &mut error
        ];
        dispatch_release(audio_queue);
      }
      if !added_video {
        log::warn!("voice: screen stream refused its output: {}", describe(error));
        let _: () = msg_send![stream, release];
        inner.first.take();
        return;
      }
      if !added_audio {
        // The picture goes ahead without its sound: the sound costs the
        // sound, never the share (video.rs says the same of a failed start).
        log::warn!("voice: screen stream refused its audio output: {}", describe(error));
      }
      inner.stream = Some(stream as usize);
      // A reference for the start below: once the lock goes, `stop` on
      // another thread may take the stream and release the only other one.
      let _: *mut AnyObject = msg_send![stream, retain];
      // Not held across the start: its completion takes this lock, and
      // nothing promises it is never called on this thread.
      drop(inner);
      let shared = Arc::downgrade(self);
      let started = RcBlock::new(move |error: *mut AnyObject| {
        if error.is_null() {
          log::info!("voice: screen stream started");
          return;
        }
        log::warn!("voice: screen stream did not start: {}", describe(error));
        if let Some(shared) = shared.upgrade() {
          shared.inner.lock().unwrap().first.take();
        }
      });
      let _: () = msg_send![stream, startCaptureWithCompletionHandler: &*started];
      let _: () = msg_send![stream, release];
    }
  }

  /// A fresh `SCStreamConfiguration` (+1, the caller releases it).
  fn configuration(&self, width: u32, height: u32) -> *mut AnyObject {
    // SAFETY: setters of the documented types on a fresh configuration.
    unsafe {
      let config: *mut AnyObject = msg_send![class!(SCStreamConfiguration), new];
      let _: () = msg_send![config, setWidth: width as usize];
      let _: () = msg_send![config, setHeight: height as usize];
      let _: () = msg_send![config, setPixelFormat: FORMAT_420V];
      // sRGB, and BT.601 for the YUV: what libwebrtc's capturer produced and
      // what a decoder assumes of a stream that does not say. Unset, both
      // follow the display, and a P3 screen's colours arrive shifted.
      let _: () = msg_send![config, setColorSpaceName: kCGColorSpaceSRGB];
      let _: () = msg_send![config, setColorMatrix: kCVImageBufferYCbCrMatrix_ITU_R_601_4];
      let _: () = msg_send![config, setShowsCursor: true];
      let interval = CMTime { value: 1, timescale: self.fps.max(1) as i32, flags: 1, epoch: 0 };
      let _: () = msg_send![config, setMinimumFrameInterval: interval];
      // Room for the encoder to fall a frame behind without the OS stalling.
      let _: () = msg_send![config, setQueueDepth: 5isize];
      if self.tap.is_some() {
        let _: () = msg_send![config, setCapturesAudio: true];
        let _: () = msg_send![config, setSampleRate: RATE as isize];
        let _: () = msg_send![config, setChannelCount: CHANNELS as isize];
        // Requirement 3: never the call's own incoming audio (row S-17).
        let _: () = msg_send![config, setExcludesCurrentProcessAudio: true];
      }
      config
    }
  }
}

fn fourcc(code: u32) -> String {
  code.to_be_bytes().iter().map(|b| *b as char).collect()
}

struct SinkIvars {
  shared: Arc<Shared>,
}

define_class!(
  // SAFETY: NSObject has no subclassing requirements, and the sink holds
  // nothing it must release at dealloc -- the Arc drops with the ivars.
  #[unsafe(super(NSObject))]
  #[name = "WherryScreenSink"]
  #[ivars = SinkIvars]
  struct ScreenSink;

  // Plain methods rather than protocol blocks, as the camera's sink is:
  // objc2 checks a protocol method against a protocol it can look up at
  // registration, and none of these three is registered with the runtime
  // (`objc_getProtocol` answers nil for SCStreamOutput, SCStreamDelegate and
  // SCContentSharingPickerObserver, checked 2026-12-19) -- so nothing can be
  // checking conformance either. They are called by selector.
  impl ScreenSink {
    // SCStreamOutput
    #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
    fn did_output(&self, _stream: *mut AnyObject, sample: *mut c_void, kind: isize) {
      let shared = &self.ivars().shared;
      if sample.is_null() {
        return;
      }
      // SAFETY: ScreenCaptureKit hands a valid sample buffer for the call.
      unsafe {
        match kind {
          OUTPUT_SCREEN => shared.on_video(sample),
          OUTPUT_AUDIO => {
            if let Some(tap) = &shared.tap {
              tap.push(sample);
            }
          }
          _ => {}
        }
      }
    }

    // SCStreamDelegate: the OS ended the stream -- the person pressed Stop
    // in the menu bar's sharing item, the shared window closed, or the grant
    // went. The share comes down the way a closed window ends one on
    // Windows: video.rs's `watch_share_target` reads `gone`.
    #[unsafe(method(stream:didStopWithError:))]
    fn did_stop(&self, _stream: *mut AnyObject, error: *mut AnyObject) {
      let shared = &self.ivars().shared;
      if shared.inner.lock().unwrap().stopped {
        return;
      }
      log::info!("voice: screen stream ended by the system: {}", describe(error));
      shared.gone.store(true, Ordering::Relaxed);
      shared.inner.lock().unwrap().first.take();
    }

    // SCContentSharingPickerObserver
    #[unsafe(method(contentSharingPicker:didCancelForStream:))]
    fn did_cancel(&self, _picker: *mut AnyObject, stream: *mut AnyObject) {
      let shared = &self.ivars().shared;
      let mut inner = shared.inner.lock().unwrap();
      // A cancel for a running stream is the person closing the sheet they
      // reopened to change it: the share goes on as it was.
      if !stream.is_null() || inner.stream.is_some() {
        return;
      }
      log::info!("voice: screen sheet cancelled");
      inner.first.take();
    }

    #[unsafe(method(contentSharingPicker:didUpdateWithFilter:forStream:))]
    fn did_update(&self, _picker: *mut AnyObject, filter: *mut AnyObject, stream: *mut AnyObject) {
      let shared = self.ivars().shared.clone();
      if filter.is_null() {
        return;
      }
      // Another stream's update is not ours (one share at a time, but the
      // sheet is the process's).
      let ours = shared.inner.lock().unwrap().stream;
      if !stream.is_null() && ours != Some(stream as usize) {
        return;
      }
      shared.on_filter(filter, self);
    }

    #[unsafe(method(contentSharingPickerStartDidFailWithError:))]
    fn did_fail(&self, error: *mut AnyObject) {
      log::warn!("voice: screen sheet failed: {}", describe(error));
      self.ivars().shared.inner.lock().unwrap().first.take();
    }
  }

  unsafe impl NSObjectProtocol for ScreenSink {}
);

/// A share in progress on our own stream: the sheet, then the stream it
/// chose. Raw retained pointers rather than `Retained<_>` for the reason the
/// camera gives: this lives in the call state behind a `Mutex` and is stopped
/// from whichever thread the command runs on.
pub struct Stream {
  shared: Arc<Shared>,
  sink: usize,
  stop: Arc<AtomicBool>,
  repeat: Option<JoinHandle<()>>,
}

// SAFETY: see the struct comment -- the Objective-C objects are only ever
// messaged, and the sheet's calls go to the main thread (`on_main`).
unsafe impl Send for Stream {}

/// The sink whose share has the sheet. A share stopped late (its call ended
/// with the sheet up) must not switch the sheet off under the next one.
static SHEET_OWNER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn picker() -> *mut AnyObject {
  // SAFETY: a class property on a class `available()` found.
  unsafe { msg_send![class!(SCContentSharingPicker), sharedPicker] }
}

impl Stream {
  /// Opens the OS sheet and returns at once; the stream starts when the
  /// person chooses. `first` gets the first frame's size, or is dropped if
  /// the sheet is cancelled or the stream cannot start. `audio` asks the
  /// stream for the chosen thing's sound too, minus our own.
  pub fn start(
    fps: u32,
    max_height: u32,
    audio: bool,
    slot: SourceSlot,
    frames: Arc<AtomicU64>,
    gone: Arc<AtomicBool>,
    first: Sender<(u32, u32)>,
  ) -> Result<Stream, VoiceError> {
    if !available() {
      return Err(VoiceError::new("screen_unsupported", "this Mac has no screen sharing sheet"));
    }
    let tap = audio.then(|| Arc::new(AudioTap::new()));
    let shared = Arc::new(Shared {
      inner: Mutex::new(Inner { stream: None, stopped: false, first: Some(first) }),
      slot,
      frames,
      gone,
      tap: tap.clone(),
      fps: fps.max(1),
      max_height,
      last: Mutex::new(None),
      announced: AtomicBool::new(false),
    });
    if let Some(tap) = tap {
      *CURRENT_TAP.lock().unwrap() = Some(tap);
    }
    let sink = ScreenSink::alloc().set_ivars(SinkIvars { shared: shared.clone() });
    // SAFETY: NSObject's designated initialiser.
    let sink: Retained<ScreenSink> = unsafe { msg_send![super(sink), init] };
    let sink = Retained::into_raw(sink) as usize;
    SHEET_OWNER.store(sink, Ordering::SeqCst);
    // Debug builds only: the main display without the sheet, so a share can be
    // read with nobody at the keyboard. A release build always asks.
    #[cfg(debug_assertions)]
    if std::env::var("WHERRY_DEV_SCREEN").as_deref() == Ok("display") {
      let chosen = shared.clone();
      let content_ready = RcBlock::new(move |content: *mut AnyObject, error: *mut AnyObject| {
        if content.is_null() {
          log::warn!("voice: dev share has no content to share: {}", describe(error));
          chosen.inner.lock().unwrap().first.take();
          return;
        }
        // SAFETY: ScreenCaptureKit's own objects on its own queue; the sink
        // is retained for the share's life. The filter is left to leak.
        unsafe {
          let displays: *mut AnyObject = msg_send![content, displays];
          let display: *mut AnyObject = msg_send![displays, firstObject];
          let none: *mut AnyObject = msg_send![class!(NSArray), array];
          let filter: *mut AnyObject = msg_send![class!(SCContentFilter), alloc];
          let filter: *mut AnyObject =
            msg_send![filter, initWithDisplay: display, excludingWindows: none];
          log::info!("voice: dev share of the main display, no sheet");
          chosen.on_filter(filter, &*(sink as *const ScreenSink));
        }
      });
      // SAFETY: a class method; the block is copied by the framework.
      unsafe {
        let _: () = msg_send![
          class!(SCShareableContent), getShareableContentWithCompletionHandler: &*content_ready
        ];
      }
    } else {
      Self::present_sheet(sink);
    }
    #[cfg(not(debug_assertions))]
    Self::present_sheet(sink);
    log::info!("voice: screen sheet opened{}", if audio { " (sound asked for)" } else { "" });

    // The still-picture repeat (`REPEAT_AFTER`).
    let stop = Arc::new(AtomicBool::new(false));
    let repeat = {
      let stop = stop.clone();
      let shared = shared.clone();
      std::thread::Builder::new()
        .name("wherry-screen-repeat".into())
        .spawn(move || {
          while !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
            let mut last = shared.last.lock().unwrap();
            if let Some((buffer, at)) = last.as_mut() {
              if at.elapsed() >= REPEAT_AFTER {
                shared.send(buffer);
                *at = Instant::now();
              }
            }
          }
        })
        .map_err(|e| VoiceError::new("screen_failed", e.to_string()))?
    };
    Ok(Stream { shared, sink, stop, repeat: Some(repeat) })
  }

  /// The OS sheet, for a sink to hear from.
  fn present_sheet(sink: usize) {
    on_main(move || {
      // SAFETY: the shared picker, a sink we retain for the share's life,
      // and the sheet's documented calls, on the main thread.
      unsafe {
        let picker = picker();
        let sink = sink as *mut ScreenSink;
        let _: () = msg_send![picker, addObserver: &*sink];
        let _: () = msg_send![picker, setActive: true];
        let _: () = msg_send![picker, present];
      }
    });
  }

  /// Stops the stream, leaves the sheet, and lets go of everything. Waits for
  /// the stream's own stop, so nothing arrives at the source after this.
  pub fn stop(mut self) {
    let stream = {
      let mut inner = self.shared.inner.lock().unwrap();
      inner.stopped = true;
      inner.first.take();
      inner.stream.take()
    };
    self.stop.store(true, Ordering::Relaxed);
    if let Some(repeat) = self.repeat.take() {
      let _ = repeat.join();
    }
    if let Some(stream) = stream {
      let stream = stream as *mut AnyObject;
      let (tx, rx) = std::sync::mpsc::channel::<()>();
      let done = RcBlock::new(move |_error: *mut AnyObject| {
        let _ = tx.send(());
      });
      // SAFETY: a stream we retain; the block is copied by the stream.
      unsafe {
        let _: () = msg_send![stream, stopCaptureWithCompletionHandler: &*done];
      }
      if rx.recv_timeout(Duration::from_secs(3)).is_err() {
        log::warn!("voice: screen stream did not confirm its stop");
      }
      // SAFETY: our +1 from `alloc`/`init`.
      unsafe {
        let _: () = msg_send![stream, release];
      }
    }
    let sink = self.sink;
    on_main(move || {
      // SAFETY: the shared picker and the sink we registered with it.
      unsafe {
        let picker = picker();
        let _: () = msg_send![picker, removeObserver: &*(sink as *mut ScreenSink)];
        if SHEET_OWNER.compare_exchange(sink, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
          let _: () = msg_send![picker, setActive: false];
        }
      }
    });
    // SAFETY: our reference from `start`; the stream has let go of its own.
    unsafe { drop(Retained::from_raw(self.sink as *mut ScreenSink)) };
    if let Some(tap) = &self.shared.tap {
      tap.disconnect();
      let mut current = CURRENT_TAP.lock().unwrap();
      if current.as_ref().is_some_and(|c| Arc::ptr_eq(c, tap)) {
        *current = None;
      }
    }
    *self.shared.last.lock().unwrap() = None;
    log::info!(
      "voice: screen stream stopped after {} frame(s)",
      self.shared.frames.load(Ordering::Relaxed)
    );
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use objc2::runtime::Bool;
  use objc2::{sel, ClassType};

  #[test]
  fn stream_size_fits_the_grant() {
    // A Retina display: points times scale, then the grant's height.
    assert_eq!(stream_size((1512.0, 982.0), 2.0, 1080), (1662, 1080));
    // Under the ceiling: as captured, even.
    assert_eq!(stream_size((801.0, 601.0), 1.0, 1080), (800, 600));
    // A nonsense scale is read as 1.
    assert_eq!(stream_size((640.0, 480.0), 0.0, 1080), (640, 480));
    // Never below 2x2.
    assert_eq!(stream_size((0.0, 0.0), 1.0, 1080), (2, 2));
  }

  #[test]
  fn planar_stereo_interleaves() {
    let left = [0.5f32, -0.5, 1.5];
    let right = [0.0f32, 1.0, -2.0];
    let mut out = Vec::new();
    append_stereo_i16(&mut out, &[&left, &right], 2, true);
    assert_eq!(out, vec![16384, 0, -16384, 32767, 32767, -32767]);
  }

  #[test]
  fn mono_goes_to_both_sides() {
    let mono = [0.25f32, -0.25];
    let mut out = Vec::new();
    append_stereo_i16(&mut out, &[&mono], 1, true);
    assert_eq!(out, vec![8192, 8192, -8192, -8192]);
    let mut out = Vec::new();
    append_stereo_i16(&mut out, &[&mono], 1, false);
    assert_eq!(out, vec![8192, 8192, -8192, -8192]);
  }

  #[test]
  fn interleaved_extra_channels_are_dropped() {
    let data = [0.5f32, 0.0, 0.9, -0.5, 0.0, 0.9];
    let mut out = Vec::new();
    append_stereo_i16(&mut out, &[&data], 3, false);
    assert_eq!(out, vec![16384, 0, -16384, 0]);
  }

  #[test]
  fn uneven_planes_stop_at_the_shorter() {
    let mut out = Vec::new();
    append_stereo_i16(&mut out, &[&[0.0, 0.0, 0.0], &[0.0]], 2, true);
    assert_eq!(out.len(), 2);
  }

  /// Every message this file sends, checked against the runtime's own
  /// method encodings without the grant, a sheet or a person. The shell's
  /// graph turns objc2's own call-time check off (wry), so this is the only
  /// place a mismatch is caught before it is undefined behaviour in a share.
  /// (The sink's own methods are called by the OS, not sent by us.)
  #[test]
  fn selectors_match_the_runtime() {
    if !available() {
      eprintln!("skipped: this Mac has no SCContentSharingPicker");
      return;
    }
    let config = AnyClass::get(c"SCStreamConfiguration").unwrap();
    // The control: a wrong type must fail here, or every pass below is
    // the check doing nothing.
    assert!(config.verify_sel::<(u32,), ()>(sel!(setWidth:)).is_err());
    config.verify_sel::<(usize,), ()>(sel!(setWidth:)).unwrap();
    config.verify_sel::<(usize,), ()>(sel!(setHeight:)).unwrap();
    config.verify_sel::<(u32,), ()>(sel!(setPixelFormat:)).unwrap();
    config.verify_sel::<(*const CFStringOpaque,), ()>(sel!(setColorSpaceName:)).unwrap();
    config.verify_sel::<(*const CFStringOpaque,), ()>(sel!(setColorMatrix:)).unwrap();
    // SAFETY: framework constants, only compared.
    assert!(unsafe { !kCGColorSpaceSRGB.is_null() && !kCVImageBufferYCbCrMatrix_ITU_R_601_4.is_null() });
    config.verify_sel::<(Bool,), ()>(sel!(setShowsCursor:)).unwrap();
    config.verify_sel::<(CMTime,), ()>(sel!(setMinimumFrameInterval:)).unwrap();
    config.verify_sel::<(isize,), ()>(sel!(setQueueDepth:)).unwrap();
    config.verify_sel::<(Bool,), ()>(sel!(setCapturesAudio:)).unwrap();
    config.verify_sel::<(isize,), ()>(sel!(setSampleRate:)).unwrap();
    config.verify_sel::<(isize,), ()>(sel!(setChannelCount:)).unwrap();
    config.verify_sel::<(Bool,), ()>(sel!(setExcludesCurrentProcessAudio:)).unwrap();

    let filter = AnyClass::get(c"SCContentFilter").unwrap();
    filter.verify_sel::<(), CGRect>(sel!(contentRect)).unwrap();
    filter.verify_sel::<(), f32>(sel!(pointPixelScale)).unwrap();

    type Done = &'static block2::Block<dyn Fn(*mut AnyObject)>;
    let stream = AnyClass::get(c"SCStream").unwrap();
    stream
      .verify_sel::<(*mut AnyObject, *mut AnyObject, *mut AnyObject), *mut AnyObject>(sel!(
        initWithFilter:configuration:delegate:
      ))
      .unwrap();
    stream
      .verify_sel::<(*mut AnyObject, isize, *mut AnyObject, &mut *mut AnyObject), Bool>(sel!(
        addStreamOutput:type:sampleHandlerQueue:error:
      ))
      .unwrap();
    stream.verify_sel::<(Done,), ()>(sel!(startCaptureWithCompletionHandler:)).unwrap();
    stream.verify_sel::<(Done,), ()>(sel!(stopCaptureWithCompletionHandler:)).unwrap();
    stream
      .verify_sel::<(*mut AnyObject, Done), ()>(sel!(updateContentFilter:completionHandler:))
      .unwrap();
    stream
      .verify_sel::<(*mut AnyObject, Done), ()>(sel!(updateConfiguration:completionHandler:))
      .unwrap();

    let picker = AnyClass::get(c"SCContentSharingPicker").unwrap();
    picker.metaclass().verify_sel::<(), *mut AnyObject>(sel!(sharedPicker)).unwrap();
    picker.verify_sel::<(*mut AnyObject,), ()>(sel!(addObserver:)).unwrap();
    picker.verify_sel::<(*mut AnyObject,), ()>(sel!(removeObserver:)).unwrap();
    picker.verify_sel::<(Bool,), ()>(sel!(setActive:)).unwrap();
    picker.verify_sel::<(), ()>(sel!(present)).unwrap();
  }

  /// The status key really is the symbol's value, and the sink class
  /// registers with every selector the OS will call.
  #[test]
  fn sink_answers_every_callback() {
    let class = ScreenSink::class();
    for name in [
      sel!(stream:didOutputSampleBuffer:ofType:),
      sel!(stream:didStopWithError:),
      sel!(contentSharingPicker:didCancelForStream:),
      sel!(contentSharingPicker:didUpdateWithFilter:forStream:),
      sel!(contentSharingPickerStartDidFailWithError:),
    ] {
      assert!(class.instance_method(name).is_some(), "{name} missing");
    }
    // SAFETY: reading a framework constant.
    assert!(!unsafe { SCStreamFrameInfoStatus }.is_null());
  }
}
