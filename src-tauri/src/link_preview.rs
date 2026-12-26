//! Fetching what a link preview is made of. Mechanism only, behind
//! `client/src/api/link-preview.ts`: whether to fetch, when, and what a
//! message carries are decided there.
//!
//! The sender's own device does this, because the server must never learn a
//! link and a browser cannot read another site (CORS). That means a person's
//! machine fetches an address that may have been pasted from anywhere, so the
//! rules are strict:
//!
//! - http and https, no credentials in the URL, the scheme's own port.
//! - Every address a name resolves to must be public, and the connection goes
//!   to exactly the addresses that were checked (a resolver that knows no
//!   others), so a second DNS answer cannot swap them.
//! - Redirects are followed by hand, each one checked as the first URL was,
//!   never from https down to http.
//! - No proxy. A proxy resolves names itself, which would leave the check
//!   above looking at an address nobody connects to. A network that only
//!   reaches the web through one gets no previews.
//! - No cookies, no referrer, a User-Agent that names nobody.
//! - One deadline for the whole job, and a byte limit on every body, counted
//!   after decompression.
//!
//! **Nothing here logs.** A URL, a host or a title is message content, and the
//! release log leaves the machine by export (`shell_log.rs`). Errors are fixed
//! words for the same reason: reqwest's own name the URL.
//!
//! Certificates are checked against Mozilla's roots compiled in, not the
//! system store, so that all five platforms behave the same and Android needs
//! no Java-side initialisation.

use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use url::{Host, Url};

const DEADLINE: Duration = Duration::from_secs(6);
const MAX_REDIRECTS: usize = 4;
const MAX_URL: usize = 2048;
const MAX_HTML: usize = 512 * 1024;
const MAX_IMAGE: usize = 5 * 1024 * 1024;
const MAX_TITLE: usize = 200;
const MAX_DESCRIPTION: usize = 300;
const MAX_SITE_NAME: usize = 80;
const USER_AGENT: &str = "Mozilla/5.0 (compatible; LinkPreview/1.0)";

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPreview {
  title: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  description: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  site_name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  image: Option<PreviewImage>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewImage {
  media_type: &'static str,
  /// base64. At most `MAX_IMAGE` bytes before encoding.
  data: String,
}

/// What a fetch may reach. A value rather than constants so the tests can
/// point it at a listener on loopback; a release build only ever constructs
/// `STRICT`.
#[derive(Clone, Copy)]
struct Policy {
  address_ok: fn(IpAddr) -> bool,
  default_ports_only: bool,
  deadline: Duration,
}

const STRICT: Policy = Policy {
  address_ok: is_public,
  default_ports_only: true,
  deadline: DEADLINE,
};

#[tauri::command]
pub async fn link_preview_fetch(url: String) -> Result<LinkPreview, String> {
  preview(&url, STRICT).await.map_err(str::to_string)
}

type Failure = &'static str;

async fn preview(url: &str, policy: Policy) -> Result<LinkPreview, Failure> {
  let deadline = Instant::now() + policy.deadline;
  if url.len() > MAX_URL {
    return Err("bad-url");
  }
  let url = Url::parse(url).map_err(|_| "bad-url")?;

  let page = fetch(url, Kind::Html, policy, deadline).await?;
  let html = decode_html(&page.body, page.content_type.as_deref());
  let meta = scan(&html);

  let title = first_text(&[meta.og_title, meta.twitter_title, meta.title], MAX_TITLE)
    .ok_or("no-preview")?;
  let description = first_text(
    &[meta.og_description, meta.twitter_description, meta.description],
    MAX_DESCRIPTION,
  );
  let site_name = first_text(&[meta.site_name], MAX_SITE_NAME);

  // A picture that cannot be had is a preview without one, never a failure.
  let image_url = meta
    .og_image
    .or(meta.twitter_image)
    .and_then(|raw| next_url(&page.url, raw.trim()).ok());
  let image = match image_url {
    Some(url) => fetch(url, Kind::Image, policy, deadline)
      .await
      .ok()
      .and_then(|fetched| {
        let media_type = sniff_image(&fetched.body)?;
        Some(PreviewImage {
          media_type,
          data: base64::engine::general_purpose::STANDARD.encode(&fetched.body),
        })
      }),
    None => None,
  };

  Ok(LinkPreview {
    title,
    description,
    site_name,
    image,
  })
}

// ---------------------------------------------------------------------------
// Where a request may go
// ---------------------------------------------------------------------------

fn check_url(url: &Url, policy: Policy) -> Result<(), Failure> {
  if url.scheme() != "http" && url.scheme() != "https" {
    return Err("bad-url");
  }
  if !url.username().is_empty() || url.password().is_some() {
    return Err("bad-url");
  }
  // `port()` is None for the scheme's own, so `https://x:443` passes and
  // `http://x:443` does not.
  if policy.default_ports_only && url.port().is_some() {
    return Err("bad-url");
  }
  if url.host().is_none() || url.as_str().len() > MAX_URL {
    return Err("bad-url");
  }
  Ok(())
}

/// Resolves a `Location` or `og:image` against the URL it came from. Never
/// from https down to http.
fn next_url(current: &Url, target: &str) -> Result<Url, Failure> {
  if target.is_empty() || target.len() > MAX_URL {
    return Err("bad-url");
  }
  let next = current.join(target).map_err(|_| "bad-url")?;
  if current.scheme() == "https" && next.scheme() != "https" {
    return Err("downgrade");
  }
  Ok(next)
}

/// The addresses a request to this URL may connect to: every one the name
/// resolves to, or none at all. A name with one public and one private address
/// is refused outright rather than filtered.
async fn resolve(url: &Url, policy: Policy, deadline: Instant) -> Result<Vec<IpAddr>, Failure> {
  let addresses = match url.host() {
    Some(Host::Ipv4(ip)) => vec![IpAddr::V4(ip)],
    Some(Host::Ipv6(ip)) => vec![IpAddr::V6(ip)],
    Some(Host::Domain(domain)) => lookup(domain.to_string(), remaining(deadline)?).await?,
    None => return Err("bad-url"),
  };
  if addresses.is_empty() || !addresses.iter().all(|ip| (policy.address_ok)(*ip)) {
    return Err("refused");
  }
  Ok(addresses)
}

/// `getaddrinfo` cannot be cancelled and has no deadline of its own, so it
/// runs on a thread that is waited on for as long as there is time.
async fn lookup(domain: String, wait: Duration) -> Result<Vec<IpAddr>, Failure> {
  tauri::async_runtime::spawn_blocking(move || {
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
      let found = (domain.as_str(), 0u16)
        .to_socket_addrs()
        .map(|addresses| addresses.map(|a| a.ip()).collect::<Vec<_>>());
      let _ = send.send(found);
    });
    match receive.recv_timeout(wait) {
      Ok(Ok(addresses)) => Ok(addresses),
      Ok(Err(_)) => Err("unreachable"),
      Err(_) => Err("timeout"),
    }
  })
  .await
  .map_err(|_| "unreachable")?
}

