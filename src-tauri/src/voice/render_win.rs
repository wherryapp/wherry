// Path (b) on Windows: a native child window per video tile, over
// WebView2 (docs/prompts/archive/w3-native-render-windows.md, stage W3).
//
// The argument is `render.rs`'s and is not repeated here: carrying decoded
// frames *into* the page cost 2.4x the webview transport for the same 720p
// tile (docs/prompts/video-next-stages-handoff.md §2.4), and the page's
// half alone was over the bar. Here a frame never leaves the process --
// the SDK's decoder hands it to a `NativeVideoStream`, it is converted to
// BGRA once and blitted into a child `HWND` that the desktop window
// manager composites over the web view.
//
// The window hierarchy this stands on (wry 0.55 hosts WebView2 *windowed*,
// not through the composition controller):
//
//   tao top-level HWND          the window Tauri gives us
//   +- wry child HWND           (0,0), parent-sized, WS_CHILD
//   |  +- Chrome_WidgetWin_...  WebView2's own window
//   +- WherryVideoTile          one of these per tile, ordered HWND_TOP
//
// So page CSS pixel (0,0) is client pixel (0,0) of the tao window and the
// only transform is the scale factor -- no origin flip, unlike macOS.
//
// What it costs, and it is the same bargain AppKit drove: the tile sits
// **above everything the page draws**, so the page tells the shell two
// things per tile and the shell believes both -- the rect (clipped to the
// tile's scroller, so a tile half under the header stays half under it)
// and whether the surface it belongs to is *covered* (a Popover, the photo
// viewer, the incoming-call sheet). Those are decisions in `ui/back.ts`
// and the session; this file only hides and shows. A tile is also never a
// control, but **a click on one does not reach the page either**, and this
// window proc does not try to make it: it answered `HTTRANSPARENT` until
// 2026-09-11, which delivered no pass-through and cost a hit-test storm
// (see the `WM_NCHITTEST` note below). The page keeps its own chrome out
// of a tile's reported rect instead -- `rules.ts`'s `tilesDrawAbovePage`
// -- which is where the pin button and the tile's controls live.
//
// Threads: every `HWND` call goes through `run_on_main_thread`, because a
// window belongs to the thread that created it and the tao event-loop
// thread created all of these. The one exception is `InvalidateRect`,
// which is documented as callable from any thread (it posts), and which
// runs on the frame task -- a main-thread hop per frame at 30 fps times N
// tiles is exactly the tax path (a) paid. `UpdateWindow` is *not* an
// exception: it sends `WM_PAINT` synchronously and would deadlock against
// a main thread waiting on this tile's lock.
//
// Presenter: D3D11 through `ID3D11VideoProcessor` since stage W3.2
// (`render_win_d3d.rs`), because D-50 read this GDI path at 8.7x the
// webview engine on 2026-09-11 against a 1.5x bar. GDI (`StretchDIBits`
// from `WM_PAINT`) stays as the path for a machine whose driver cannot
// create a device, and behind `WHERRY_TILE_PRESENTER=gdi` for an A/B on
// one machine. The frame task decides once per binding, and `Shared::d3d`
// tells the paint which of the two owns the picture.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::StreamExt;
use livekit::webrtc::native::yuv_helper;
use livekit::webrtc::video_stream::native::NativeVideoStream;
use livekit::webrtc::video_track::RtcVideoTrack;
use tauri::{AppHandle, Manager};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
  BeginPaint, EndPaint, FillRect, GetStockObject, InvalidateRect, SetBrushOrgEx,
  SetStretchBltMode, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLACK_BRUSH,
  DIB_RGB_COLORS, HALFTONE, HBRUSH, PAINTSTRUCT, RGBQUAD, SRCCOPY,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
  AdjustWindowRectEx, CreateWindowExW, DefWindowProcW, DestroyWindow, EnumChildWindows,
  GetClassNameW, GetClientRect, GetParent, GetWindowLongPtrW, LoadCursorW, RegisterClassExW,
  SetWindowLongPtrW, SetWindowPos, ShowWindow, CW_USEDEFAULT, GWLP_USERDATA, GWL_STYLE, HWND_NOTOPMOST,
  HWND_TOP, HWND_TOPMOST, IDC_ARROW, MA_NOACTIVATE, MINMAXINFO, SIZE_MINIMIZED, SWP_FRAMECHANGED,
  SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_HIDE,
  SW_SHOWNA, SW_SHOWNOACTIVATE, WINDOW_EX_STYLE, WM_CLOSE, WM_DPICHANGED, WM_ERASEBKGND,
  WM_GETMINMAXINFO, WM_MOUSEACTIVATE, WM_PAINT, WM_SIZE, WNDCLASSEXW, WS_CHILD, WS_CLIPCHILDREN,
  WS_CLIPSIBLINGS, WS_EX_NOACTIVATE, WS_OVERLAPPEDWINDOW,
};
use windows_core::PCWSTR;

use super::VoiceError;

// The D3D11 presenter, in its own file so the window and the GDI path stay
// readable. Declared here rather than in mod.rs because nothing outside
// this file may reach it: which presenter draws is this file's decision.
#[path = "render_win_d3d.rs"]
mod d3d;

// -- a rect, as the page reports it -------------------------------------------

/// CSS pixels, origin top-left of the web view -- `getBoundingClientRect()`'s
/// frame. On Windows the wry child fills the tao window's client area, so
/// the only transform into client pixels is the scale factor; the rounding
/// is done here rather than in the page, because it is arithmetic about
/// this window.
#[derive(serde::Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct PageRect {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
}

// -- the window class ---------------------------------------------------------

/// The tile window class. Named rather than inlined because
/// `clip_siblings_of_tiles` has to recognise our own windows.
const TILE_CLASS: &str = "WherryVideoTile";

static CLASS_NAME: OnceLock<Vec<u16>> = OnceLock::new();
/// The registered atom, or 0 if the class already existed (which is
/// success -- a second tile in one process is the normal case).
static CLASS_ATOM: OnceLock<u16> = OnceLock::new();

fn class_name() -> PCWSTR {
  // The Vec lives in the static for the process, so the pointer is stable.
  PCWSTR(CLASS_NAME.get_or_init(|| format!("{TILE_CLASS}\0").encode_utf16().collect()).as_ptr())
}

/// Make every sibling of a tile clip around it.
///
/// **This is what makes the tile appear at all, and it was measured rather
/// than assumed** (stage W3.0, 2026-09-10). wry creates its WebView2 host
/// child with `WS_CHILD | WS_CLIPCHILDREN | WS_VISIBLE` and **no**
/// `WS_CLIPSIBLINGS`, so its painting is not clipped around siblings above
/// it in the z-order — it simply draws over them. A tile ordered
/// `HWND_TOP` was genuinely on top and genuinely painted (its own window
/// DC read magenta at every sample) and the page still won on screen.
/// Adding `WS_CLIPSIBLINGS` to that child is the whole fix; the four-way
/// isolation is in `docs/regression/desktop.md`, row D-44.
///
/// Applied to every direct child that is not one of ours, rather than to a
/// window found by class name, because the rule is about sibling z-order
/// and not about wry: anything that shares a parent with a tile has to
/// clip around it. `WS_CLIPCHILDREN` on the *top-level* window was
/// measured in the same run and makes no difference to visibility; it is
/// left to the flicker reading (R4) rather than set on spec.
fn clip_siblings_of_tiles(parent: HWND) {
  // SAFETY: main thread; read-modify-write of a style on windows owned by
  // this process, and a no-op where the bit is already set.
  unsafe {
    unsafe extern "system" fn each(child: HWND, parent: LPARAM) -> windows_core::BOOL {
      // `EnumChildWindows` walks every descendant; only a *sibling* of a
      // tile can paint over one, so the grandchildren are skipped.
      if GetParent(child).map(|p| p.0 as isize).unwrap_or(0) != parent.0 {
        return windows_core::BOOL(1);
      }
      let mut name = [0u16; 64];
      let n = GetClassNameW(child, &mut name) as usize;
      if String::from_utf16_lossy(&name[..n]) == TILE_CLASS {
        return windows_core::BOOL(1);
      }
      let style = GetWindowLongPtrW(child, GWL_STYLE);
      if style & WS_CLIPSIBLINGS.0 as isize != 0 {
        return windows_core::BOOL(1);
      }
      SetWindowLongPtrW(child, GWL_STYLE, style | WS_CLIPSIBLINGS.0 as isize);
      // The style takes effect on the next frame change, not on the write.
      let _ = SetWindowPos(
        child,
        None,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
      );
      log::info!("voice: tile — gave sibling {} WS_CLIPSIBLINGS", String::from_utf16_lossy(&name[..n]));
      windows_core::BOOL(1)
    }
    let _ = EnumChildWindows(Some(parent), Some(each), LPARAM(parent.0 as isize));
  }
}

