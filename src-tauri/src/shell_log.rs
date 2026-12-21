// The release log: what an installed desktop shell writes so that "the call
// broke" has something to read (docs/roadmap.md, "A release log for installed
// shells", decided 2026-10-03; built 2026-12-19).
//
// Until this existed a release build wrote nothing: `tauri-plugin-log` was
// registered only under `debug_assertions`, and a release build was read on
// the rig entirely through the peer, the page, the SFU and Windows' own
// records. Debug builds are unchanged -- they keep their own logger and every
// `WHERRY_*` knob (lib.rs); this file is only the release half and the two
// commands Settings uses.
//
// The terms, each a decision rather than an accident:
//
// - **Where and how much.** One file target in the app's log directory
//   (`app_log_dir()`: `~/Library/Logs/app.wherry` on macOS,
//   `%LOCALAPPDATA%\app.wherry\logs` on Windows), named `wherry-release` so it
//   never shares a name with a debug build's `Wherry.log` in the same
//   directory (macOS's file system is case-insensitive). 2 MB a file, the
//   active file and two rotated ones kept: at most 6 MB, and a call's worth
//   of lines is a few kilobytes, so several days of calls survive.
// - **What level.** Info for this crate (`app_lib`), warn for everything else
//   -- libwebrtc and livekit included, stated explicitly so a later change to
//   the base level does not let their chatter in. Debug-level lines never
//   reach the file.
// - **Nothing that names a person or a conversation.** The server's rule for
//   push payloads applies. Every line passes through `redact` before it is
//   written, and again when it is exported. A LiveKit identity here is a
//   device id and a room name is `call:<call id>`, both UUIDs, so UUIDs become
//   a short hash salted per launch: the same peer reads as the same `#3fa2c1`
//   for the whole of one run (which is what makes "subscribed, then e2ee
//   failed" readable) and cannot be looked up against an id list, nor joined
//   to the next launch's log. Device labels are the subtle case: macOS and
//   Windows name a Bluetooth or Continuity device after its owner ("Connor's
//   AirPods"), so a capitalised possessive is replaced and the model kept
//   ("[name]'s AirPods") -- the model is the half that diagnoses an audio
//   interface. That rule only knows a capitalised English possessive, so a
//   label is also reduced where it is logged (`device_label`): one that reads
//   as somebody's own device keeps its model words and nothing else. Tokens, query strings, e-mail addresses, IP and hardware
//   addresses, long key-shaped runs and the home directory go too. The
//   residual case: a device renamed to carry a name with no possessive and
//   no phone, laptop or earbud word in it ("Connor Mic") is not recognised,
//   which is why the export's header says device names are in the file. Window titles (which can
//   carry a conversation's name) are logged only by a debug knob and never
//   reach a release build.
// - **No page channel.** The page cannot write here: the plugin's own `log`
//   command is not granted by any capability, and nothing else takes text
//   from the page. What the page would have contributed -- Call details at
//   hang-up -- is read by the shell itself from the same stats the page's
//   readout uses on the native engine (`voice_disconnect`'s summary line,
//   `call_summary_line` below). A free-text channel from the page would be a
//   place an identity could arrive through a later change nobody audited.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use tauri::Manager;

/// The active file is `<FILE_STEM>.log`; rotated ones `<FILE_STEM>_<date>.log`.
pub const FILE_STEM: &str = "wherry-release";
const MAX_FILE_BYTES: u128 = 2_000_000;
/// Rotated files kept beside the active one.
const KEEP_ROTATED: usize = 2;

/// The release logger. Registered by lib.rs's `setup` in a release build only.
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn release_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
  use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
  tauri_plugin_log::Builder::new()
    .clear_targets()
    .target(Target::new(TargetKind::LogDir { file_name: Some(FILE_STEM.into()) }))
    .max_file_size(MAX_FILE_BYTES)
    .rotation_strategy(RotationStrategy::KeepSome(KEEP_ROTATED))
    .timezone_strategy(TimezoneStrategy::UseUtc)
    .level(log::LevelFilter::Warn)
    .level_for("app_lib", log::LevelFilter::Info)
    .level_for("libwebrtc", log::LevelFilter::Warn)
    .level_for("livekit", log::LevelFilter::Warn)
    .level_for("livekit_api", log::LevelFilter::Warn)
    .format(|out, message, record| {
      out.finish(format_args!(
        "{} {:<5} {} {}",
        utc_stamp(SystemTime::now()),
        record.level(),
        record.target(),
        redact(&bounded(record.target(), &message.to_string()))
      ))
    })
    .build()
}