fn is_public(ip: IpAddr) -> bool {
  match ip {
    IpAddr::V4(v4) => is_public_v4(v4),
    IpAddr::V6(v6) => is_public_v6(v6),
  }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
  let [a, b, c, d] = ip.octets();
  !(a == 0 // "this network", the unspecified address included
    || a == 10
    || a == 127
    || (a == 100 && (64..128).contains(&b)) // carrier-grade NAT
    || (a == 169 && b == 254) // link-local, cloud metadata included
    || (a == 172 && (16..32).contains(&b))
    || (a == 192 && b == 0 && c == 0) // IETF protocol assignments
    || (a == 192 && b == 0 && c == 2) // documentation
    || (a == 192 && b == 88 && c == 99) // 6to4 relay anycast
    || (a == 192 && b == 168)
    || (a == 198 && (b == 18 || b == 19)) // benchmarking
    || (a == 198 && b == 51 && c == 100) // documentation
    || (a == 203 && b == 0 && c == 113) // documentation
    || a >= 224 // multicast, reserved, broadcast
    || [a, b, c, d] == [168, 63, 129, 16]) // a cloud host's own service address
}

/// An allow-list: only global unicast (`2000::/3`) is public, which leaves out
/// loopback, unspecified, link-local, unique-local, site-local, multicast and
/// discard without naming them. The forms that carry an IPv4 address are
/// judged by the address they carry.
fn is_public_v6(ip: Ipv6Addr) -> bool {
  let s = ip.segments();
  let embedded = |high: u16, low: u16| {
    let [a, b] = high.to_be_bytes();
    let [c, d] = low.to_be_bytes();
    is_public_v4(Ipv4Addr::new(a, b, c, d))
  };
  // IPv4-mapped, and NAT64's well-known prefix, which is how an IPv6-only
  // phone network reaches an IPv4-only site.
  if s[..5] == [0, 0, 0, 0, 0] && s[5] == 0xffff {
    return embedded(s[6], s[7]);
  }
  if s[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
    return embedded(s[6], s[7]);
  }
  if s[0] & 0xe000 != 0x2000 {
    return false;
  }
  if s[0] == 0x2002 {
    return embedded(s[1], s[2]); // 6to4
  }
  !((s[0] == 0x2001 && s[1] < 0x0200) // protocol assignments: Teredo, benchmarking, ORCHID
    || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
    || (s[0] == 0x3fff && s[1] < 0x1000)) // documentation
}

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