fn ensure_class() -> u16 {
  *CLASS_ATOM.get_or_init(|| {
    // SAFETY: a plain class registration; every pointer is either null or
    // the static name above.
    unsafe {
      let instance: HINSTANCE = GetModuleHandleW(PCWSTR::null()).map(|h| HINSTANCE(h.0)).unwrap_or_default();
      let class = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: Some(wnd_proc),
        hInstance: instance,
        lpszClassName: class_name(),
        // Null: the paint covers the whole client area itself, and a
        // background brush is one more thing that can flash.
        hbrBackground: HBRUSH(std::ptr::null_mut()),
        ..Default::default()
      };
      RegisterClassExW(&class)
    }
  })
}

// -- what the window proc and the frame task share ---------------------------

/// One converted frame, top-down BGRA, stride = width * 4.
struct Frame {
  width: u32,
  height: u32,
  bgra: Vec<u8>,
}

/// Handed to the window through `GWLP_USERDATA` as a leaked `Arc`, and
/// reclaimed at `destroy`. Everything the paint needs and nothing else, so
/// `WndProc` needs no global table.
struct Shared {
  /// The latest converted frame, waiting for a paint.
  back: Mutex<Option<Frame>>,
  /// Where the picture goes *inside* the window, physical px:
  /// (x, y, width, height). Usually (0, 0, w, h) — the window *is* the
  /// tile — and offset only when the tile pokes out of its scroller, since
  /// the window is then the visible part and the picture starts above or
  /// left of it.
  video: Mutex<(i32, i32, i32, i32)>,
  /// A frame is in `back` that no paint has consumed yet. A second frame
  /// arriving on top of it is a real drop, and this is how it is counted.
  pending: AtomicBool,
  /// Frames blitted, shared with the `Tile` that owns this. Incremented by
  /// the paint rather than by the frame task, so it counts pictures that
  /// reached the screen. (The D3D11 path counts on a successful `Present`
  /// instead, which is the same quantity: the frame is the compositor's
  /// from then on, as macOS's is after `enqueueSampleBuffer:`.)
  frames: Arc<AtomicU64>,
  /// The window's size, physical px, written with `video` on the main
  /// thread. The D3D11 presenter sizes its swap chain to this from the
  /// frame task rather than asking the window, so the size it draws into
  /// is the one the letterbox was computed against.
  size: Mutex<(i32, i32)>,
  /// The D3D11 presenter for this window once a frame task has made one;
  /// `None` is the GDI path. Per window rather than per frame task so a
  /// rebind reuses the swap chain — DXGI allows one per `HWND`, and one
  /// created before an aborted task has dropped the last is refused.
  presenter: Mutex<Option<d3d::Presenter>>,
  /// The presenter has put a frame on this window, so `WM_PAINT` must only
  /// validate: a GDI fill over a flip-model swap chain is a black flash at
  /// best.
  d3d: AtomicBool,
}

impl Shared {
  fn new(frames: Arc<AtomicU64>) -> Shared {
    Shared {
      back: Mutex::new(None),
      video: Mutex::new((0, 0, 0, 0)),
      pending: AtomicBool::new(false),
      frames,
      size: Mutex::new((0, 0)),
      presenter: Mutex::new(None),
      d3d: AtomicBool::new(false),
    }
  }
}

/// `WHERRY_TILE_INPUT_LOG=1` (debug builds): report the mouse messages this
/// window actually receives.
///
/// Written 2026-09-11, after a click-wedge survived a `WM_MOUSEACTIVATE`
/// fix and then survived the theory behind it. A sampler reading both GUI
/// threads five times a second found nothing abnormal anywhere: the window
/// stayed foreground, stayed its thread's active window, kept focus, held
/// no capture. So the wedge is invisible to every standard input-state
/// query, and the open question is no longer *what state is wrong* but
/// **whether the click is dispatched to a window at all**.
///
/// This answers the cheap half of that before anyone reaches for a
/// low-level mouse hook. If this window logs `WM_LBUTTONDOWN` during a
/// wedge, the hit test is resolving to the tile and that is a different
/// defect entirely. If it logs nothing while the pointer is over it, the
/// tile is not receiving the click at all.
///
/// It answered both on its first run, 2026-09-11: no button message ever,
/// and a hit-test storm instead. Kept because it is how that was found and
/// how a recurrence would be recognised.
///
/// Off unless asked, because `WM_NCHITTEST` and `WM_MOUSEMOVE` arrive on
/// every pointer movement across the window.
#[cfg(debug_assertions)]
fn tile_input_log(msg: u32, lparam: LPARAM) {
  use windows::Win32::UI::WindowsAndMessaging::{
    WM_CAPTURECHANGED, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_NCHITTEST,
    WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_RBUTTONDOWN, WM_SETCURSOR,
  };
  static ON: OnceLock<bool> = OnceLock::new();
  if !*ON.get_or_init(|| std::env::var("WHERRY_TILE_INPUT_LOG").ok().as_deref() == Some("1")) {
    return;
  }
  // `lparam`'s two halves are the cursor position for the messages below:
  // screen coordinates for `WM_NCHITTEST` and the non-client buttons,
  // client coordinates for the rest. The messages whose `lparam` is *not*
  // a point are reported without one rather than printing nonsense.
  let x = (lparam.0 & 0xffff) as u16 as i16;
  let y = ((lparam.0 >> 16) & 0xffff) as u16 as i16;
  match msg {
    // These two arrive on every pointer movement, so they are counted and
    // sampled: the first few say the window is being hit-tested at all,
    // and one in five hundred after that says it never stopped.
    WM_NCHITTEST | WM_MOUSEMOVE | WM_SETCURSOR => {
      static N: AtomicU64 = AtomicU64::new(0);
      let n = N.fetch_add(1, Ordering::Relaxed);
      if n < 3 || n % 500 == 0 {
        // `WM_SETCURSOR` rides along because it is the other message the
        // system asks on a stationary pointer, so which of the two is
        // storming says who is asking. Its `lparam` is a hit-test code and
        // a message rather than a point, so ignore the coordinates on it.
        let name = match msg {
          WM_NCHITTEST => "WM_NCHITTEST",
          WM_MOUSEMOVE => "WM_MOUSEMOVE",
          _ => "WM_SETCURSOR",
        };
        log::info!("voice: tile input {name} #{n} at ({x},{y})");
      }
    }
    WM_LBUTTONDOWN => log::info!("voice: tile input WM_LBUTTONDOWN at ({x},{y})"),
    WM_LBUTTONUP => log::info!("voice: tile input WM_LBUTTONUP at ({x},{y})"),
    WM_RBUTTONDOWN => log::info!("voice: tile input WM_RBUTTONDOWN at ({x},{y})"),
    WM_NCLBUTTONDOWN => log::info!("voice: tile input WM_NCLBUTTONDOWN at ({x},{y})"),
    WM_NCLBUTTONUP => log::info!("voice: tile input WM_NCLBUTTONUP at ({x},{y})"),
    // `lparam` here is a hit-test code and a message, not a point.
    WM_MOUSEACTIVATE => log::info!("voice: tile input WM_MOUSEACTIVATE"),
    // `lparam` here is the window gaining capture, not a point.
    WM_CAPTURECHANGED => log::info!("voice: tile input WM_CAPTURECHANGED"),
    _ => {}
  }
}

/// Compiled out of a release build, so the call in `wnd_proc` costs
/// nothing there and the constants above stay out of the import list.
#[cfg(not(debug_assertions))]
fn tile_input_log(_msg: u32, _lparam: LPARAM) {}