/// A dependency's line, kept to its opening. The LiveKit SDK's "… is taking
/// too much time: {event:?}" errors print the whole event -- display names, ICE
/// credentials, SDP -- which no pattern can be trusted to take apart, so what
/// follows that phrase is dropped and any other foreign line is cut short.
/// Our own lines (`app_lib`) are written to be logged and pass whole.
fn bounded(target: &str, message: &str) -> String {
  const FOREIGN_MAX: usize = 300;
  const DUMP: &str = "taking too much time";
  if target.starts_with("app_lib") {
    return message.to_string();
  }
  if let Some(at) = message.find(DUMP) {
    return format!("{} [event dropped]", &message[..at + DUMP.len()]);
  }
  match message.char_indices().nth(FOREIGN_MAX) {
    Some((at, _)) => format!("{} [cut]", &message[..at]),
    None => message.to_string(),
  }
}

/// A device's label as it may be logged. Phones, laptops and earbuds are
/// named after their owner by the system that made them ("JB’s AirPods",
/// "AirPods de María"), in every language and case, so a label that carries a
/// possessive or one of those words keeps only the words that say what the
/// device *is*. Any other label ("Microphone (2- Scarlett 2i2 USB)") is whole.
pub fn device_label(label: &str) -> String {
  const OWNED: &[&str] = &[
    "airpods", "iphone", "ipad", "macbook", "imac", "beats", "buds", "earbuds", "galaxy", "pixel", "watch",
  ];
  const MODEL: &[&str] = &[
    "2nd", "3rd", "4th", "ag", "air", "airpods", "array", "audio", "beats", "bluetooth", "buds", "built-in",
    "camera", "continuity", "desk", "display", "earbuds", "external", "find", "fit", "flex", "galaxy", "gen",
    "generation", "hands-free", "headphones", "headset", "imac", "input", "ipad", "iphone", "macbook", "max",
    "mic", "microphone", "mini", "my", "output", "pixel", "plus", "pro", "solo", "speaker", "speakers",
    "stereo", "studio", "ultra", "usb", "view", "watch",
  ];
  let core = |word: &str| {
    word.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase()
  };
  let possessive = |word: &str| {
    let word = word.trim_end_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '’').to_lowercase();
    ["'s", "’s", "s'", "s’"].iter().any(|end| word.ends_with(end))
  };
  let words: Vec<&str> = label.split_whitespace().collect();
  if !words.iter().any(|w| possessive(w) || OWNED.contains(&core(w).as_str())) {
    return label.to_string();
  }
  let mut out: Vec<&str> = Vec::new();
  for word in words {
    let core = core(word);
    let known = MODEL.contains(&core.as_str())
      || core.is_empty()
      || (core.len() <= 2 && core.bytes().all(|b| b.is_ascii_digit()));
    if known {
      out.push(word);
    } else if out.last() != Some(&"[name]") {
      out.push("[name]");
    }
  }
  out.join(" ")
}