/// Answers every name with the addresses already checked. A name reqwest asks
/// about that nobody checked cannot be looked up, because nothing here looks
/// anything up.
struct Pinned(Vec<IpAddr>);

impl Resolve for Pinned {
  fn resolve(&self, _name: Name) -> Resolving {
    // Port 0 is replaced by the URL's own.
    let addresses: Vec<SocketAddr> = self.0.iter().map(|ip| SocketAddr::new(*ip, 0)).collect();
    Box::pin(async move { Ok(Box::new(addresses.into_iter()) as Addrs) })
  }
}

fn client(addresses: Vec<IpAddr>, timeout: Duration) -> Result<reqwest::Client, Failure> {
  // The provider is named rather than taken from the process default: this
  // must work on a phone, where nothing else installs one.
  // Deprecated only for lacking post-quantum key exchange. The alternative is
  // aws-lc, a second large C library in a process that already carries
  // BoringSSL, and ring is what the updater uses.
  #[allow(deprecated)]
  let provider = rustls::crypto::ring::default_provider();
  let tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
  .with_safe_default_protocol_versions()
  .map_err(|_| "tls")?
  .with_root_certificates(rustls::RootCertStore {
    roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
  })
  .with_no_client_auth();

  reqwest::Client::builder()
    .tls_backend_preconfigured(tls)
    .dns_resolver(Pinned(addresses))
    .redirect(reqwest::redirect::Policy::none())
    .no_proxy()
    .referer(false)
    .http1_only()
    .user_agent(USER_AGENT)
    .timeout(timeout)
    .build()
    .map_err(|_| "tls")
}

fn remaining(deadline: Instant) -> Result<Duration, Failure> {
  let left = deadline.saturating_duration_since(Instant::now());
  if left.is_zero() {
    return Err("timeout");
  }
  Ok(left)
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
  Html,
  Image,
}

struct Fetched {
  /// Where the body really came from, after redirects.
  url: Url,
  content_type: Option<String>,
  body: Vec<u8>,
}

async fn fetch(
  mut url: Url,
  kind: Kind,
  policy: Policy,
  deadline: Instant,
) -> Result<Fetched, Failure> {
  for _ in 0..=MAX_REDIRECTS {
    check_url(&url, policy)?;
    let addresses = resolve(&url, policy, deadline).await?;
    let (accept, encoding) = match kind {
      Kind::Html => ("text/html,application/xhtml+xml", "gzip"),
      Kind::Image => ("image/jpeg,image/png,image/webp,image/gif", "identity"),
    };
    let response = client(addresses, remaining(deadline)?)?
      .get(url.clone())
      .header(reqwest::header::ACCEPT, accept)
      .header(reqwest::header::ACCEPT_ENCODING, encoding)
      .send()
      .await
      .map_err(|_| "unreachable")?;

    let status = response.status().as_u16();
    let header = |name: reqwest::header::HeaderName| {
      response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
    };
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
      let location = header(reqwest::header::LOCATION).ok_or("status")?;
      url = next_url(&url, &location)?;
      continue;
    }
    if status != 200 {
      return Err("status");
    }

    let content_type = header(reqwest::header::CONTENT_TYPE);
    let essence = content_type
      .as_deref()
      .and_then(|value| value.split(';').next())
      .map(|value| value.trim().to_ascii_lowercase())
      .unwrap_or_default();
    let wanted: &[&str] = match kind {
      Kind::Html => &["text/html", "application/xhtml+xml"],
      Kind::Image => &["image/jpeg", "image/png", "image/webp", "image/gif"],
    };
    if !wanted.contains(&essence.as_str()) {
      return Err("type");
    }
    let gzip = match header(reqwest::header::CONTENT_ENCODING)
      .map(|value| value.trim().to_ascii_lowercase())
      .as_deref()
    {
      None | Some("" | "identity") => false,
      Some("gzip" | "x-gzip") if kind == Kind::Html => true,
      Some(_) => return Err("encoding"),
    };

    let body = read(response, kind, gzip).await?;
    return Ok(Fetched {
      url,
      content_type,
      body,
    });
  }
  Err("redirects")
}