/// The window proc. Four messages answered, one observer, and everything
/// else to the default. The observer is `tile_input_log`, off unless
/// `WHERRY_TILE_INPUT_LOG=1` and compiled out of a release build.
///
/// SAFETY: called by the window manager on the thread that created the
/// window. `GWLP_USERDATA` holds an `Arc<Shared>` pointer that outlives
/// every message, because `destroy` reclaims it only after `DestroyWindow`.
unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
  tile_input_log(msg, lparam);
  match msg {
    // Never erase: the paint below covers the whole client area, and an
    // erase is what makes a child flicker under a resizing parent.
    WM_ERASEBKGND => LRESULT(1),
    // **`WM_NCHITTEST` is deliberately not answered here.** It used to
    // return `HTTRANSPARENT`, to send a click on to the page underneath.
    // That never worked and it cost everything.
    //
    // Measured on Windows 2026-09-11, two runs of the same build over the
    // same five-second hover, differing only in this return value.
    // Answering `HTTRANSPARENT`: **254,000 `WM_NCHITTEST` in seven
    // seconds**, about 36,000 a second, and **not one message of any other
    // kind** -- no button, no activation, nothing. Letting
    // `DefWindowProcW` answer instead: **three messages total**, one hit
    // test, one `WM_SETCURSOR`, one `WM_MOUSEMOVE`. A click then produced
    // four clean `WM_LBUTTONDOWN`/`WM_LBUTTONUP` pairs each preceded by
    // `WM_MOUSEACTIVATE`, and **no wedge**.
    //
    // `HTTRANSPARENT` asks the system to keep searching beneath this
    // window rather than ending the hit test, and that search never
    // settled: the GUI thread drowned answering the same question tens of
    // thousands of times a second while no real input was dispatched to
    // anything. It is why the window looked dead while every state query
    // read normal -- foreground, active, focused, no capture -- and why it
    // still answered `WM_NULL` in milliseconds and kept painting, since a
    // sent message interleaves and a paint posts.
    //
    // The hover storm and the click wedge were one cause with two
    // symptoms, told apart only by whether the pointer also clicked.
    //
    // So the pass-through this was written for never existed: clicks
    // reached neither the tile nor the page. The page already keeps its
    // chrome outside a tile's rect because of that, which is the real fix
    // and is unaffected. Row D-45 records the swallow; its *cause* is now
    // this, not `HTTRANSPARENT` continuing on the same thread.
    // Refuse activation, because this window is created `WS_EX_NOACTIVATE`
    // and must never become active. Without this arm `DefWindowProcW`
    // answers `MA_ACTIVATE`, which asks the system to activate a window
    // that will refuse — the correct pairing for a non-activating window
    // is to say so here. `MA_NOACTIVATE` rather than
    // `MA_NOACTIVATEANDEAT`, so the click is not also swallowed.
    //
    // **This arm was written to cure the click-wedge, did not, and is now
    // load-bearing for an unrelated reason.** It shipped while
    // `WM_NCHITTEST` answered `HTTRANSPARENT`, under which this message
    // was never sent at all, so it sat dead and the wedge was untouched.
    // Once the hit test stopped being answered here the activation
    // question began arriving for real -- four times in one click log --
    // and this is what keeps a picture from stealing activation.
    //
    // Not in a pop-out: its picture is its whole client area, so refusing
    // there left a window behind others that only its title bar could raise.
    // The default asks the parent, which activates.
    WM_MOUSEACTIVATE if in_popout(hwnd) => DefWindowProcW(hwnd, msg, wparam, lparam),
    WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
    WM_PAINT => {
      let shared = GetWindowLongPtrW(hwnd, GWLP_USERDATA);
      let mut ps = PAINTSTRUCT::default();
      let hdc = BeginPaint(hwnd, &mut ps);
      if shared != 0 && (*(shared as *const Shared)).d3d.load(Ordering::Relaxed) {
        // The swap chain owns the picture; this paint only validates.
        let _ = EndPaint(hwnd, &ps);
        return LRESULT(0);
      }
      let mut client = RECT::default();
      let _ = GetClientRect(hwnd, &mut client);
      let black = HBRUSH(GetStockObject(BLACK_BRUSH).0);
      FillRect(hdc, &client, black);
      if shared != 0 {
        let shared = &*(shared as *const Shared);
        let mut blitted = false;
        let (vx, vy, vw, vh) = *shared.video.lock().unwrap();
        if let Some(frame) = shared.back.lock().unwrap().as_ref() {
          if vw > 0 && vh > 0 && frame.width > 0 && frame.height > 0 {
            // Aspect fit, letterboxed -- the `AVLayerVideoGravityResizeAspect`
            // equivalent. The bars are already black from the fill above.
            let fw = frame.width as f64;
            let fh = frame.height as f64;
            let scale = (vw as f64 / fw).min(vh as f64 / fh);
            let dw = (fw * scale).round().max(1.0) as i32;
            let dh = (fh * scale).round().max(1.0) as i32;
            let dx = vx + (vw - dw) / 2;
            let dy = vy + (vh - dh) / 2;
            // HALFTONE is the good downscale; COLORONCOLOR is the cheap one
            // and the single-identifier lever if D-50 reads over the bar.
            SetStretchBltMode(hdc, HALFTONE);
            let _ = SetBrushOrgEx(hdc, 0, 0, None);
            let info = bitmap_info(frame.width, frame.height);
            blitted = StretchDIBits(
              hdc,
              dx,
              dy,
              dw,
              dh,
              0,
              0,
              frame.width as i32,
              frame.height as i32,
              Some(frame.bgra.as_ptr() as *const c_void),
              &info,
              DIB_RGB_COLORS,
              SRCCOPY,
            ) > 0;
          }
        }
        // `frames` is counted **here**, not on the frame task, and only when
        // a blit really ran and consumed a frame no paint had taken yet. It
        // then means what macOS's does -- pictures that reached the screen,
        // disjoint from `dropped` -- so `native_summary`'s `drawn` and rows
        // D-30/D-47 read the same quantity on both platforms. Counting on
        // the task instead would report 30/s while the screen held one
        // frozen picture, which is the failure the number exists to catch.
        if blitted && shared.pending.swap(false, Ordering::Relaxed) {
          shared.frames.fetch_add(1, Ordering::Relaxed);
        }
      }
      let _ = EndPaint(hwnd, &ps);
      LRESULT(0)
    }
    _ => DefWindowProcW(hwnd, msg, wparam, lparam),
  }
}

/// Top-down 32-bit BGRA: a negative height is how `BI_RGB` is told the
/// first row in memory is the top row, which is the order libyuv writes.
fn bitmap_info(width: u32, height: u32) -> BITMAPINFO {
  BITMAPINFO {
    bmiHeader: BITMAPINFOHEADER {
      biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
      biWidth: width as i32,
      biHeight: -(height as i32),
      biPlanes: 1,
      biBitCount: 32,
      biCompression: BI_RGB.0,
      ..Default::default()
    },
    bmiColors: [RGBQUAD::default(); 1],
  }
}

// -- a tile ------------------------------------------------------------------

/// The child window, as a raw handle: created and mutated on the main
/// thread only, invalidated from the frame task. `usize` rather than
/// `HWND` because the closures that carry it must be `Send`.
struct Views {
  hwnd: usize,
  /// The leaked `Arc<Shared>` given to the window, reclaimed at destroy.
  shared_ptr: usize,
}

pub struct Tile {
  views: Arc<Mutex<Option<Views>>>,
  shared: Arc<Shared>,
  /// The top-level window a pop-out tile fills, `None` for a tile on the
  /// page (call-layout-plan.md stage 5).
  popout: Option<Arc<Mutex<Option<Popout>>>>,
  alive: Arc<AtomicBool>,
  /// The two reasons a tile is hidden, kept apart so one cannot undo the
  /// other: the page said it is off screen, or its surface is covered.
  visible: Arc<AtomicBool>,
  covered: Arc<AtomicBool>,
  /// Bound to a track and drawing. Off while the track is unsubscribed, so
  /// the page's placeholder shows through where a stale frame would sit.
  bound: Arc<AtomicBool>,
  pub frames: Arc<AtomicU64>,
  /// Frames that arrived on top of one no paint had taken yet, plus any
  /// the conversion could not use.
  pub dropped: Arc<AtomicU64>,
  /// Frames not converted because nothing would have shown them: the tile
  /// was off screen, or its surface covered. A hidden tile costs a decode
  /// (the SDK's, unavoidable while subscribed) and nothing more.
  pub skipped: Arc<AtomicU64>,
  /// Rect reports received, for the log's first few.
  pub placements: Arc<AtomicU64>,
  task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
  app: AppHandle,
}

/// The three reasons a tile is hidden, kept apart so one cannot undo
/// another: the page said it is off screen (or its visible area is empty),
/// its surface is covered, or it is bound to nothing. Free-standing so
/// both `set_rect` and `apply_hidden` can evaluate it on the thread that
/// acts on the answer rather than on the thread that asked.
fn hidden_from(visible: &AtomicBool, covered: &AtomicBool, bound: &AtomicBool) -> bool {
  !visible.load(Ordering::Relaxed) || covered.load(Ordering::Relaxed) || !bound.load(Ordering::Relaxed)
}

fn window_of(app: &AppHandle) -> Result<tauri::WebviewWindow, VoiceError> {
  app
    .get_webview_window("main")
    .or_else(|| app.webview_windows().into_values().next())
    .ok_or_else(|| VoiceError::new("no_window", "no window"))
}

/// Creates a tile's child window under `parent`, ordered on top and hidden,
/// with `shared` behind its `GWLP_USERDATA`. Main thread: on the thread that
/// owns `parent`, and the window created is owned by the tile until
/// `destroy`.
unsafe fn make_tile_window(parent: HWND, shared: Arc<Shared>) -> Result<Views, String> {
  let atom = ensure_class();
  // Before the first tile and cheap after it: a sibling without
  // WS_CLIPSIBLINGS paints straight over us (see the fn's note).
  clip_siblings_of_tiles(parent);
  let instance: HINSTANCE = GetModuleHandleW(PCWSTR::null()).map(|h| HINSTANCE(h.0)).unwrap_or_default();
  // `WS_EX_NOACTIVATE` so a click that somehow does reach the tile never
  // takes focus off the page. No `WS_VISIBLE`: the first `set_rect` shows
  // it, and a window shown before it has been placed flashes at (0,0).
  let created = CreateWindowExW(
    WS_EX_NOACTIVATE,
    class_name(),
    PCWSTR::null(),
    WS_CHILD | WS_CLIPSIBLINGS,
    0,
    0,
    0,
    0,
    Some(parent),
    None,
    Some(instance),
    None,
  );
  let hwnd = match created {
    Ok(hwnd) if !hwnd.0.is_null() => hwnd,
    Ok(_) => return Err("CreateWindowExW returned null".into()),
    Err(e) => return Err(format!("CreateWindowExW failed (class atom {atom}): {e}")),
  };
  // The window proc reads this; `destroy` reclaims it after the window is
  // gone.
  let shared_ptr = Arc::into_raw(shared) as usize;
  SetWindowLongPtrW(hwnd, GWLP_USERDATA, shared_ptr as isize);
  let _ = SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
  Ok(Views { hwnd: hwnd.0 as usize, shared_ptr })
}