/// The first line of every launch: which build, on what. No machine name.
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn log_launch(app: &tauri::AppHandle) {
  log::info!(
    "shell: Wherry {} starting on {} {} (release log, times UTC)",
    app.package_info().version,
    std::env::consts::OS,
    std::env::consts::ARCH
  );
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

struct Rules {
  url_tail: Regex,
  jwt: Regex,
  email: Regex,
  uuid: Regex,
  sid: Regex,
  mac: Regex,
  ipv4: Regex,
  ipv6: Regex,
  long_run: Regex,
  possessive: Regex,
  home: Option<Regex>,
  /// Anybody's home directory, where `home` did not know it.
  user_dir: Regex,
}

fn rules() -> &'static Rules {
  static RULES: OnceLock<Rules> = OnceLock::new();
  RULES.get_or_init(|| Rules {
    // A URL keeps its scheme, host and path; its query and fragment (where
    // LiveKit's `access_token` travels) go.
    url_tail: Regex::new(r#"(\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s?#"'<>]*)[?#][^\s"'<>]*"#).unwrap(),
    jwt: Regex::new(r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?").unwrap(),
    email: Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}").unwrap(),
    uuid: Regex::new(
      r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b",
    )
    .unwrap(),
    // LiveKit's server ids: participant, track, room, stream. Random per
    // session, but the SFU's own records join them to a device.
    sid: Regex::new(r"\b(PA|TR|RM|SR|EG|IN)_[A-Za-z0-9]{6,}\b").unwrap(),
    // A Bluetooth device's CoreAudio UID carries its hardware address
    // ("AC-12-34-56-78-9A:input").
    mac: Regex::new(r"\b(?:[0-9A-Fa-f]{2}[-:]){5}[0-9A-Fa-f]{2}\b").unwrap(),
    ipv4: Regex::new(r"\b(?:\d{1,3}\.){3}\d{1,3}\b").unwrap(),
    // Five or more colon-separated hex groups (or a `::` with three): an
    // address, not a clock time.
    ipv6: Regex::new(
      r"\b(?:[0-9a-fA-F]{1,4}:){4,7}[0-9a-fA-F]{1,4}\b|\b(?:[0-9a-fA-F]{1,4}:){1,6}:(?:[0-9a-fA-F]{1,4}:?){1,6}\b",
    )
    .unwrap(),
    // Key- or token-shaped: forty or more base64 characters. Replaced only
    // when the run mixes digits and both cases (`looks_secret`), so a long
    // path or a word does not go.
    long_run: Regex::new(r"[A-Za-z0-9+/=_-]{40,}").unwrap(),
    // "Connor's AirPods", "Mary Jane’s iPhone Microphone": a run of
    // capitalised words ending in a possessive. ALL-CAPS words ("SDK's") are
    // left alone; the first letter must be followed by a lower-case one.
    possessive: Regex::new(r"(?:\b\p{Lu}\p{Ll}[\p{L}-]*\s+)*\b\p{Lu}\p{Ll}[\p{L}-]*['’]s\b").unwrap(),
    home: home_pattern(["HOME", "USERPROFILE"].iter().filter_map(|k| std::env::var(k).ok())),
    user_dir: Regex::new(
      r#"(?:(?i:[a-z]:[\\/]+users)|/Users|/home)[\\/]+(?:[^\\/"'<>|:\r\n]+([\\/])|[^\s\\/"'<>|:]+)"#,
    )
    .unwrap(),
  })
}

/// The home directory however a line spells it: either slash, doubled by a
/// `{:?}`, any case. Both variables, because a Windows process started from a
/// Unix-like shell has a `HOME` that is not the profile.
fn home_pattern(homes: impl Iterator<Item = String>) -> Option<Regex> {
  let spelled: Vec<String> = homes
    // "/" or "C:" alone would replace far too much.
    .filter(|home| home.trim_end_matches(['/', '\\']).len() > 3)
    .map(|home| {
      home
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .map(regex::escape)
        .collect::<Vec<_>>()
        .join(r"[\\/]+")
    })
    .collect();
  if spelled.is_empty() {
    return None;
  }
  Regex::new(&format!(r"(?i)[\\/]*(?:{})\b", spelled.join("|"))).ok()
}

/// A short, per-launch hash: equal inputs give equal outputs within one run of
/// the shell, and nothing outside the process can recompute it.
fn tag(value: &str) -> String {
  use std::hash::BuildHasher;
  static SALT: OnceLock<std::collections::hash_map::RandomState> = OnceLock::new();
  let salt = SALT.get_or_init(std::collections::hash_map::RandomState::new);
  format!("#{:06x}", salt.hash_one(value.to_ascii_lowercase()) & 0xff_ffff)
}

fn looks_secret(run: &str) -> bool {
  run.bytes().any(|b| b.is_ascii_digit())
    && run.bytes().any(|b| b.is_ascii_uppercase())
    && run.bytes().any(|b| b.is_ascii_lowercase())
}

/// Everything identifying taken out of one log line. Pure apart from the
/// per-launch salt and the home directory read once.
pub fn redact(line: &str) -> String {
  redact_with(line, rules())
}

fn redact_with(line: &str, r: &Rules) -> String {
  let mut s = line.to_string();
  if let Some(home) = &r.home {
    s = home.replace_all(&s, "~").into_owned();
  }
  s = r.user_dir.replace_all(&s, "~$1").into_owned();
  s = r.url_tail.replace_all(&s, "$1?[redacted]").into_owned();
  s = r.jwt.replace_all(&s, "[token]").into_owned();
  s = r.email.replace_all(&s, "[email]").into_owned();
  s = r.uuid.replace_all(&s, |c: &regex::Captures| tag(&c[0])).into_owned();
  s = r.sid.replace_all(&s, |c: &regex::Captures| format!("{}_{}", &c[1], tag(&c[0]))).into_owned();
  s = r
    .long_run
    .replace_all(&s, |c: &regex::Captures| {
      if looks_secret(&c[0]) { "[redacted]".to_string() } else { c[0].to_string() }
    })
    .into_owned();
  s = r.mac.replace_all(&s, "[mac]").into_owned();
  s = r.ipv6.replace_all(&s, "[ip]").into_owned();
  s = r.ipv4.replace_all(&s, "[ip]").into_owned();
  s = r.possessive.replace_all(&s, "[name]'s").into_owned();
  s
}

// ---------------------------------------------------------------------------
// The call summary at hang-up
// ---------------------------------------------------------------------------

/// One line from a `voice_stats` reading taken just before hang-up: the
/// numbers Call details shows, and nothing that says who was in the call
/// (the reading's `identity` fields are never read here).
pub fn call_summary_line(stats: Option<&Value>, lifetime_ms: u128) -> String {
  let Some(stats) = stats else {
    return format!("voice: call summary after {} s -- no stats reading at hang-up", lifetime_ms / 1000);
  };
  let num = |v: &Value| v.as_f64();
  let rtt = stats.get("roundTripMs").and_then(num).map(|v| format!("{v:.0} ms")).unwrap_or_else(|| "n/a".into());
  let route = stats
    .get("route")
    .filter(|r| !r.is_null())
    .map(|r| {
      let word = |k: &str| r.get(k).and_then(|v| v.as_str()).unwrap_or("?").to_string();
      let relay = r.get("relayProtocol").and_then(|v| v.as_str());
      match relay {
        Some(relay) => format!("{}/{} via {relay}", word("candidateType"), word("protocol")),
        None => format!("{}/{}", word("candidateType"), word("protocol")),
      }
    })
    .unwrap_or_else(|| "none".into());
  let mic = stats.get("mic");
  let flag = |k: &str| mic.and_then(|m| m.get(k)).and_then(|v| v.as_bool()).unwrap_or(false);
  let mic_word = if !flag("published") {
    "not published"
  } else if flag("systemMuted") {
    "SILENT (published, unmuted, not recording)"
  } else if flag("muted") {
    "muted"
  } else {
    "open"
  };
  let peers = stats.get("peers").and_then(|p| p.as_array()).cloned().unwrap_or_default();
  let concealed: Vec<String> = peers
    .iter()
    .map(|peer| {
      let concealed = peer.get("concealedSamples").and_then(num);
      let total = peer.get("samplesReceived").and_then(num);
      match (concealed, total) {
        (Some(c), Some(t)) if t > 0.0 => format!("{:.1}%", c / t * 100.0),
        _ => "n/a".into(),
      }
    })
    .collect();
  let native = stats.get("native");
  let count = |k: &str| native.and_then(|n| n.get(k)).and_then(|v| v.as_u64()).unwrap_or(0);
  format!(
    "voice: call summary after {} s -- engine native, route {route}, round trip {rtt}, microphone {mic_word}, {} peer(s), concealed [{}], tiles {} (drawn {}, dropped {}, skipped {})",
    lifetime_ms / 1000,
    peers.len(),
    concealed.join(", "),
    count("tiles"),
    count("drawn"),
    count("dropped"),
    count("skipped"),
  )
}

// ---------------------------------------------------------------------------
// Export and clear (Settings)
// ---------------------------------------------------------------------------

/// The active file and the rotated ones, oldest first.
fn log_files(dir: &Path) -> Vec<PathBuf> {
  let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
  let active = format!("{FILE_STEM}.log");
  let rotated_prefix = format!("{FILE_STEM}_");
  let mut rotated = Vec::new();
  let mut current = None;
  for entry in entries.flatten() {
    let name = entry.file_name().to_string_lossy().into_owned();
    if name == active {
      current = Some(entry.path());
    } else if name.starts_with(&rotated_prefix) && name.ends_with(".log") {
      rotated.push(entry.path());
    }
  }
  // Rotated names carry a sortable date.
  rotated.sort();
  rotated.extend(current);
  rotated
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Exported {
  /// The saved file's name, without its folder.
  file_name: String,
  /// Which folder it went to: `downloads`, `desktop` or `logs`.
  folder: &'static str,
  /// How many log files went into it (zero: the header only).
  files: usize,
  /// Whether Finder or Explorer was asked to show it.
  revealed: bool,
}

/// Writes one text file -- a header and every release log file, oldest first,
/// redacted once more -- into Downloads (or the Desktop, or the log folder
/// itself), and shows it in Finder or Explorer. The person attaches it
/// wherever they choose; nothing here sends anything anywhere.
#[tauri::command]
pub fn diagnostics_export(app: tauri::AppHandle) -> Result<Exported, String> {
  log::logger().flush();
  let paths = app.path();
  let log_dir = paths.app_log_dir().map_err(|e| e.to_string())?;
  let (dest_dir, folder) = match (paths.download_dir(), paths.desktop_dir()) {
    (Ok(dir), _) if dir.is_dir() => (dir, "downloads"),
    (_, Ok(dir)) if dir.is_dir() => (dir, "desktop"),
    _ => {
      fs::create_dir_all(&log_dir).map_err(|e| e.to_string())?;
      (log_dir.clone(), "logs")
    }
  };
  let now = SystemTime::now();
  let file_name = format!("Wherry-diagnostics-{}.txt", file_stamp(now));
  let dest = dest_dir.join(&file_name);
  let header = format!(
    "Wherry diagnostics\nversion {} on {} {}\nexported {}\n\n\
     The desktop app's own log: calls, devices and errors, times in UTC. \
     It holds no messages, contacts or conversation ids; peers appear only as \
     short codes that change every launch. It lists your microphones, speakers \
     and cameras by model.\n",
    app.package_info().version,
    std::env::consts::OS,
    std::env::consts::ARCH,
    utc_stamp(now)
  );
  let files = write_export(&dest, &log_dir, &header).map_err(|e| e.to_string())?;
  let revealed = tauri_plugin_opener::reveal_item_in_dir(&dest).is_ok();
  log::info!("shell: diagnostics exported ({files} file(s), to {folder})");
  Ok(Exported { file_name, folder, files, revealed })
}

/// The export file itself: the header, then every log file in `log_dir`,
/// oldest first, each line redacted again. Answers how many files went in.
fn write_export(dest: &Path, log_dir: &Path, header: &str) -> std::io::Result<usize> {
  let files = log_files(log_dir);
  let mut out = std::io::BufWriter::new(fs::File::create(dest)?);
  out.write_all(header.as_bytes())?;
  if files.is_empty() {
    out.write_all(b"\n(no log yet: a release build starts one at launch; a debug build writes its own elsewhere)\n")?;
  }
  for path in &files {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let body = fs::read(path)?;
    writeln!(out, "\n=== {name} ===")?;
    for line in String::from_utf8_lossy(&body).lines() {
      writeln!(out, "{}", redact(line))?;
    }
  }
  out.flush()?;
  Ok(files.len())
}

/// Empties the release log: rotated files deleted, the active one truncated
/// (the logger holds it open in append mode, so its next line lands at the
/// start). Answers how many files were touched.
#[tauri::command]
pub fn diagnostics_clear(app: tauri::AppHandle) -> Result<usize, String> {
  log::logger().flush();
  let log_dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
  let touched = clear_logs(&log_dir).map_err(|e| e.to_string())?;
  log::info!("shell: release log cleared ({touched} file(s))");
  Ok(touched)
}

fn clear_logs(log_dir: &Path) -> std::io::Result<usize> {
  let active = log_dir.join(format!("{FILE_STEM}.log"));
  let mut touched = 0;
  for path in log_files(log_dir) {
    if path == active {
      fs::OpenOptions::new().write(true).open(&path)?.set_len(0)?;
    } else {
      fs::remove_file(&path)?;
    }
    touched += 1;
  }
  Ok(touched)
}

// ---------------------------------------------------------------------------
// Time, without a date crate
// ---------------------------------------------------------------------------

/// Days since 1970-01-01 to a proleptic Gregorian (year, month, day).
/// Howard Hinnant's `civil_from_days`.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
  let z = days + 719_468;
  let era = z.div_euclid(146_097);
  let doe = z.rem_euclid(146_097);
  let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
  let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
  let y = yoe + era * 400 + i64::from(m <= 2);
  (y, m, d)
}

fn parts(at: SystemTime) -> (i64, u32, u32, u64, u64, u64, u32) {
  let since = at.duration_since(UNIX_EPOCH).unwrap_or_default();
  let secs = since.as_secs();
  let (y, m, d) = civil_from_days((secs / 86_400) as i64);
  let rem = secs % 86_400;
  (y, m, d, rem / 3600, rem % 3600 / 60, rem % 60, since.subsec_millis())
}

/// `2026-12-19T10:11:12.345Z`
fn utc_stamp(at: SystemTime) -> String {
  let (y, mo, d, h, mi, s, ms) = parts(at);
  format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{ms:03}Z")
}

/// `2026-12-19-101112`, for a file name.
fn file_stamp(at: SystemTime) -> String {
  let (y, mo, d, h, mi, s, _) = parts(at);
  format!("{y:04}-{mo:02}-{d:02}-{h:02}{mi:02}{s:02}")
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::Duration;

  fn r(line: &str) -> String {
    let rules = Rules { home: home_pattern(["/Users/someone".to_string()].into_iter()), ..build_without_home() };
    redact_with(line, &rules)
  }

  fn build_without_home() -> Rules {
    // The shared rules, minus the process's real home directory.
    let shared = rules();
    Rules {
      url_tail: shared.url_tail.clone(),
      jwt: shared.jwt.clone(),
      email: shared.email.clone(),
      uuid: shared.uuid.clone(),
      sid: shared.sid.clone(),
      mac: shared.mac.clone(),
      ipv4: shared.ipv4.clone(),
      ipv6: shared.ipv6.clone(),
      long_run: shared.long_run.clone(),
      possessive: shared.possessive.clone(),
      home: None,
      user_dir: shared.user_dir.clone(),
    }
  }

  #[test]
  fn identities_become_stable_per_launch_tags() {
    let id = "0193f2a4-7c1e-7b2a-9d3e-1f2a3b4c5d6e";
    let a = r(&format!("voice: subscribed to TR_AbCdEf123 from {id} (Gcm)"));
    let b = r(&format!("voice: e2ee state for {} is Ok", id.to_uppercase()));
    assert!(!a.contains(id) && !a.contains("AbCdEf123"), "{a}");
    let tag_a = a.split("from ").nth(1).unwrap().split(' ').next().unwrap().to_string();
    assert!(b.contains(&tag_a), "{a} / {b}");
    assert!(a.contains("TR_#"), "{a}");
  }

  #[test]
  fn room_names_and_tokens_go() {
    let out = r("voice: connected to call:0193f2a4-7c1e-7b2a-9d3e-1f2a3b4c5d6e via wss://sfu.wherry.app/rtc?access_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig&auto=1");
    assert!(!out.contains("0193f2a4"), "{out}");
    assert!(!out.contains("access_token"), "{out}");
    assert!(out.contains("wss://sfu.wherry.app/rtc?[redacted]"), "{out}");
    assert_eq!(r("bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.abc"), "bearer [token]");
  }

  #[test]
  fn device_labels_keep_the_model_and_lose_the_owner() {
    assert_eq!(r("capture requested X (Connor's AirPods Pro)"), "capture requested X ([name]'s AirPods Pro)");
    assert_eq!(r("Mary Jane’s iPhone Microphone"), "[name]'s iPhone Microphone");
    assert_eq!(r("Microphone (2- Scarlett 2i2 USB)"), "Microphone (2- Scarlett 2i2 USB)");
    // Not a name: all capitals, or no possessive.
    assert_eq!(r("the SDK's connect"), "the SDK's connect");
    assert_eq!(r("Windows' voice-capture DMO"), "Windows' voice-capture DMO");
  }

  #[test]
  fn addresses_mail_home_and_secrets_go() {
    assert_eq!(r("candidate 192.168.1.20 and 2001:db8:85a3:0:0:8a2e:370:7334"), "candidate [ip] and [ip]");
    assert_eq!(r("capture requested AC-12-34-56-78-9A:input"), "capture requested [mac]:input");
    assert_eq!(r("mail to a.person+x@example.co.uk failed"), "mail to [email] failed");
    assert_eq!(r("open /Users/someone/Library/Logs/x"), "open ~/Library/Logs/x");
    assert_eq!(r("key q8Zr4vN2xLp9Tg7Wm3Kc5Yb1Hd6Fs0Je2Qa4Uo8Ri9P="), "key [redacted]");
  }

  #[test]
  fn a_windows_home_goes_however_it_is_spelled() {
    let mut rules = build_without_home();
    rules.home = home_pattern([r"C:\Users\Jo Smith".to_string()].into_iter());
    for line in [
      r"open C:\Users\Jo Smith\AppData\x",
      r#"open "C:\\Users\\Jo Smith\\AppData\\x""#,
      "open c:/users/jo smith/AppData/x",
    ] {
      let out = redact_with(line, &rules);
      assert!(!out.to_lowercase().contains("smith") && out.contains('~'), "{out}");
    }
    // Somebody else's, or ours with neither variable set.
    assert_eq!(r(r"open D:\Users\Ana Ruiz\x"), r"open ~\x");
    assert_eq!(r("open /home/ana/x"), "open ~/x");
    assert_eq!(r("open /Users/ana"), "open ~");
  }

  #[test]
  fn a_personal_device_keeps_only_its_model() {
    for (label, logged) in [
      ("Connor's AirPods Pro", "[name] AirPods Pro"),
      ("JB’s AirPods", "[name] AirPods"),
      ("connor's iphone Microphone", "[name] iphone Microphone"),
      ("AirPods de María", "AirPods [name]"),
      ("Headset (Mary Jane's Galaxy Buds2 Pro)", "Headset [name] Galaxy [name] Pro)"),
      ("MacBook Pro Microphone", "MacBook Pro Microphone"),
      ("JB's Scarlett", "[name]"),
      // Nobody's: whole, and what the rig's rows read.
      ("Microphone (2- Scarlett 2i2 USB)", "Microphone (2- Scarlett 2i2 USB)"),
      ("VCamSample (Windows Virtual Camera)", "VCamSample (Windows Virtual Camera)"),
    ] {
      assert_eq!(device_label(label), logged);
    }
  }

  #[test]
  fn a_dependency_cannot_dump_an_event() {
    let dump = "signal_event taking too much time: Update { name: \"Mary\", ice_pwd: \"s3\" }";
    assert_eq!(bounded("livekit::rtc_engine", dump), "signal_event taking too much time [event dropped]");
    let long = "é".repeat(400);
    assert_eq!(bounded("libwebrtc", &long), format!("{} [cut]", "é".repeat(300)));
    assert_eq!(bounded("app_lib::voice", &long), long);
    assert_eq!(bounded("livekit", "connection lost"), "connection lost");
  }

  #[test]
  fn ordinary_lines_pass_unchanged() {
    for line in [
      "voice: session 3 connected in 812 ms (e2ee true, key index 0)",
      "voice: tile 4 at (10,20) 320x180 clipped to (10,20) 320x180, visible=true",
      "voice: media engine initialised and held in 41 ms, before this call's devices and echo settings",
      "voice: disconnect requested after 61234 ms",
      "voice: camera delivering 1280x720 format 420v (2)",
      "voice: pong at 10:11:12",
    ] {
      assert_eq!(r(line), line);
    }
  }

  #[test]
  fn summary_reads_numbers_and_never_identities() {
    let stats = serde_json::json!({
      "mic": { "published": true, "muted": false, "systemMuted": false },
      "roundTripMs": 43.0,
      "route": { "candidateType": "relay", "protocol": "udp", "relayProtocol": "tls" },
      "peers": [
        { "identity": "0193f2a4-7c1e-7b2a-9d3e-1f2a3b4c5d6e", "concealedSamples": 480, "samplesReceived": 48000 },
        { "identity": "someone", "concealedSamples": null, "samplesReceived": null }
      ],
      "native": { "tiles": 2, "drawn": 900, "dropped": 3, "skipped": 0 }
    });
    let line = call_summary_line(Some(&stats), 61_234);
    assert!(!line.contains("0193f2a4") && !line.contains("someone"), "{line}");
    assert!(line.contains("after 61 s"), "{line}");
    assert!(line.contains("route relay/udp via tls"), "{line}");
    assert!(line.contains("round trip 43 ms"), "{line}");
    assert!(line.contains("microphone open"), "{line}");
    assert!(line.contains("2 peer(s), concealed [1.0%, n/a]"), "{line}");
    assert!(line.contains("tiles 2 (drawn 900, dropped 3, skipped 0)"), "{line}");
    assert!(call_summary_line(None, 5_000).contains("no stats reading"));
  }

  #[test]
  fn stamps_are_utc_calendar_dates() {
    assert_eq!(civil_from_days(0), (1970, 1, 1));
    assert_eq!(civil_from_days(19_782), (2024, 2, 29));
    let at = UNIX_EPOCH + Duration::from_millis(1_766_139_072_345); // 2025-12-19T10:11:12.345Z
    assert_eq!(utc_stamp(at), "2025-12-19T10:11:12.345Z");
    assert_eq!(file_stamp(at), "2025-12-19-101112");
  }

  #[test]
  fn log_files_are_oldest_first_and_only_ours() {
    let dir = std::env::temp_dir().join(format!("wherry-shell-log-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    for name in [
      "wherry-release.log",
      "wherry-release_2026-12-18_10-00-00.log",
      "wherry-release_2026-12-17_10-00-00.log",
      "Wherry.log",
      "other.log",
    ] {
      fs::write(dir.join(name), "x").unwrap();
    }
    let names: Vec<String> =
      log_files(&dir).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
    assert_eq!(
      names,
      ["wherry-release_2026-12-17_10-00-00.log", "wherry-release_2026-12-18_10-00-00.log", "wherry-release.log"]
    );

    // Export: header, then ours oldest first, each line redacted again.
    fs::write(dir.join("wherry-release.log"), "a\npeer 0193f2a4-7c1e-7b2a-9d3e-1f2a3b4c5d6e left\n").unwrap();
    let dest = dir.join("out.txt");
    assert_eq!(write_export(&dest, &dir, "HEADER\n").unwrap(), 3);
    let text = fs::read_to_string(&dest).unwrap();
    assert!(text.starts_with("HEADER\n"), "{text}");
    let first = text.find("=== wherry-release_2026-12-17").unwrap();
    let last = text.find("=== wherry-release.log ===").unwrap();
    assert!(first < last, "{text}");
    assert!(!text.contains("0193f2a4") && text.contains("peer #"), "{text}");

    // Clear: rotated files gone, the active one empty, others untouched.
    assert_eq!(clear_logs(&dir).unwrap(), 3);
    assert_eq!(fs::metadata(dir.join("wherry-release.log")).unwrap().len(), 0);
    assert!(!dir.join("wherry-release_2026-12-17_10-00-00.log").exists());
    assert!(dir.join("Wherry.log").exists() && dir.join("other.log").exists());
    let empty = dir.join("empty");
    fs::create_dir_all(&empty).unwrap();
    assert_eq!(write_export(&dest, &empty, "H\n").unwrap(), 0);
    assert!(fs::read_to_string(&dest).unwrap().contains("no log yet"));
    fs::remove_dir_all(&dir).unwrap();
  }
}