/// Keeps the first `limit` bytes and then refuses, which is what stops a
/// small gzip body from expanding without end.
struct Capped {
  bytes: Vec<u8>,
  limit: usize,
}

impl Write for Capped {
  fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
    let take = data.len().min(self.limit - self.bytes.len());
    self.bytes.extend_from_slice(&data[..take]);
    Ok(take)
  }

  fn flush(&mut self) -> std::io::Result<()> {
    Ok(())
  }
}

/// Reads a body as it arrives. A page is cut at the limit, or wherever the
/// deadline or a broken connection stopped it, since what is wanted is near
/// the top. A picture is whole or nothing.
async fn read(mut response: reqwest::Response, kind: Kind, gzip: bool) -> Result<Vec<u8>, Failure> {
  let limit = match kind {
    Kind::Html => MAX_HTML,
    Kind::Image => MAX_IMAGE,
  };
  let out = Capped {
    bytes: Vec::new(),
    limit,
  };
  let mut plain = None;
  let mut zipped = None;
  if gzip {
    zipped = Some(flate2::write::GzDecoder::new(out));
  } else {
    plain = Some(out);
  }
  let mut received = 0usize;

  loop {
    let chunk = match response.chunk().await {
      Ok(Some(chunk)) => chunk,
      Ok(None) => break,
      Err(_) if kind == Kind::Html && received > 0 => break,
      Err(_) => return Err("unreachable"),
    };
    received = received.saturating_add(chunk.len());
    let full = match (&mut plain, &mut zipped) {
      (Some(out), _) => out.write_all(&chunk).is_err(),
      (_, Some(decoder)) => decoder.write_all(&chunk).is_err(),
      _ => true,
    };
    // `full` is also a corrupt gzip stream; what came before it still counts.
    if kind == Kind::Image && (full || received > limit) {
      return Err("too-large");
    }
    if full || received >= limit {
      break;
    }
  }

  Ok(match (plain, zipped) {
    (Some(out), _) => out.bytes,
    (_, Some(mut decoder)) => {
      // Pushes out what the decoder still holds; a cut stream is fine.
      let _ = decoder.flush();
      std::mem::take(&mut decoder.get_mut().bytes)
    }
    _ => Vec::new(),
  })
}

/// By content, because the header is the sender's claim.
fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
  if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
    Some("image/jpeg")
  } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
    Some("image/png")
  } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
    Some("image/gif")
  } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
    Some("image/webp")
  } else {
    None
  }
}

// ---------------------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------------------
//
// A scanner for the dozen tags wanted, not an HTML parser. It moves forward
// only, so a hostile page costs its length and no more.

/// The header's charset, else the page's own declaration, else UTF-8. A byte
/// order mark overrides both (`Encoding::decode` does that itself).
fn decode_html(bytes: &[u8], content_type: Option<&str>) -> String {
  let encoding = content_type
    .and_then(|value| charset_in(value.as_bytes()))
    .or_else(|| charset_in(&bytes[..bytes.len().min(4096)]))
    .unwrap_or(encoding_rs::UTF_8);
  encoding.decode(bytes).0.into_owned()
}

fn charset_in(haystack: &[u8]) -> Option<&'static encoding_rs::Encoding> {
  let start = find_ci(haystack, 0, b"charset=")? + b"charset=".len();
  let label: Vec<u8> = haystack[start..]
    .iter()
    .skip_while(|b| matches!(b, b'"' | b'\'' | b' '))
    .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.'))
    .take(40)
    .copied()
    .collect();
  encoding_rs::Encoding::for_label(&label)
}

/// Case-insensitive search for an ASCII needle that begins with a byte that
/// has no case, or for any short needle.
fn find_ci(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
  haystack
    .get(from..)?
    .windows(needle.len())
    .position(|window| window.eq_ignore_ascii_case(needle))
    .map(|at| at + from)
}

#[derive(Default)]
struct Meta {
  title: Option<String>,
  og_title: Option<String>,
  twitter_title: Option<String>,
  description: Option<String>,
  og_description: Option<String>,
  twitter_description: Option<String>,
  site_name: Option<String>,
  og_image: Option<String>,
  twitter_image: Option<String>,
}

#[derive(Default)]
struct Attributes<'a> {
  property: Option<&'a str>,
  name: Option<&'a str>,
  content: Option<&'a str>,
}