impl Tile {
  /// Creates the child window on the main thread, hidden, bound to nothing.
  pub fn create(app: &AppHandle) -> Result<Tile, VoiceError> {
    let window = window_of(app)?;
    let parent = window
      .hwnd()
      .map_err(|e| VoiceError::new("no_window", e.to_string()))?
      .0 as usize;
    let frames = Arc::new(AtomicU64::new(0));
    let shared = Arc::new(Shared::new(frames.clone()));
    let views: Arc<Mutex<Option<Views>>> = Arc::new(Mutex::new(None));
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let slot = views.clone();
    let for_window = shared.clone();
    window
      .run_on_main_thread(move || {
        // SAFETY: on the thread that owns the parent window.
        let made = unsafe { make_tile_window(HWND(parent as *mut c_void), for_window) };
        match made {
          Ok(views) => {
            *slot.lock().unwrap() = Some(views);
            let _ = tx.send(Ok(()));
          }
          Err(message) => {
            let _ = tx.send(Err(message));
          }
        }
      })
      .map_err(|e| VoiceError::new("main_thread", e.to_string()))?;
    match rx.recv_timeout(std::time::Duration::from_secs(3)) {
      Ok(Ok(())) => {}
      Ok(Err(message)) => return Err(VoiceError::new("tile_failed", message)),
      Err(_) => return Err(VoiceError::new("tile_failed", "the main thread did not answer")),
    }
    Ok(Tile::around(views, shared, frames, None, app))
  }

  /// A tile in a top-level window of its own (call-layout-plan.md stage 5):
  /// titled, resizable, no webview in it, the tile a child filling its
  /// client area. Answers the tile and the client height in device pixels,
  /// the first reading of what `sink` reports on every resize.
  ///
  /// The window is the tile's: `destroy` destroys it, so every path that
  /// ends a tile ends its window. The person closing it only hides it and
  /// is reported through `sink`; the destroy is the caller's.
  pub fn create_popout(app: &AppHandle, spec: PopoutSpec, sink: PopoutSink) -> Result<(Tile, f64), VoiceError> {
    let window = window_of(app)?;
    let scale = window.scale_factor().unwrap_or(1.0);
    let frames = Arc::new(AtomicU64::new(0));
    let shared = Arc::new(Shared::new(frames.clone()));
    let views: Arc<Mutex<Option<Views>>> = Arc::new(Mutex::new(None));
    let popout: Arc<Mutex<Option<Popout>>> = Arc::new(Mutex::new(None));
    let (tx, rx) = std::sync::mpsc::channel::<Result<f64, String>>();
    let slot = views.clone();
    let popout_slot = popout.clone();
    let for_window = shared.clone();
    window
      .run_on_main_thread(move || {
        // SAFETY: on the tao event-loop thread, which then owns both
        // windows; both leaked pointers are reclaimed by `destroy`.
        unsafe {
          let frame = match make_popout_window(&spec, scale, sink, for_window.clone()) {
            Ok(frame) => frame,
            Err(message) => {
              let _ = tx.send(Err(message));
              return;
            }
          };
          let views = match make_tile_window(HWND(frame.hwnd as *mut c_void), for_window) {
            Ok(views) => views,
            Err(message) => {
              drop(PopoutGuard(frame));
              let _ = tx.send(Err(message));
              return;
            }
          };
          let state = &*(frame.state as *const PopoutState);
          state.tile.store(views.hwnd, Ordering::Relaxed);
          *slot.lock().unwrap() = Some(views);
          let hwnd = HWND(frame.hwnd as *mut c_void);
          let height = fit_popout(hwnd, state);
          *popout_slot.lock().unwrap() = Some(frame);
          // Shown without taking activation from the page the person
          // clicked in.
          let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
          let _ = tx.send(Ok(height as f64));
        }
      })
      .map_err(|e| VoiceError::new("main_thread", e.to_string()))?;
    let height = match rx.recv_timeout(std::time::Duration::from_secs(3)) {
      Ok(Ok(height)) => height,
      Ok(Err(message)) => return Err(VoiceError::new("tile_failed", message)),
      Err(_) => return Err(VoiceError::new("tile_failed", "the main thread did not answer")),
    };
    #[cfg(debug_assertions)]
    dev_drive_popout(app, popout.clone());
    let tile = Tile::around(views, shared, frames, Some(popout), app);
    // The window is the tile's whole surface and nothing of the page's can
    // cover it, so it is on screen from the start.
    tile.visible.store(true, Ordering::Relaxed);
    tile.apply_hidden();
    Ok((tile, height))
  }

  fn around(
    views: Arc<Mutex<Option<Views>>>,
    shared: Arc<Shared>,
    frames: Arc<AtomicU64>,
    popout: Option<Arc<Mutex<Option<Popout>>>>,
    app: &AppHandle,
  ) -> Tile {
    Tile {
      views,
      shared,
      popout,
      alive: Arc::new(AtomicBool::new(true)),
      visible: Arc::new(AtomicBool::new(false)),
      covered: Arc::new(AtomicBool::new(false)),
      bound: Arc::new(AtomicBool::new(false)),
      frames,
      dropped: Arc::new(AtomicU64::new(0)),
      skipped: Arc::new(AtomicU64::new(0)),
      placements: Arc::new(AtomicU64::new(0)),
      task: Mutex::new(None),
      app: app.clone(),
    }
  }

  /// A pop-out's *Keep on top*; nothing for a tile on the page.
  pub fn set_on_top(&self, on_top: bool) {
    let Some(popout) = self.popout.clone() else { return };
    let _ = self.app.run_on_main_thread(move || {
      if let Some(popout) = popout.lock().unwrap().as_ref() {
        // SAFETY: main thread, our own window.
        unsafe { apply_on_top(HWND(popout.hwnd as *mut c_void), on_top) };
      }
    });
  }

  pub fn is_bound(&self) -> bool {
    self.bound.load(Ordering::Relaxed)
  }

  /// Starts drawing `track`'s frames. A tile already bound is rebound: the
  /// old task ends when its stream is dropped.
  pub fn bind(&self, track: RtcVideoTrack) {
    self.unbind();
    self.bound.store(true, Ordering::Relaxed);
    self.apply_hidden();
    let views = self.views.clone();
    let shared = self.shared.clone();
    let alive = self.alive.clone();
    let bound = self.bound.clone();
    let visible = self.visible.clone();
    let covered = self.covered.clone();
    let frames = self.frames.clone();
    let dropped = self.dropped.clone();
    let skipped = self.skipped.clone();
    let task = tauri::async_runtime::spawn(async move {
      let mut stream = NativeVideoStream::new(track);
      // Scratch NV12, reused across frames of the same size. The SDK
      // exposes no I420->BGRA in one pass (`VideoBuffer::to_argb` is
      // sealed and `yuv_helper` has no `i420_to_argb`), so NV12 is the
      // intermediate -- which is also the format a hardware decoder
      // already hands us, in which case the first pass is skipped.
      let mut nv12: Vec<u8> = Vec::new();
      let mut offered = 0u64;
      let mut logged_kind = false;
      let mut logged_render = false;
      let mut logged_rotation = false;
      // Which presenter, decided once per binding: D3D11 unless the knob
      // says GDI, and GDI after the first failure to create or present,
      // with one warning line. The device itself is asked once per
      // process (`d3d::gpu`), so a machine without one pays a cached
      // answer per bind and nothing per frame.
      let driver = d3d::driver();
      let mut presenter_off = driver.is_none();
      while let Some(frame) = stream.next().await {
        if !alive.load(Ordering::Relaxed) {
          break;
        }
        if !visible.load(Ordering::Relaxed) || covered.load(Ordering::Relaxed) {
          skipped.fetch_add(1, Ordering::Relaxed);
          continue;
        }
        if !logged_kind {
          logged_kind = true;
          log::info!("voice: tile frames arrive as {:?}", frame.buffer.buffer_type());
        }
        if !logged_rotation && frame.rotation != livekit::webrtc::video_frame::VideoRotation::VideoRotation0 {
          logged_rotation = true;
          // Ignored in W3.1 on purpose: desktop cameras do not rotate, and
          // a rotated tile is regression row D-53, not a feature yet.
          log::info!("voice: tile frame rotation {:?} ignored", frame.rotation);
        }
        let hwnd = match views.lock().unwrap().as_ref() {
          Some(views) => views.hwnd,
          None => break,
        };
        let (width, height) = (frame.buffer.width(), frame.buffer.height());
        if width == 0 || height == 0 {
          continue;
        }
        if let (false, Some(driver)) = (presenter_off, driver) {
          let size = *shared.size.lock().unwrap();
          let video = *shared.video.lock().unwrap();
          let mut slot = shared.presenter.lock().unwrap();
          if slot.is_none() {
            match d3d::Presenter::new(hwnd, size, driver) {
              Ok(presenter) => *slot = Some(presenter),
              Err(why) => {
                log::warn!("voice: tile presenter falling back to GDI: {why}");
                presenter_off = true;
              }
            }
          }
          if let Some(presenter) = slot.as_mut() {
            match presenter.present(&frame.buffer, width, height, size, video) {
              Ok(drawn) => {
                if drawn {
                  shared.d3d.store(true, Ordering::Relaxed);
                  frames.fetch_add(1, Ordering::Relaxed);
                  offered += 1;
                  if !logged_render {
                    logged_render = true;
                    log::info!("voice: tile rendering {width}x{height} natively via d3d11");
                  }
                }
                continue;
              }
              Err(why) => {
                // A device lost mid-call (a driver reset, a remote session
                // taking the display) lands here; the frame falls through
                // to GDI and so does every later one on this window.
                log::warn!("voice: tile presenter failed, GDI from here: {why}");
                *slot = None;
                shared.d3d.store(false, Ordering::Relaxed);
                presenter_off = true;
              }
            }
          }
        }
        let stride = width as usize * 4;
        let mut bgra = vec![0u8; stride * height as usize];
        let converted = convert(&frame.buffer, width, height, &mut nv12, &mut bgra, stride as u32);
        if !converted {
          dropped.fetch_add(1, Ordering::Relaxed);
          continue;
        }
        // A frame landing on one no paint has taken is a real drop; the
        // newer picture is the right one to keep.
        if shared.pending.swap(true, Ordering::Relaxed) {
          dropped.fetch_add(1, Ordering::Relaxed);
        }
        *shared.back.lock().unwrap() = Some(Frame { width, height, bgra });
        offered += 1;
        // SAFETY: documented as callable from any thread -- it posts to
        // the owning thread rather than sending.
        unsafe {
          let _ = InvalidateRect(Some(HWND(hwnd as *mut c_void)), None, false);
        }
        // The picture is on screen when a *blit* has happened, which only
        // the paint knows -- the macOS twin reads the layer's own status
        // for the same reason.
        if !logged_render && frames.load(Ordering::Relaxed) > 0 {
          logged_render = true;
          log::info!("voice: tile rendering {width}x{height} natively via gdi");
        }
        if offered == 300 && !logged_render {
          log::warn!("voice: tile has offered {offered} frame(s) and none has been drawn; the window is not being served");
        }
      }
      bound.store(false, Ordering::Relaxed);
      log::debug!(
        "voice: tile frame task ended after {} offered, {} drawn",
        offered,
        frames.load(Ordering::Relaxed)
      );
    });
    let previous = self.task.lock().unwrap().replace(task);
    if let Some(previous) = previous {
      previous.abort();
    }
  }

  /// Stops drawing; the window hides so the page's placeholder shows.
  pub fn unbind(&self) {
    if let Some(task) = self.task.lock().unwrap().take() {
      task.abort();
    }
    self.bound.store(false, Ordering::Relaxed);
    self.apply_hidden();
  }

  /// The page's report: where the tile is (`frame`), what it is clipped to
  /// (`clip`, its scroller), and whether it is on screen at all.
  ///
  /// **The window is `frame` ∩ `clip`, not `clip`** — the visible part of
  /// this one tile. macOS can afford a clip-sized container because an
  /// `NSView` is transparent where nothing is drawn; an `HWND` is not, so a
  /// window the size of the scroller would paint its letterbox black over
  /// every other tile in the grid, and every tile would be placed at the
  /// same rect and `HWND_TOP` with only the last one visible. The
  /// intersection gives the same clipping — a tile half under the header
  /// stays half under it, because the window simply ends there — and each
  /// tile occupies only its own area.
  pub fn set_rect(&self, clip: PageRect, frame: PageRect, visible: bool) {
    // A pop-out fills its own window (`fit_popout`); the page has no rect
    // for it.
    if self.popout.is_some() {
      return;
    }
    // The physical rects are computed here rather than in the closure so
    // "is there anything to show?" is part of `visible`, and so a hidden
    // window is still *placed* (a show would otherwise flash it at its old
    // rect for one frame).
    let scale = window_of(&self.app).ok().and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
    // Round the tile's own edges rather than an offset from the clip, so
    // the picture lands on the same physical pixel as the page's
    // placeholder whatever the clip's fractional origin is.
    let fx = (frame.x * scale).round() as i32;
    let fy = (frame.y * scale).round() as i32;
    let fw = (frame.width.max(0.0) * scale).round() as i32;
    let fh = (frame.height.max(0.0) * scale).round() as i32;
    // The clip rounds outward: a tile never loses a row to rounding and
    // then shows a line of page through the gap.
    let cx0 = (clip.x * scale).floor() as i32;
    let cy0 = (clip.y * scale).floor() as i32;
    let cx1 = ((clip.x + clip.width.max(0.0)) * scale).ceil() as i32;
    let cy1 = ((clip.y + clip.height.max(0.0)) * scale).ceil() as i32;
    let left = fx.max(cx0);
    let top = fy.max(cy0);
    let width = (fx + fw).min(cx1) - left;
    let height = (fy + fh).min(cy1) - top;
    let empty = width <= 0 || height <= 0;
    // A tile scrolled entirely out of its scroller is off screen as surely
    // as one the page called invisible, and folding it in here is what
    // keeps `hidden()` the only place three reasons are combined.
    self.visible.store(visible && !empty, Ordering::Relaxed);
    let views = self.views.clone();
    let shared = self.shared.clone();
    let (vis, cov, bound) = (self.visible.clone(), self.covered.clone(), self.bound.clone());
    let _ = self.app.run_on_main_thread(move || {
      let Some(hwnd) = views.lock().unwrap().as_ref().map(|v| v.hwnd) else {
        return;
      };
      // The picture's origin relative to the window: zero unless the tile
      // pokes out of its scroller, in which case it starts off the window.
      *shared.video.lock().unwrap() = (fx - left, fy - top, fw, fh);
      *shared.size.lock().unwrap() = (width.max(0), height.max(0));
      // Read the three reasons *here*, not on the calling thread: a hide
      // decided on the main thread can otherwise be overwritten by an
      // older show a tokio worker queued before it.
      let hidden = hidden_from(&vis, &cov, &bound);
      // SAFETY: on the thread that created the window.
      unsafe {
        let hwnd = HWND(hwnd as *mut c_void);
        // `HWND_TOP` on every placement is the cheap insurance against
        // WebView2 re-asserting its own child on focus or resize, and the
        // page reports a rect on resize and scroll anyway.
        let show = if hidden { SWP_HIDEWINDOW } else { SWP_SHOWWINDOW };
        let _ = SetWindowPos(
          hwnd,
          Some(HWND_TOP),
          left,
          top,
          width.max(0),
          height.max(0),
          SWP_NOACTIVATE | show,
        );
        let _ = InvalidateRect(Some(hwnd), None, false);
      }
    });
  }

  pub fn set_covered(&self, covered: bool) {
    self.covered.store(covered, Ordering::Relaxed);
    self.apply_hidden();
  }