/// Reads a tag's attributes from just after its name, answering where the tag
/// ends. An unterminated quote or tag ends at the end of the input.
fn attributes(html: &str, mut at: usize) -> (Attributes<'_>, usize) {
  let bytes = html.as_bytes();
  let end = bytes.len();
  let mut found = Attributes::default();
  let skip_space = |mut at: usize| {
    while at < end && bytes[at].is_ascii_whitespace() {
      at += 1;
    }
    at
  };
  // Every index sliced at below is next to an ASCII byte or an end, so it is
  // a character boundary.
  loop {
    at = skip_space(at);
    if at >= end {
      return (found, end);
    }
    match bytes[at] {
      b'>' => return (found, at + 1),
      b'/' | b'=' | b'"' | b'\'' => {
        at += 1;
        continue;
      }
      _ => {}
    }
    let name_start = at;
    while at < end && !bytes[at].is_ascii_whitespace() && !matches!(bytes[at], b'=' | b'>' | b'/') {
      at += 1;
    }
    let name = &html[name_start..at];
    at = skip_space(at);
    if at >= end || bytes[at] != b'=' {
      continue;
    }
    at = skip_space(at + 1);
    let value = if at < end && matches!(bytes[at], b'"' | b'\'') {
      let quote = bytes[at];
      let start = at + 1;
      let close = bytes[start..]
        .iter()
        .position(|b| *b == quote)
        .map_or(end, |n| start + n);
      at = (close + 1).min(end);
      &html[start..close]
    } else {
      let start = at;
      while at < end && !bytes[at].is_ascii_whitespace() && bytes[at] != b'>' {
        at += 1;
      }
      &html[start..at]
    };
    if name.eq_ignore_ascii_case("property") {
      found.property = Some(value);
    } else if name.eq_ignore_ascii_case("name") {
      found.name = Some(value);
    } else if name.eq_ignore_ascii_case("content") {
      found.content = Some(value);
    }
  }
}

fn scan(html: &str) -> Meta {
  let bytes = html.as_bytes();
  let mut meta = Meta::default();
  let mut at = 0;

  while let Some(open) = bytes
    .get(at..)
    .and_then(|rest| rest.iter().position(|b| *b == b'<'))
    .map(|n| n + at)
  {
    if bytes[open..].starts_with(b"<!--") {
      at = find_ci(bytes, open + 4, b"-->").map_or(bytes.len(), |n| n + 3);
      continue;
    }
    let mut name_end = open + 1;
    while name_end < bytes.len() && bytes[name_end].is_ascii_alphanumeric() {
      name_end += 1;
    }
    if name_end == open + 1 {
      at = open + 1;
      continue;
    }
    let name = html[open + 1..name_end].to_ascii_lowercase();
    let (found, end) = attributes(html, name_end);
    at = end;

    match name.as_str() {
      "meta" => {
        let (Some(key), Some(content)) = (found.property.or(found.name), found.content) else {
          continue;
        };
        let slot = match key.to_ascii_lowercase().as_str() {
          "og:title" => &mut meta.og_title,
          "og:description" => &mut meta.og_description,
          "og:site_name" => &mut meta.site_name,
          "og:image" | "og:image:url" | "og:image:secure_url" => &mut meta.og_image,
          "twitter:title" => &mut meta.twitter_title,
          "twitter:description" => &mut meta.twitter_description,
          "twitter:image" | "twitter:image:src" => &mut meta.twitter_image,
          "description" => &mut meta.description,
          _ => continue,
        };
        // The first of each wins.
        if slot.is_none() && !content.trim().is_empty() {
          *slot = Some(decode_entities(content));
        }
      }
      "title" | "script" | "style" | "noscript" | "template" | "svg" | "textarea" => {
        // Their insides are not markup to read: skip to the closing tag.
        let close = format!("</{name}");
        let stop = find_ci(bytes, end, close.as_bytes()).unwrap_or(bytes.len());
        if name == "title" && meta.title.is_none() {
          meta.title = Some(decode_entities(&html[end..stop]));
        }
        at = stop;
      }
      // The head is where these belong. Some sites put theirs in the body, so
      // carry on only while there is still no Open Graph title.
      "body" if meta.og_title.is_some() => break,
      _ => {}
    }
  }
  meta
}

fn decode_entities(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut rest = text;
  while let Some(at) = rest.find('&') {
    out.push_str(&rest[..at]);
    rest = &rest[at..];
    // The longest reference read is `&#x10FFFF;`.
    let semicolon = rest.bytes().take(12).position(|b| b == b';');
    match semicolon.and_then(|end| Some((entity(&rest[1..end])?, end))) {
      Some((character, end)) => {
        out.push(character);
        rest = &rest[end + 1..];
      }
      None => {
        out.push('&');
        rest = &rest[1..];
      }
    }
  }
  out.push_str(rest);
  out
}