  fn apply_hidden(&self) {
    let views = self.views.clone();
    let (vis, cov, bound) = (self.visible.clone(), self.covered.clone(), self.bound.clone());
    let _ = self.app.run_on_main_thread(move || {
      let Some(hwnd) = views.lock().unwrap().as_ref().map(|v| v.hwnd) else {
        return;
      };
      // Decided on the thread that will act on it. `run_on_main_thread`
      // runs inline from the main thread and *posts* from a tokio worker,
      // so a snapshot taken by the caller can be applied out of order --
      // a worker's stale "show" landing after the main thread's "hide"
      // would leave a tile over the Popover that hid it.
      let hidden = hidden_from(&vis, &cov, &bound);
      // SAFETY: on the thread that created the window.
      unsafe {
        let hwnd = HWND(hwnd as *mut c_void);
        if !hidden {
          // Re-assert the z-order on the way back up: a show is the only
          // path that does not go through `set_rect`, and the page sends
          // no fresh rect when a Popover merely opens and closes.
          let _ =
            SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
        let _ = ShowWindow(hwnd, if hidden { SW_HIDE } else { SW_SHOWNA });
      }
    });
  }

  /// Tears the window down on the main thread and ends the frame task.
  pub fn destroy(self) {
    self.alive.store(false, Ordering::Relaxed);
    if let Some(task) = self.task.lock().unwrap().take() {
      task.abort();
    }
    let views = self.views.clone();
    let shared = self.shared.clone();
    let popout = self.popout.clone().and_then(|p| p.lock().unwrap().take());
    let _ = self.app.run_on_main_thread(move || {
      // The pop-out's frame window is destroyed when this guard drops, at
      // the end of the closure: after the tile inside it.
      let _frame = popout.map(PopoutGuard);
      let Some(views) = views.lock().unwrap().take() else {
        return;
      };
      // The swap chain goes before its window. The frame task was aborted
      // above, so the lock is at most one in-flight present away.
      drop(shared.presenter.lock().unwrap().take());
      // SAFETY: destroyed by the thread that created it, which is the only
      // thread that can. The shared pointer is reclaimed *after* the
      // window is gone, so no window proc can be running against it.
      unsafe {
        let hwnd = HWND(views.hwnd as *mut c_void);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        let _ = DestroyWindow(hwnd);
        drop(Arc::from_raw(views.shared_ptr as *const Shared));
      }
    });
  }
}

/// I420 or NV12 in, top-down BGRA out. `false` means the frame could not
/// be used, which the caller counts as dropped.
///
/// libyuv names by register order and GDI by memory order, so libyuv's
/// "ARGB" *is* BGRA in memory on a little-endian machine, which is exactly
/// what a 32-bit `BI_RGB` bitmap expects. If faces come out blue, the
/// answer is `nv12_to_abgr` -- one identifier, and not the bitmap header.
// -- a pop-out window (call-layout-plan.md stage 5) ---------------------------

/// What the page asked the window to be. Sizes are CSS pixels.
pub struct PopoutSpec {
  pub title: String,
  pub on_top: bool,
  pub width: f64,
  pub height: f64,
}

/// What a pop-out window tells its owner. `height` is the client height in
/// **device** pixels, which is what the page's layer decision reads
/// (`tile-size.ts`).
#[derive(Clone, Copy, Debug)]
pub enum PopoutEvent {
  Resized { height: f64 },
  Closed,
}

pub type PopoutSink = Arc<dyn Fn(PopoutEvent) + Send + Sync>;

/// The frame window and its state, as raw values: created, used and
/// destroyed on the tao event-loop thread only.
struct Popout {
  hwnd: usize,
  /// A leaked `Box<PopoutState>`, behind the frame window's
  /// `GWLP_USERDATA`; reclaimed by `PopoutGuard`.
  state: usize,
}

/// Destroys the frame window and reclaims its state. Made and dropped on
/// the main thread only, which is why `Popout` itself has no `Drop`: one
/// dropped anywhere else leaks rather than destroying from the wrong thread.
struct PopoutGuard(Popout);

impl Drop for PopoutGuard {
  fn drop(&mut self) {
    // SAFETY: main thread (see the type's note). The state is reclaimed
    // after the window is gone, so no window proc can be reading it.
    unsafe {
      let hwnd = HWND(self.0.hwnd as *mut c_void);
      SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
      let _ = DestroyWindow(hwnd);
      drop(Box::from_raw(self.0.state as *mut PopoutState));
    }
  }
}

/// What the frame window's proc needs: the tile inside it, to keep it
/// filling the client area, and the sink.
struct PopoutState {
  /// The tile's `HWND`, 0 until it exists.
  tile: std::sync::atomic::AtomicUsize,
  shared: Arc<Shared>,
  sink: PopoutSink,
  /// `Closed` is reported once, however many `WM_CLOSE`s arrive before the
  /// owner destroys the window.
  closed: AtomicBool,
}

/// Whether a tile's parent is a pop-out's frame rather than the app window.
unsafe fn in_popout(tile: HWND) -> bool {
  let Ok(parent) = GetParent(tile) else { return false };
  let mut name = [0u16; 64];
  let len = GetClassNameW(parent, &mut name).max(0) as usize;
  String::from_utf16_lossy(&name[..len]) == POPOUT_CLASS
}

const POPOUT_CLASS: &str = "WherryVideoPopout";
static POPOUT_CLASS_NAME: OnceLock<Vec<u16>> = OnceLock::new();
static POPOUT_CLASS_ATOM: OnceLock<u16> = OnceLock::new();

fn popout_class_name() -> PCWSTR {
  PCWSTR(POPOUT_CLASS_NAME.get_or_init(|| format!("{POPOUT_CLASS}\0").encode_utf16().collect()).as_ptr())
}

fn ensure_popout_class() -> u16 {
  *POPOUT_CLASS_ATOM.get_or_init(|| {
    // SAFETY: a plain class registration, as `ensure_class`.
    unsafe {
      let instance: HINSTANCE = GetModuleHandleW(PCWSTR::null()).map(|h| HINSTANCE(h.0)).unwrap_or_default();
      let class = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: Some(popout_proc),
        hInstance: instance,
        lpszClassName: popout_class_name(),
        // Black behind the picture: what shows while the track is away and
        // the tile hides.
        hbrBackground: HBRUSH(GetStockObject(BLACK_BRUSH).0),
        hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
        ..Default::default()
      };
      RegisterClassExW(&class)
    }
  })
}

/// The smallest client area the frame can be dragged to, CSS pixels.
const POPOUT_MIN: (f64, f64) = (160.0, 90.0);

/// The frame window, not yet shown, with its state behind `GWLP_USERDATA`.
/// Main thread.
unsafe fn make_popout_window(
  spec: &PopoutSpec,
  scale: f64,
  sink: PopoutSink,
  shared: Arc<Shared>,
) -> Result<Popout, String> {
  let atom = ensure_popout_class();
  let instance: HINSTANCE = GetModuleHandleW(PCWSTR::null()).map(|h| HINSTANCE(h.0)).unwrap_or_default();
  let style = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
  let mut rect = RECT {
    left: 0,
    top: 0,
    right: (spec.width.max(POPOUT_MIN.0) * scale).round() as i32,
    bottom: (spec.height.max(POPOUT_MIN.1) * scale).round() as i32,
  };
  let _ = AdjustWindowRectEx(&mut rect, style, false, WINDOW_EX_STYLE(0));
  let title: Vec<u16> = spec.title.encode_utf16().chain(std::iter::once(0)).collect();
  let created = CreateWindowExW(
    WINDOW_EX_STYLE(0),
    popout_class_name(),
    PCWSTR(title.as_ptr()),
    style,
    CW_USEDEFAULT,
    CW_USEDEFAULT,
    rect.right - rect.left,
    rect.bottom - rect.top,
    None,
    None,
    Some(instance),
    None,
  );
  let hwnd = match created {
    Ok(hwnd) if !hwnd.0.is_null() => hwnd,
    Ok(_) => return Err("CreateWindowExW (pop-out) returned null".into()),
    Err(e) => return Err(format!("CreateWindowExW (pop-out) failed (class atom {atom}): {e}")),
  };
  let state = Box::into_raw(Box::new(PopoutState {
    tile: std::sync::atomic::AtomicUsize::new(0),
    shared,
    sink,
    closed: AtomicBool::new(false),
  })) as usize;
  SetWindowLongPtrW(hwnd, GWLP_USERDATA, state as isize);
  apply_on_top(hwnd, spec.on_top);
  Ok(Popout { hwnd: hwnd.0 as usize, state })
}