fn entity(name: &str) -> Option<char> {
  if let Some(number) = name.strip_prefix('#') {
    let code = match number.strip_prefix(['x', 'X']) {
      Some(hex) => u32::from_str_radix(hex, 16).ok()?,
      None => number.parse().ok()?,
    };
    return char::from_u32(code);
  }
  Some(match name {
    "amp" => '&',
    "lt" => '<',
    "gt" => '>',
    "quot" => '"',
    "apos" => '\'',
    "nbsp" => ' ',
    "ndash" => '–',
    "mdash" => '—',
    "hellip" => '…',
    "lsquo" => '‘',
    "rsquo" => '’',
    "ldquo" => '“',
    "rdquo" => '”',
    "laquo" => '«',
    "raquo" => '»',
    "middot" => '·',
    "bull" => '•',
    "copy" => '©',
    "reg" => '®',
    "trade" => '™',
    "eacute" => 'é',
    "egrave" => 'è',
    "agrave" => 'à',
    "aacute" => 'á',
    "ouml" => 'ö',
    "uuml" => 'ü',
    "auml" => 'ä',
    "ntilde" => 'ñ',
    "ccedil" => 'ç',
    _ => return None,
  })
}

/// One line of plain text, at most `max` characters: whitespace collapsed,
/// control and direction-changing characters gone. The joiners stay, since
/// emoji are built with them.
fn clean(text: &str, max: usize) -> String {
  let mut out = String::new();
  let mut count = 0;
  let mut space = false;
  for c in text.chars() {
    if c.is_whitespace() {
      space = !out.is_empty();
      continue;
    }
    if c.is_control()
      || matches!(c, '\u{061c}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
        | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
    {
      continue;
    }
    if count + usize::from(space) >= max {
      break;
    }
    if space {
      out.push(' ');
      count += 1;
      space = false;
    }
    out.push(c);
    count += 1;
  }
  out
}

fn first_text(candidates: &[Option<String>], max: usize) -> Option<String> {
  candidates
    .iter()
    .flatten()
    .map(|text| clean(text, max))
    .find(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::io::Read;
  use std::net::TcpListener;
  use std::sync::atomic::{AtomicUsize, Ordering};

  fn run(url: &str, policy: Policy) -> Result<LinkPreview, Failure> {
    tauri::async_runtime::block_on(preview(url, policy))
  }

  /// Loopback only, any port: enough to reach the listener below and nothing
  /// else.
  const LOCAL: Policy = Policy {
    address_ok: |ip| ip == IpAddr::V4(Ipv4Addr::LOCALHOST),
    default_ports_only: false,
    deadline: Duration::from_secs(5),
  };

  /// Serves `answer(path)` for every connection, counting them.
  fn serve(
    answer: impl Fn(&str) -> Vec<u8> + Send + 'static,
  ) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let hits = Arc::new(AtomicUsize::new(0));
    let counted = hits.clone();
    std::thread::spawn(move || {
      for stream in listener.incoming() {
        let Ok(mut stream) = stream else { break };
        counted.fetch_add(1, Ordering::SeqCst);
        let mut request = [0u8; 4096];
        let n = stream.read(&mut request).unwrap_or(0);
        let request = String::from_utf8_lossy(&request[..n]).into_owned();
        let lower = request.to_ascii_lowercase();
        assert!(!lower.contains("\r\ncookie:") && !lower.contains("\r\nreferer:"));
        assert!(request.contains("LinkPreview/1.0"));
        let path = request.split_whitespace().nth(1).unwrap_or("/");
        let _ = stream.write_all(&answer(path));
      }
    });
    (base, hits)
  }

  fn reply(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
    let mut out = format!(
      "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
      body.len()
    )
    .into_bytes();
    out.extend_from_slice(body);
    out
  }

  fn html(body: &str) -> Vec<u8> {
    reply("200 OK", "Content-Type: text/html\r\n", body.as_bytes())
  }

  fn redirect(to: &str) -> Vec<u8> {
    reply("302 Found", &format!("Location: {to}\r\n"), b"")
  }

  const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

  #[test]
  fn addresses() {
    for ip in [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254",
      "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.1", "192.88.99.1", "192.168.1.1",
      "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1",
      "255.255.255.255", "168.63.129.16", "::", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
      "::ffff:169.254.169.254", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe",
      "64:ff9b:1::1", "100::1", "2001::1", "2001:2::1", "2001:db8::1", "2002:7f00:1::1",
      "2002:c0a8:101::1", "3fff::1", "5f00::1", "fc00::1", "fd12:3456::1", "fe80::1", "fec0::1",
      "ff02::1",
    ] {
      assert!(!is_public(ip.parse().unwrap()), "{ip} must be refused");
    }
    for ip in [
      "1.1.1.1", "8.8.8.8", "93.184.215.14", "100.63.255.255", "100.128.0.1", "172.15.0.1",
      "172.32.0.1", "192.0.1.1", "198.20.0.1", "223.255.255.254", "::ffff:8.8.8.8",
      "64:ff9b::808:808", "2002:808:808::1", "2001:4860:4860::8888", "2606:4700::1111",
      "2a00:1450:4001::200e",
    ] {
      assert!(is_public(ip.parse().unwrap()), "{ip} must be allowed");
    }
  }

  #[test]
  fn urls() {
    let ok = |text: &str| Url::parse(text).map(|url| check_url(&url, STRICT).is_ok());
    for url in ["http://example.com/", "https://example.com:443/a?b#c", "http://example.com:80"] {
      assert_eq!(ok(url), Ok(true), "{url}");
    }
    for url in [
      "ftp://example.com/",
      "file:///etc/passwd",
      "data:text/html,hi",
      "https://user@example.com/",
      "https://user:pass@example.com/",
      "http://example.com:8080/",
      "http://example.com:443/",
    ] {
      assert_eq!(ok(url), Ok(false), "{url}");
    }
    let https = Url::parse("https://example.com/a/b").unwrap();
    assert_eq!(next_url(&https, "http://example.com/"), Err("downgrade"));
    assert_eq!(next_url(&https, "../c").unwrap().as_str(), "https://example.com/c");
    assert_eq!(next_url(&https, "//other.example/x").unwrap().scheme(), "https");
    // Every spelling of a loopback address is one address once parsed.
    for url in ["http://2130706433/", "http://0x7f.1/", "http://127.1/", "http://[::1]/"] {
      assert!(matches!(run(url, STRICT), Err("refused")), "{url}");
    }
  }

  #[test]
  fn a_name_that_resolves_to_loopback_is_refused() {
    assert!(matches!(run("http://localhost/", STRICT), Err("refused")));
  }

  #[test]
  fn strict_never_connects_to_the_listener() {
    let (base, hits) = serve(|_| html("<title>x</title>"));
    // The port rule alone would refuse it, so lift that and keep the guard.
    let policy = Policy {
      default_ports_only: false,
      ..STRICT
    };
    assert!(matches!(run(&base, policy), Err("refused")));
    assert_eq!(hits.load(Ordering::SeqCst), 0);
  }

  #[test]
  fn reads_a_page_and_its_picture_through_redirects() {
    let (base, _) = serve(|path| match path {
      "/" => redirect("/a/page"),
      "/a/page" => html(
        "<html><head><title>Plain</title><meta property=\"og:title\" content=\"A &amp; B\">\
         <meta name='description' content='Line\none'><meta property=og:site_name content=Site>\
         <meta property=\"og:image\" content=\"pic.png\"></head></html>",
      ),
      "/a/pic.png" => reply("200 OK", "Content-Type: image/png\r\n", PNG),
      _ => reply("404 Not Found", "", b""),
    });
    let found = run(&base, LOCAL).unwrap();
    assert_eq!(found.title, "A & B");
    assert_eq!(found.description.as_deref(), Some("Line one"));
    assert_eq!(found.site_name.as_deref(), Some("Site"));
    assert_eq!(found.image.unwrap().media_type, "image/png");
  }

  #[test]
  fn a_redirect_is_checked_like_the_first_address() {
    for target in [
      "http://127.0.0.2/",
      "http://10.0.0.1/",
      "http://[::1]/",
      "http://localhost.invalid/",
      "file:///etc/passwd",
      "http://a:b@127.0.0.1/",
    ] {
      let (base, hits) = serve(move |_| redirect(target));
      assert!(run(&base, LOCAL).is_err(), "{target}");
      assert_eq!(hits.load(Ordering::SeqCst), 1, "{target}");
    }
  }

  #[test]
  fn four_redirects_and_no_more() {
    let (base, hits) = serve(|_| redirect("/again"));
    assert!(matches!(run(&base, LOCAL), Err("redirects")));
    assert_eq!(hits.load(Ordering::SeqCst), 5);
  }

  #[test]
  fn a_picture_that_is_wrong_is_left_out() {
    let (base, _) = serve(|path| match path {
      "/lying" => reply("200 OK", "Content-Type: image/png\r\n", b"<svg/>"),
      "/huge" => {
        let mut body = PNG.to_vec();
        body.resize(MAX_IMAGE + 1, 0);
        reply("200 OK", "Content-Type: image/png\r\n", &body)
      }
      "/svg" => reply("200 OK", "Content-Type: image/svg+xml\r\n", b"<svg/>"),
      other => html(&format!(
        "<title>t</title><meta property=og:image content=\"/{}\">",
        other.trim_start_matches("/page-")
      )),
    });
    for name in ["lying", "huge", "svg", "missing-but-html"] {
      let found = run(&format!("{base}/page-{name}"), LOCAL).unwrap();
      assert!(found.image.is_none(), "{name}");
    }
  }

  #[test]
  fn limits_on_a_page() {
    let gzip = |text: String| {
      let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
      encoder.write_all(text.as_bytes()).unwrap();
      reply(
        "200 OK",
        "Content-Type: text/html\r\nContent-Encoding: gzip\r\n",
        &encoder.finish().unwrap(),
      )
    };
    let padding = " ".repeat(4 * MAX_HTML);
    let (base, _) = serve(move |path| match path {
      "/early" => html(&format!("<title>early</title>{padding}")),
      "/late" => html(&format!("{padding}<title>late</title>")),
      "/zip" => gzip("<title>zipped</title>".to_string()),
      "/bomb" => gzip(format!("{padding}<title>late</title>")),
      "/text" => reply("200 OK", "Content-Type: text/plain\r\n", b"<title>no</title>"),
      _ => reply("500 Oh", "Content-Type: text/html\r\n", b"<title>no</title>"),
    });
    let title = |path: &str| run(&format!("{base}{path}"), LOCAL).map(|p| p.title);
    assert_eq!(title("/early").as_deref(), Ok("early"));
    assert_eq!(title("/late"), Err("no-preview"));
    assert_eq!(title("/zip").as_deref(), Ok("zipped"));
    assert_eq!(title("/bomb"), Err("no-preview"));
    assert_eq!(title("/text"), Err("type"));
    assert_eq!(title("/broken"), Err("status"));
  }

  #[test]
  fn a_silent_server_meets_the_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let policy = Policy {
      deadline: Duration::from_millis(400),
      ..LOCAL
    };
    let started = Instant::now();
    assert!(run(&url, policy).is_err());
    assert!(started.elapsed() < Duration::from_secs(3));
    drop(listener);
  }

  #[test]
  fn hostile_markup_neither_panics_nor_hangs() {
    let started = Instant::now();
    for text in [
      "<",
      "<meta",
      "<meta content=\"",
      "<meta content='é",
      "<!--",
      "<title>",
      "<script><meta property=og:title content=no>",
      "&#xFFFFFFFF; &#1234567890123; &unknown; & é&é;",
      "<é><meta é=é>",
    ] {
      let meta = scan(&decode_entities(text));
      assert!(meta.og_title.is_none(), "{text}");
    }
    for unit in ["<", "<a ", "<!-", "<div>", "&", "<svg>", "<meta a=\"", "</"] {
      let huge = unit.repeat(MAX_HTML / unit.len());
      scan(&huge);
      decode_entities(&huge);
      clean(&huge, MAX_TITLE);
    }
    assert!(started.elapsed() < Duration::from_secs(20));
  }

  /// The one path the listener cannot reach: TLS, with the strict policy.
  /// By hand: `cargo test --lib link_preview -- --ignored`.
  #[test]
  #[ignore = "needs the internet"]
  fn reaches_a_real_https_page() {
    assert_eq!(run("https://example.com/", STRICT).unwrap().title, "Example Domain");
    for url in ["https://expired.badssl.com/", "https://wrong.host.badssl.com/"] {
      assert!(matches!(run(url, STRICT), Err("unreachable")), "{url}");
    }
  }

  #[test]
  fn charsets_and_cleaning() {
    let latin = b"<meta charset=\"iso-8859-1\"><title>caf\xe9</title>";
    assert_eq!(scan(&decode_html(latin, None)).title.as_deref(), Some("café"));
    let header = decode_html(b"caf\xe9", Some("text/html; charset=windows-1252"));
    assert_eq!(header, "café");
    assert_eq!(clean("  a\u{202e}\u{0007} \n b\u{200d}c ", 200), "a b\u{200d}c");
    assert_eq!(clean("ééé ééé", 4), "ééé");
    assert_eq!(clean(&"x".repeat(500), 200).chars().count(), 200);
  }
}