unsafe fn apply_on_top(hwnd: HWND, on_top: bool) {
  let after = if on_top { HWND_TOPMOST } else { HWND_NOTOPMOST };
  let _ = SetWindowPos(hwnd, Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
}

/// Sizes the tile to the frame's client area and answers its height in
/// device pixels. Main thread.
unsafe fn fit_popout(hwnd: HWND, state: &PopoutState) -> i32 {
  let mut client = RECT::default();
  let _ = GetClientRect(hwnd, &mut client);
  let (width, height) = ((client.right - client.left).max(0), (client.bottom - client.top).max(0));
  let tile = state.tile.load(Ordering::Relaxed);
  if tile != 0 {
    // The window *is* the tile: the picture starts at its origin, and the
    // presenter's swap chain follows `size` on its next frame.
    *state.shared.video.lock().unwrap() = (0, 0, width, height);
    *state.shared.size.lock().unwrap() = (width, height);
    let tile = HWND(tile as *mut c_void);
    let _ = SetWindowPos(tile, Some(HWND_TOP), 0, 0, width, height, SWP_NOACTIVATE);
    let _ = InvalidateRect(Some(tile), None, false);
  }
  height
}

/// The frame window's proc: keep the tile filling it, report its size, and
/// turn the close box into a hide and a `Closed` -- the destroy is the
/// owner's, so the window and its tile always go together.
///
/// SAFETY: called on the thread that created the window. `GWLP_USERDATA`
/// is a `PopoutState` that `PopoutGuard` reclaims only after clearing it
/// and destroying the window.
unsafe extern "system" fn popout_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
  let state = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const PopoutState;
  match msg {
    WM_SIZE if !state.is_null() => {
      let state = &*state;
      let height = fit_popout(hwnd, state);
      // A minimised window measures 0x0; nobody is looking at it, and its
      // size on restore arrives with the restore.
      if wparam.0 as u32 != SIZE_MINIMIZED {
        (state.sink)(PopoutEvent::Resized { height: height as f64 });
      }
      LRESULT(0)
    }
    WM_CLOSE => {
      let _ = ShowWindow(hwnd, SW_HIDE);
      if !state.is_null() && !(*state).closed.swap(true, Ordering::Relaxed) {
        ((*state).sink)(PopoutEvent::Closed);
      }
      LRESULT(0)
    }
    WM_GETMINMAXINFO => {
      let info = &mut *(lparam.0 as *mut MINMAXINFO);
      let dpi = GetDpiForWindow(hwnd).max(96) as f64 / 96.0;
      info.ptMinTrackSize.x = (POPOUT_MIN.0 * dpi).round() as i32;
      info.ptMinTrackSize.y = (POPOUT_MIN.1 * dpi).round() as i32;
      LRESULT(0)
    }
    // Moved to a monitor of another scale: take the size Windows suggests,
    // and the `WM_SIZE` that follows refits the tile and reports it.
    WM_DPICHANGED => {
      let suggested = &*(lparam.0 as *const RECT);
      let _ = SetWindowPos(
        hwnd,
        None,
        suggested.left,
        suggested.top,
        suggested.right - suggested.left,
        suggested.bottom - suggested.top,
        SWP_NOZORDER | SWP_NOACTIVATE,
      );
      LRESULT(0)
    }
    _ => DefWindowProcW(hwnd, msg, wparam, lparam),
  }
}

/// `WHERRY_DEV_TILE=popout` (debug builds): a pop-out window (stage 5) with
/// no call, bound to capture.rs's synthetic sweep, so row D-121's mechanism
/// half -- the window, the picture in it, its resize and its close box --
/// can be read on the rig from the log and a `virsh screenshot` alone. With
/// `WHERRY_DEV_POPOUT=resize,close` the window is resized at 5 s and closed
/// at 10 s through the same messages a person's drag and click send; the
/// tile is destroyed 2 s after the close, as video.rs does on `Closed`.
#[cfg(debug_assertions)]
fn dev_popout(app: &AppHandle) {
  let app = app.clone();
  std::thread::spawn(move || {
    use livekit::track::LocalVideoTrack;
    use livekit::webrtc::video_source::native::NativeVideoSource;
    use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};

    std::thread::sleep(std::time::Duration::from_secs(2));
    let closed = Arc::new(AtomicBool::new(false));
    let seen = closed.clone();
    let sink: PopoutSink = Arc::new(move |event| {
      log::info!("voice: dev pop-out event {event:?}");
      if let PopoutEvent::Closed = event {
        seen.store(true, Ordering::Relaxed);
      }
    });
    let spec = PopoutSpec { title: "Dev sweep · camera".into(), on_top: true, width: 400.0, height: 300.0 };
    let (tile, height) = match Tile::create_popout(&app, spec, sink) {
      Ok(made) => made,
      Err(e) => {
        log::warn!("voice: dev pop-out failed: {}", e.message);
        return;
      }
    };
    log::info!("voice: dev pop-out open, client {height} px tall");
    let (w, h) = (640u32, 360u32);
    let (sweep, track) = tauri::async_runtime::block_on(async move {
      let source = NativeVideoSource::new(VideoResolution { width: w, height: h }, true);
      let sweep = super::capture::Sweep::start(source.clone(), w, h, 30);
      let track = LocalVideoTrack::create_video_track("dev-popout", RtcVideoSource::Native(source));
      (sweep, track)
    });
    tile.bind(track.rtc_track());
    for second in 1..=16 {
      std::thread::sleep(std::time::Duration::from_secs(1));
      if second % 4 == 0 {
        log::info!(
          "voice: dev pop-out -- after {second} s: {} drawn, {} dropped, {} skipped, closed={}",
          tile.frames.load(Ordering::Relaxed),
          tile.dropped.load(Ordering::Relaxed),
          tile.skipped.load(Ordering::Relaxed),
          closed.load(Ordering::Relaxed)
        );
      }
      if closed.load(Ordering::Relaxed) && second >= 12 {
        break;
      }
    }
    if closed.load(Ordering::Relaxed) {
      tile.destroy();
      log::info!("voice: dev pop-out destroyed after the close");
    } else {
      std::mem::forget(tile);
    }
    std::mem::forget(sweep);
    std::mem::forget(track);
  });
}

/// `WHERRY_DEV_POPOUT=resize,close` (debug builds): render.rs's knob of the
/// same name, for the rig. The resize is a `SetWindowPos` of the frame (its
/// `WM_SIZE` refits the tile and reports, as a drag does) and the close is a
/// posted `WM_CLOSE`, which is what the close box sends.
#[cfg(debug_assertions)]
fn dev_drive_popout(app: &AppHandle, popout: Arc<Mutex<Option<Popout>>>) {
  use windows::Win32::UI::WindowsAndMessaging::PostMessageW;
  let Ok(knob) = std::env::var("WHERRY_DEV_POPOUT") else { return };
  let app = app.clone();
  std::thread::spawn(move || {
    for (word, after) in [("resize", 5), ("close", 5)] {
      std::thread::sleep(std::time::Duration::from_secs(after));
      if !knob.split(',').any(|w| w.trim() == word) {
        continue;
      }
      log::info!("voice: dev pop-out -- {word}");
      let popout = popout.clone();
      let _ = app.run_on_main_thread(move || {
        let Some(hwnd) = popout.lock().unwrap().as_ref().map(|p| p.hwnd) else { return };
        // SAFETY: main thread, our own window, still alive (its `Popout`
        // is taken out of the slot before it is destroyed).
        unsafe {
          let hwnd = HWND(hwnd as *mut c_void);
          if word == "resize" {
            let _ = SetWindowPos(hwnd, None, 0, 0, 1000, 600, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
          } else {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
          }
        }
      });
    }
  });
}

fn convert(
  buffer: &livekit::webrtc::video_frame::BoxVideoBuffer,
  width: u32,
  height: u32,
  nv12: &mut Vec<u8>,
  bgra: &mut [u8],
  stride: u32,
) -> bool {
  if let Some(source) = buffer.as_nv12() {
    let (src_y, src_uv) = source.data();
    let (sy, suv) = source.strides();
    yuv_helper::nv12_to_argb(src_y, sy, src_uv, suv, bgra, stride, width as i32, height as i32);
    return true;
  }
  let i420 = buffer.to_i420();
  let (src_y, src_u, src_v) = i420.data();
  let (sy, su, sv) = i420.strides();
  let rows = height as usize;
  let chroma_rows = (height as usize + 1) / 2;
  let stride_y = width as usize;
  // NV12's UV plane is interleaved, so its stride is the full width
  // rounded up to an even number of samples.
  let stride_uv = ((width as usize + 1) / 2) * 2;
  let needed = stride_y * rows + stride_uv * chroma_rows;
  if nv12.len() != needed {
    nv12.clear();
    nv12.resize(needed, 0);
  }
  let (plane_y, plane_uv) = nv12.split_at_mut(stride_y * rows);
  yuv_helper::i420_to_nv12(
    src_y,
    sy,
    src_u,
    su,
    src_v,
    sv,
    plane_y,
    stride_y as u32,
    plane_uv,
    stride_uv as u32,
    width as i32,
    height as i32,
  );
  yuv_helper::nv12_to_argb(
    plane_y,
    stride_y as u32,
    plane_uv,
    stride_uv as u32,
    bgra,
    stride,
    width as i32,
    height as i32,
  );
  true
}

/// `mod.rs` hands every renderer the app handle at setup. A Windows tile
/// is given its own at `create` and no helper here needs one otherwise, so
/// this keeps nothing; macOS's `render.rs` does keep it.
pub fn remember_app(_app: &AppHandle) {}

// -- the W3.0 spike ----------------------------------------------------------

/// `WHERRY_DEV_TILE=1`: one magenta tile at boot, no call, no track. It
/// answers the five readings the plan's §3 asks for (R1 to R5) before any
/// frame path stands on them, and it is the production path apart from the
/// picture -- the same class, the same placement, the same hit testing.
///
/// Debug builds only, like every other `WHERRY_*` knob.
#[cfg(debug_assertions)]
pub fn dev_tile(app: &AppHandle) {
  if std::env::var("WHERRY_DEV_TILE").ok().as_deref() == Some("popout") {
    dev_popout(app);
    return;
  }
  use windows::Win32::Graphics::Gdi::ClientToScreen;
  use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW as GetStyle, GetWindowRect, IsWindowVisible,
  };

  let app = app.clone();
  // Off the main thread and after the event loop is running: `create`
  // waits on a main-thread closure, so calling it *from* setup would time
  // out against an event loop that has not started.
  std::thread::spawn(move || {
    std::thread::sleep(std::time::Duration::from_secs(2));
    let Ok(window) = window_of(&app) else {
      log::warn!("voice: dev tile has no window");
      return;
    };
    let Ok(parent) = window.hwnd() else {
      log::warn!("voice: dev tile has no hwnd");
      return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let parent_raw = parent.0 as usize;
    // SAFETY: read-only window queries; `EnumChildWindows` calls back on
    // this thread.
    unsafe {
      let parent = HWND(parent_raw as *mut c_void);
      let style = GetStyle(parent, GWL_STYLE);
      let dpi = GetDpiForWindow(parent);
      let mut client = RECT::default();
      let _ = GetClientRect(parent, &mut client);
      log::info!(
        "voice: dev tile -- tao style 0x{style:x} (WS_CLIPCHILDREN {}), client (0,0)-({},{}) dpi {dpi} scale {scale}",
        if style & 0x0200_0000 != 0 { "set" } else { "absent" },
        client.right,
        client.bottom
      );
      unsafe extern "system" fn each(child: HWND, parent: LPARAM) -> windows_core::BOOL {
        let parent = HWND(parent.0 as *mut c_void);
        let direct = GetParent(child).map(|p| p.0 as isize).unwrap_or(0) == parent.0 as isize;
        let mut name = [0u16; 128];
        let n = GetClassNameW(child, &mut name) as usize;
        let class = String::from_utf16_lossy(&name[..n]);
        let mut rect = RECT::default();
        let _ = GetWindowRect(child, &mut rect);
        // Into the parent's *client* space, which is the space a PageRect
        // is in. The two matching is what makes "no origin offset" true.
        let mut origin = windows::Win32::Foundation::POINT { x: 0, y: 0 };
        let _ = ClientToScreen(parent, &mut origin);
        let style = GetWindowLongPtrW(child, GWL_STYLE);
        log::info!(
          "voice: dev tile -- {} {class} at client ({},{})-({},{}) style 0x{style:x} (WS_CLIPSIBLINGS {})",
          if direct { "child" } else { "descendant" },
          rect.left - origin.x,
          rect.top - origin.y,
          rect.right - origin.x,
          rect.bottom - origin.y,
          if style & WS_CLIPSIBLINGS.0 as isize != 0 { "set" } else { "absent" }
        );
        windows_core::BOOL(1)
      }
      let _ = EnumChildWindows(Some(parent), Some(each), LPARAM(parent_raw as isize));
    }

    let tile = match Tile::create(&app) {
      Ok(tile) => tile,
      Err(e) => {
        log::warn!("voice: dev tile failed: {}", e.message);
        return;
      }
    };
    // Magenta, 320x180 CSS px at (40,120) -- the plan's coordinates, so a
    // screenshot can be compared against a page element at the same place.
    let (w, h) = (320u32, 180u32);
    let mut bgra = vec![0u8; (w * h * 4) as usize];
    for pixel in bgra.chunks_exact_mut(4) {
      pixel[0] = 255; // B
      pixel[1] = 0; // G
      pixel[2] = 255; // R
      pixel[3] = 255;
    }
    *tile.shared.back.lock().unwrap() = Some(Frame { width: w, height: h, bgra });
    tile.shared.pending.store(true, Ordering::Relaxed);
    tile.bound.store(true, Ordering::Relaxed);
    let rect = PageRect { x: 40.0, y: 120.0, width: w as f64, height: h as f64 };
    tile.set_rect(rect, rect, true);
    log::info!("voice: dev tile -- magenta 320x180 at CSS (40,120), HWND_TOP");
    // A second later, what actually happened: the placement, whether the
    // window is visible, and whether a paint has been served. Painting and
    // *appearing* are two different readings on this platform, which is
    // the whole finding of W3.0 -- so log both.
    std::thread::sleep(std::time::Duration::from_secs(1));
    let hwnd = tile.views.lock().unwrap().as_ref().map(|v| v.hwnd).unwrap_or(0);
    // SAFETY: read-only queries on a window this process owns.
    unsafe {
      let hwnd = HWND(hwnd as *mut c_void);
      let mut rect = RECT::default();
      let _ = GetWindowRect(hwnd, &mut rect);
      let mut origin = windows::Win32::Foundation::POINT { x: 0, y: 0 };
      let _ = ClientToScreen(HWND(parent_raw as *mut c_void), &mut origin);
      log::info!(
        "voice: dev tile -- placed at client ({},{})-({},{}), visible {}, {} frame(s) drawn",
        rect.left - origin.x,
        rect.top - origin.y,
        rect.right - origin.x,
        rect.bottom - origin.y,
        IsWindowVisible(hwnd).as_bool(),
        tile.frames.load(Ordering::Relaxed)
      );
    }
    // `WHERRY_DEV_TILE=sweep` goes further: a real `RtcVideoTrack` fed by
    // capture.rs's synthetic sweep, bound to the tile through the same
    // `NativeVideoStream` a peer's camera arrives on. No room, no network,
    // nobody else's account — so the whole frame path (I420 in, NV12,
    // BGRA, `StretchDIBits`, the counters) can be exercised on a machine
    // with one person at it. The picture is a bright bar crossing a dark
    // field, moving, which is what tells a live decode from a stuck frame.
    if std::env::var("WHERRY_DEV_TILE").ok().as_deref() == Some("sweep") {
      use livekit::track::LocalVideoTrack;
      use livekit::webrtc::video_source::native::NativeVideoSource;
      use livekit::webrtc::video_source::{RtcVideoSource, VideoResolution};

      let (w, h) = (640u32, 360u32);
      // `NativeVideoSource::new` calls `tokio::spawn` and panics outside a
      // runtime; this thread has none, so borrow Tauri's. In the product
      // every source is made from an async command and never meets this.
      let (sweep, track) = tauri::async_runtime::block_on(async move {
        let source = NativeVideoSource::new(VideoResolution { width: w, height: h }, true);
        let sweep = super::capture::Sweep::start(source.clone(), w, h, 30);
        let track = LocalVideoTrack::create_video_track("dev-tile", RtcVideoSource::Native(source));
        (sweep, track)
      });
      tile.bind(track.rtc_track());
      tile.set_rect(rect, rect, true);
      log::info!("voice: dev tile -- bound to a {w}x{h} synthetic sweep at 30 fps");
      // A second tile beside the first, **sharing one clip**, which is the
      // shape a call page's grid has and the shape that caught the first
      // cut of this file: a window sized to the clip rather than the tile
      // paints its letterbox over every neighbour, and every tile lands at
      // the same rect at HWND_TOP so only the last one drawn survives. Two
      // pictures here is the whole reading.
      let clip = PageRect { x: 40.0, y: 120.0, width: 700.0, height: 200.0 };
      let second = PageRect { x: 400.0, y: 130.0, width: 320.0, height: 180.0 };
      tile.set_rect(clip, rect, true);
      let neighbour = match Tile::create(&app) {
        Ok(neighbour) => {
          neighbour.bind(track.rtc_track());
          neighbour.set_rect(clip, second, true);
          log::info!("voice: dev tile -- a second tile at CSS (400,130) shares the same clip");
          Some(neighbour)
        }
        Err(e) => {
          log::warn!("voice: dev tile -- second tile failed: {}", e.message);
          None
        }
      };
      std::thread::sleep(std::time::Duration::from_secs(6));
      log::info!(
        "voice: dev tile -- after 6 s: {} drawn, {} dropped, {} skipped",
        tile.frames.load(Ordering::Relaxed),
        tile.dropped.load(Ordering::Relaxed),
        tile.skipped.load(Ordering::Relaxed)
      );
      // Then hide it the way a covered surface would, and read that the
      // frames stop being converted rather than merely stop being seen.
      let (drawn, skipped) =
        (tile.frames.load(Ordering::Relaxed), tile.skipped.load(Ordering::Relaxed));
      tile.set_covered(true);
      std::thread::sleep(std::time::Duration::from_secs(3));
      log::info!(
        "voice: dev tile -- 3 s covered: +{} drawn, +{} skipped",
        tile.frames.load(Ordering::Relaxed) - drawn,
        tile.skipped.load(Ordering::Relaxed) - skipped
      );
      tile.set_covered(false);
      if let Some(neighbour) = neighbour {
        log::info!(
          "voice: dev tile -- neighbour drew {} frame(s), dropped {}, skipped {}",
          neighbour.frames.load(Ordering::Relaxed),
          neighbour.dropped.load(Ordering::Relaxed),
          neighbour.skipped.load(Ordering::Relaxed)
        );
        std::mem::forget(neighbour);
      }
      std::mem::forget(sweep);
      std::mem::forget(track);
    }
    // The tile owns a window for the life of the process; nothing takes it
    // down and nothing should.
    std::mem::forget(tile);
  });
}
