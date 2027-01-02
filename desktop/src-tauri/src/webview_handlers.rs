use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, State, Webview, WebviewWindow};
use url::Url;

use crate::desktop_runtime::DesktopRuntime;
use crate::notifications::ensure_allowed_notification_window;
use crate::security::{
    assert_not_reparse_or_symlink, has_control_chars, hydra_home_dir, is_sandboxed_service_env,
    open_validated_url_in_browser,
};
#[cfg(unix)]
use crate::window_state::UNIX_O_NOFOLLOW;

pub const MAX_DOWNLOAD_BYTES: usize = 10 * 1024 * 1024; // 10 MiB
/// Exact standard RFC 4648 base64 encoded length for `MAX_DOWNLOAD_BYTES` (ceil(10 MiB / 3) * 4).
pub const MAX_DOWNLOAD_BASE64_BYTES: usize = 13_981_016;
pub const MAX_DOWNLOAD_FILENAME_CHARS: usize = 128;
pub const MAX_EXTERNAL_URL_BYTES: usize = 4096;
pub const MAX_MAILTO_URL_BYTES: usize = 2048;
pub const MAX_MIME_TYPE_BYTES: usize = 128;
pub const DEFAULT_DOWNLOAD_FILENAME: &str = "hydra-download";
const MAX_COLLISION_ATTEMPTS: usize = 1000;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct SaveDesktopDownloadPayload {
    pub filename: String,
    pub data_base64: String,
    #[serde(default)]
    pub mime_type: Option<String>,
}

/// Strictly percent-decodes a `mailto:` component (or query value, treating `+` literally when
/// `plus_as_space` is false), rejecting malformed `%` escapes (incomplete or non-hex), invalid
/// UTF-8 sequences, and any decoded control characters / CRLF / NUL.
fn has_invalid_or_control_percent_encoding(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return true;
            }
            let Some(hi) = (bytes[i + 1] as char).to_digit(16) else {
                return true;
            };
            let Some(lo) = (bytes[i + 2] as char).to_digit(16) else {
                return true;
            };
            decoded.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    match std::str::from_utf8(&decoded) {
        Ok(text) => text.chars().any(char::is_control),
        Err(_) => true,
    }
}

/// Validates whether a URL is safe to hand off to the OS default browser or mail client.
/// Strictly permits ONLY `https://` (with host, no userinfo) and hardened `mailto:`
/// (`len <= 2048`, no fragment, no CRLF/control chars or malformed `%` escapes in path/query,
/// non-empty recipient without leading `-`, and query keys strictly whitelisted to
/// `subject`/`body`/`cc`/`bcc`, rejecting `attach`/`attachment`).
pub(crate) fn is_safe_external_open_url(url: &Url) -> bool {
    let raw = url.as_str();
    if raw.is_empty()
        || raw.len() > MAX_EXTERNAL_URL_BYTES
        || raw.starts_with('-')
        || has_control_chars(raw)
    {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "https" => url.host_str().is_some(),
        "mailto" => {
            if raw.len() > MAX_MAILTO_URL_BYTES
                || url.host_str().is_some()
                || url.fragment().is_some()
            {
                return false;
            }
            let target = url.path().trim();
            if target.is_empty()
                || target.starts_with('-')
                || has_invalid_or_control_percent_encoding(target)
            {
                return false;
            }
            if let Some(raw_q) = url.query() {
                if has_invalid_or_control_percent_encoding(raw_q) {
                    return false;
                }
                for (k, v) in url.query_pairs() {
                    let key_lower = k.to_ascii_lowercase();
                    if !matches!(key_lower.as_str(), "subject" | "body" | "cc" | "bcc") {
                        return false;
                    }
                    if has_control_chars(&v) {
                        return false;
                    }
                }
            }
            true
        }
        _ => false,
    }
}

/// Handles `target="_blank"` / `window.open(...)` requests from any Hydra WebView window.
/// Always denies spawning uncontrolled popup WebViews and opens only validated `https://`
/// and `mailto:` URLs in the OS default handler (suppressed in sandboxed test runs).
pub(crate) fn handle_new_window_request(url: &Url) -> NewWindowResponse<tauri::Wry> {
    if is_safe_external_open_url(url) && !is_sandboxed_service_env() {
        let external = url.as_str().to_string();
        std::thread::spawn(move || {
            let _ = open_validated_url_in_browser(&external);
        });
    }
    NewWindowResponse::Deny
}

/// Returns true ONLY for downloads originating from the `"main"` window against the active
/// local Desktop Gateway (`http://127.0.0.1:<active_port>/...`) or a `blob:` URL whose nested
/// origin passes `is_allowed_main_window_navigation`. The `"tools"` window is unconditionally denied.
pub(crate) fn is_allowed_download_request(
    window_label: &str,
    url: &Url,
    active_gateway_port: Option<u16>,
) -> bool {
    if window_label != "main" {
        return false;
    }
    is_allowed_download_url(url, active_gateway_port)
}

/// Returns true ONLY for downloads originating from the active local Desktop Gateway
/// (`http://127.0.0.1:<active_port>/...`) or a `blob:` URL whose inner origin passes
/// `is_allowed_main_window_navigation(&inner, active_gateway_port)`.
pub(crate) fn is_allowed_download_url(url: &Url, active_gateway_port: Option<u16>) -> bool {
    let Some(active_port) = active_gateway_port.filter(|&p| p >= 1024) else {
        return false;
    };
    if has_control_chars(url.as_str()) {
        return false;
    }
    match url.scheme() {
        "http" => {
            url.username().is_empty()
                && url.password().is_none()
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(active_port)
        }
        "blob" => {
            let Ok(inner) = Url::parse(url.path()) else {
                return false;
            };
            crate::is_allowed_main_window_navigation(&inner, Some(active_port))
        }
        _ => false,
    }
}

fn is_windows_reserved_device_name(stem: &str) -> bool {
    let upper = stem.trim().to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn split_stem_and_ext(name: &str) -> (&str, &str) {
    if let Some(dot_idx) = name.rfind('.') {
        if dot_idx > 0 && dot_idx + 1 < name.len() {
            let ext = &name[dot_idx..];
            if ext.chars().count() <= 16 && ext.chars().skip(1).all(|c| c.is_ascii_alphanumeric()) {
                return (&name[..dot_idx], ext);
            }
        }
    }
    (name, "")
}

fn truncate_filename_preserving_ext(name: &str, max_chars: usize) -> String {
    if name.chars().count() <= max_chars {
        return name.to_string();
    }
    let (stem, ext) = split_stem_and_ext(name);
    let ext_len = ext.chars().count();
    if !ext.is_empty() && ext_len < max_chars {
        let keep_stem: String = stem.chars().take(max_chars - ext_len).collect();
        let trimmed_stem = keep_stem.trim_end_matches(['.', ' ']);
        if !trimmed_stem.is_empty() {
            return format!("{trimmed_stem}{ext}");
        }
    }
    name.chars().take(max_chars).collect()
}

/// Strictly sanitizes a suggested download filename:
/// - extracts only the final path segment across both `/` and `\`
/// - rejects `.` / `..` traversal leaves
/// - strips NUL, control characters, and Windows-illegal characters
/// - collapses `..` sequences and trims leading/trailing dots & whitespace (no hidden dotfiles)
/// - neutralizes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1-9`, `LPT1-9`)
/// - truncates cleanly on UTF-8 char boundaries to `<= 128` chars
/// - falls back to `"hydra-download"` when empty.
pub(crate) fn sanitize_download_filename(raw: &str) -> String {
    let trimmed_raw = raw.trim();
    if trimmed_raw.is_empty() {
        return DEFAULT_DOWNLOAD_FILENAME.to_string();
    }

    // Take the final path component across both POSIX `/` and Windows `\` separators.
    let last_segment = trimmed_raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    if last_segment.is_empty() || last_segment == "." || last_segment == ".." {
        return DEFAULT_DOWNLOAD_FILENAME.to_string();
    }

    // Strip NUL, control chars, and cross-platform forbidden filename characters.
    let mut cleaned = String::with_capacity(last_segment.len());
    for ch in last_segment.chars() {
        if ch == '\0'
            || ch.is_control()
            || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        {
            continue;
        }
        cleaned.push(ch);
    }

    // Eliminate any embedded ".." sequences and strip leading/trailing dots and spaces.
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", ".");
    }
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if cleaned.is_empty() {
        return DEFAULT_DOWNLOAD_FILENAME.to_string();
    }

    // Neutralize Windows reserved device names (checked against first-dot stem).
    let first_stem = cleaned.split('.').next().unwrap_or(cleaned);
    let mut safe = if is_windows_reserved_device_name(first_stem) {
        format!("hydra-{cleaned}")
    } else {
        cleaned.to_string()
    };

    safe = truncate_filename_preserving_ext(&safe, MAX_DOWNLOAD_FILENAME_CHARS);
    let final_name = safe
        .trim_matches(|c: char| c == '.' || c.is_whitespace())
        .to_string();
    if final_name.is_empty() {
        DEFAULT_DOWNLOAD_FILENAME.to_string()
    } else {
        final_name
    }
}

fn collision_candidate_name(sanitized: &str, attempt: usize) -> String {
    if attempt == 0 {
        return sanitized.to_string();
    }
    let suffix = format!("-{attempt}");
    let (stem, ext) = split_stem_and_ext(sanitized);
    let reserved_chars = suffix.chars().count() + ext.chars().count();
    let max_stem = MAX_DOWNLOAD_FILENAME_CHARS.saturating_sub(reserved_chars).max(1);
    let kept_stem: String = stem.chars().take(max_stem).collect();
    let trimmed_stem = kept_stem.trim_end_matches(['.', ' ']);
    let base = if trimmed_stem.is_empty() {
        DEFAULT_DOWNLOAD_FILENAME
    } else {
        trimmed_stem
    };
    format!("{base}{suffix}{ext}")
}

fn ensure_safe_download_dir(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to prepare Downloads directory: {e}"))?;
    }
    let meta = assert_not_reparse_or_symlink(dir)?;
    if !meta.is_dir() {
        return Err("Downloads target is not a directory".to_string());
    }
    Ok(())
}

/// Resolves a collision-safe destination path strictly inside `dir` (appending `-1`, `-2`, ...
/// when the target filename already exists). Never escapes `dir` and refuses symlinked `dir`.
pub(crate) fn resolve_collision_safe_download_path(
    dir: &Path,
    sanitized_filename: &str,
) -> Result<(PathBuf, String), String> {
    ensure_safe_download_dir(dir)?;
    let clean = sanitize_download_filename(sanitized_filename);
    for attempt in 0..=MAX_COLLISION_ATTEMPTS {
        let candidate_name = collision_candidate_name(&clean, attempt);
        let candidate_path = dir.join(&candidate_name);
        if candidate_path.parent() != Some(dir) {
            return Err("Refusing download path outside Downloads directory".to_string());
        }
        match fs::symlink_metadata(&candidate_path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok((candidate_path, candidate_name));
            }
            Ok(_) => continue,
            Err(err) => {
                return Err(format!("Failed to inspect download destination: {err}"));
            }
        }
    }
    Err("Too many files with the same name in Downloads directory".to_string())
}

/// Atomically creates and writes a download file strictly inside `dir` using `create_new(true)`
/// (`O_EXCL` / `CREATE_NEW`, plus `O_NOFOLLOW` on Unix), preventing symlink overwrite and
/// collision TOCTOU races.
pub(crate) fn write_download_atomic_no_overwrite(
    dir: &Path,
    sanitized_filename: &str,
    data: &[u8],
) -> Result<(PathBuf, String), String> {
    ensure_safe_download_dir(dir)?;
    let clean = sanitize_download_filename(sanitized_filename);
    for attempt in 0..=MAX_COLLISION_ATTEMPTS {
        let candidate_name = collision_candidate_name(&clean, attempt);
        let candidate_path = dir.join(&candidate_name);
        if candidate_path.parent() != Some(dir) {
            return Err("Refusing download path outside Downloads directory".to_string());
        }
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            if UNIX_O_NOFOLLOW != 0 {
                opts.custom_flags(UNIX_O_NOFOLLOW);
            }
        }
        match opts.open(&candidate_path) {
            Ok(mut file) => {
                if let Err(err) = file.write_all(data).and_then(|_| file.flush()) {
                    let _ = fs::remove_file(&candidate_path);
                    return Err(format!("Failed to write download file: {err}"));
                }
                return Ok((candidate_path, candidate_name));
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Failed to create download file: {err}")),
        }
    }
    Err("Too many files with the same name in Downloads directory".to_string())
}

/// Strict RFC 4648 standard Base64 decoder with upfront encoded-length and decoded-size caps
/// (`<= MAX_DOWNLOAD_BASE64_BYTES` / `<= max_decoded_bytes`) checked BEFORE allocating buffers.
/// Rejects `data:` prefixes, whitespace, control characters, and non-canonical padding.
pub(crate) fn decode_bounded_base64(input: &str, max_decoded_bytes: usize) -> Result<Vec<u8>, String> {
    let max_encoded_bytes = max_decoded_bytes.div_ceil(3).saturating_mul(4);
    if input.len() > max_encoded_bytes || input.len() > MAX_DOWNLOAD_BASE64_BYTES {
        return Err(format!(
            "Download base64 payload exceeds maximum size ({max_decoded_bytes} bytes)"
        ));
    }
    if input.is_empty() {
        return Ok(Vec::new());
    }
    let bytes = input.as_bytes();
    #[allow(clippy::manual_is_multiple_of)]
    if bytes.len() % 4 != 0 {
        return Err("Invalid base64 payload length".to_string());
    }
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let expected_len = (bytes.len() / 4) * 3 - pad;
    if expected_len > max_decoded_bytes {
        return Err(format!(
            "Download payload exceeds maximum size ({max_decoded_bytes} bytes)"
        ));
    }

    let mut out = Vec::with_capacity(expected_len);
    let decode_val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };

    let chunks = bytes.chunks_exact(4);
    let total_chunks = bytes.len() / 4;
    for (idx, chunk) in chunks.enumerate() {
        let is_last = idx + 1 == total_chunks;
        let v0 = decode_val(chunk[0]).ok_or_else(|| "Invalid base64 character".to_string())?;
        let v1 = decode_val(chunk[1]).ok_or_else(|| "Invalid base64 character".to_string())?;
        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err("Invalid base64 padding".to_string());
            }
            if (v1 & 0x0f) != 0 {
                return Err("Non-canonical base64 padding bits".to_string());
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else {
            let v2 = decode_val(chunk[2]).ok_or_else(|| "Invalid base64 character".to_string())?;
            if chunk[3] == b'=' {
                if !is_last {
                    return Err("Invalid base64 padding".to_string());
                }
                if (v2 & 0x03) != 0 {
                    return Err("Non-canonical base64 padding bits".to_string());
                }
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
            } else {
                let v3 =
                    decode_val(chunk[3]).ok_or_else(|| "Invalid base64 character".to_string())?;
                out.push((v0 << 2) | (v1 >> 4));
                out.push((v1 << 4) | (v2 >> 2));
                out.push((v2 << 6) | v3);
            }
        }
    }
    Ok(out)
}

fn resolve_target_download_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if is_sandboxed_service_env() {
        let base = hydra_home_dir().unwrap_or_else(|_| std::env::temp_dir().join("hydra-sandbox"));
        return Ok(base.join("downloads"));
    }
    app.path()
        .download_dir()
        .map_err(|e| format!("Unable to locate OS Downloads directory: {e}"))
}

fn suggested_name_from_download(url: &Url, destination: &Path) -> String {
    if let Some(name) = destination.file_name().and_then(|n| n.to_str()) {
        if !name.trim().is_empty() {
            return name.to_string();
        }
    }
    if let Some(seg) = url.path_segments().and_then(|mut s| s.next_back()) {
        if !seg.trim().is_empty() {
            return seg.to_string();
        }
    }
    DEFAULT_DOWNLOAD_FILENAME.to_string()
}

/// Handles native WebView download requests (`DownloadEvent::Requested` / `Finished`).
pub(crate) fn handle_download_event(
    webview: &Webview<tauri::Wry>,
    event: DownloadEvent<'_>,
    desktop_runtime: &DesktopRuntime,
) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            let active_port = desktop_runtime.snapshot().gateway_port;
            if !is_allowed_download_request(webview.label(), &url, active_port) {
                return false;
            }
            let raw_name = suggested_name_from_download(&url, destination);
            let clean_name = sanitize_download_filename(&raw_name);
            let Ok(dl_dir) = resolve_target_download_dir(webview.app_handle()) else {
                return false;
            };
            match resolve_collision_safe_download_path(&dl_dir, &clean_name) {
                Ok((final_path, _)) => {
                    *destination = final_path;
                    true
                }
                Err(_) => false,
            }
        }
        DownloadEvent::Finished { .. } => true,
        _ => false,
    }
}

/// Constructs the primary `"main"` window from `tauri.conf.json` (`create: false`) with native
/// `.on_new_window(...)` and `.on_download(...)` handlers attached.
pub(crate) fn build_main_window_from_config(
    app: &tauri::App,
    desktop_runtime: Arc<DesktopRuntime>,
) -> tauri::Result<WebviewWindow> {
    let main_cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or_else(|| {
            tauri::Error::AssetNotFound("main window config missing from tauri.conf.json".into())
        })?;
    let dl_runtime = Arc::clone(&desktop_runtime);
    tauri::WebviewWindowBuilder::from_config(app, &main_cfg)?
        .on_new_window(|url, _features| handle_new_window_request(&url))
        .on_download(move |webview, event| handle_download_event(&webview, event, &dl_runtime))
        .build()
}

/// Constructs the secondary `"tools"` window with strict navigation, new-window, and download
/// guards (WebView downloads are unconditionally denied on the `"tools"` window).
pub(crate) fn build_tools_window(app: &AppHandle) -> Result<(), String> {
    tauri::WebviewWindowBuilder::new(
        app,
        "tools",
        tauri::WebviewUrl::App("index.html?view=tools".into()),
    )
    .title("Hydra — Updates & System Tools")
    .inner_size(820.0, 680.0)
    .min_inner_size(640.0, 520.0)
    .resizable(true)
    .visible(true)
    .on_navigation(|url| {
        crate::apply_window_navigation_decision(
            crate::decide_window_navigation("tools", url, None),
            url,
        )
    })
    .on_new_window(|url, _features| handle_new_window_request(&url))
    .on_download(|_webview, _event| false)
    .build()
    .map_err(|e| format!("Failed to open Updates & System Tools window: {e}"))?;
    Ok(())
}

/// Saves an in-memory/blob export (`base64`, strictly `<= 10 MiB`) cleanly into the OS Downloads
/// directory (or sandbox downloads dir during isolated test runs) with filename sanitization
/// and collision-safe naming (`-1`, `-2`, ...). Returns ONLY the saved basename.
#[tauri::command]
pub fn save_desktop_download(
    window: WebviewWindow,
    app: AppHandle,
    runtime: State<'_, Arc<DesktopRuntime>>,
    payload: SaveDesktopDownloadPayload,
) -> Result<String, String> {
    ensure_allowed_notification_window(&window, runtime.inner())?;
    if let Some(ref mime) = payload.mime_type {
        if mime.len() > MAX_MIME_TYPE_BYTES || has_control_chars(mime) {
            return Err("Invalid download mime_type".to_string());
        }
    }
    let decoded = decode_bounded_base64(&payload.data_base64, MAX_DOWNLOAD_BYTES)?;
    let clean_name = sanitize_download_filename(&payload.filename);
    let dl_dir = resolve_target_download_dir(&app)?;
    let (_, saved_name) = write_download_atomic_no_overwrite(&dl_dir, &clean_name, &decoded)?;
    Ok(saved_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_safe_external_open_url_whitelist_and_blacklist() {
        for ok in [
            "https://github.com/66Ronghua99/Hydra",
            "https://docs.example.com/guide?a=1#top",
            "mailto:support@hydra.dev",
            "mailto:ops@example.com?subject=Hydra&body=Hello&cc=a@b.com&bcc=c@d.com",
        ] {
            let url = Url::parse(ok).expect("parse valid url");
            assert!(is_safe_external_open_url(&url), "expected allowed: {ok}");
        }

        for blocked in [
            "http://example.com/",
            "http://127.0.0.1:18443/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "blob:http://127.0.0.1:18443/abc",
            "https://user:pass@example.com/",
            "mailto:",
            "mailto:-flag@example.com",
            "mailto://evil.com/a@b.com",
            "mailto:ops@example.com?attach=/etc/passwd",
            "mailto:ops@example.com?attachment=C:\\Windows\\win.ini",
            "mailto:ops@example.com?ATTACH=/etc/shadow",
            "mailto:ops@example.com?subject=Hi&unknown=1",
            "mailto:ops@example.com?subject=Hi%0d%0aBcc:evil@x.com",
            "mailto:ops%0a@example.com",
            "mailto:ops@example.com#section",
            "mailto:ops@example.com#",
            "mailto:ops%ZZ@example.com",
            "mailto:ops@example.com?subject=Hi%2",
            "mailto:ops@example.com?subject=Hi%",
            "mailto:ops@example.com?subject=Hi%c2%85",
            "tauri://localhost/index.html",
        ] {
            let url = Url::parse(blocked).expect("parse url");
            assert!(!is_safe_external_open_url(&url), "expected blocked: {blocked}");
        }

        let too_long_https = format!("https://example.com/{}", "a".repeat(MAX_EXTERNAL_URL_BYTES));
        assert!(!is_safe_external_open_url(&Url::parse(&too_long_https).unwrap()));

        let too_long_mailto = format!("mailto:ops@example.com?body={}", "a".repeat(MAX_MAILTO_URL_BYTES));
        assert!(!is_safe_external_open_url(&Url::parse(&too_long_mailto).unwrap()));
    }

    #[test]
    fn test_is_allowed_download_url_restricts_to_active_loopback_gateway_and_blob() {
        let ok_http = Url::parse("http://127.0.0.1:18443/api/coworkers/export?id=dev").unwrap();
        let ok_blob = Url::parse("blob:http://127.0.0.1:18443/550e8400-e29b-41d4-a716-446655440000")
            .unwrap();
        assert!(is_allowed_download_request("main", &ok_http, Some(18443)));
        assert!(is_allowed_download_request("main", &ok_blob, Some(18443)));
        // "tools" window must unconditionally deny WebView downloads.
        assert!(!is_allowed_download_request("tools", &ok_http, Some(18443)));
        assert!(!is_allowed_download_request("tools", &ok_blob, Some(18443)));

        for bad in [
            "http://127.0.0.1:18444/api/export",
            "http://localhost:18443/api/export",
            "https://evil.example.com/payload.exe",
            "file:///etc/passwd",
            "data:text/plain;base64,SGVsbG8=",
            "blob:https://evil.example.com/abc",
            "blob:http://127.0.0.1:18443@evil.com/abc",
            "blob:http://127.0.0.1:18444/abc",
            "blob:null/abc",
            "http://user:pass@127.0.0.1:18443/api/export",
        ] {
            let u = Url::parse(bad).unwrap();
            assert!(
                !is_allowed_download_request("main", &u, Some(18443)),
                "must reject: {bad}"
            );
        }
        assert!(!is_allowed_download_url(&ok_http, None));
        assert!(!is_allowed_download_url(&ok_http, Some(80)));
    }

    #[test]
    fn test_sanitize_download_filename_blocks_traversal_reserved_names_and_truncates() {
        assert_eq!(sanitize_download_filename(""), "hydra-download");
        assert_eq!(sanitize_download_filename("   "), "hydra-download");
        assert_eq!(sanitize_download_filename("."), "hydra-download");
        assert_eq!(sanitize_download_filename(".."), "hydra-download");
        assert_eq!(sanitize_download_filename("../../.."), "hydra-download");
        assert_eq!(sanitize_download_filename("foo/.."), "hydra-download");

        // Leading dots (dotfiles) and trailing dots/spaces stripped.
        assert_eq!(sanitize_download_filename(".env"), "env");
        assert_eq!(sanitize_download_filename(".bashrc"), "bashrc");
        assert_eq!(sanitize_download_filename("report.md. "), "report.md");

        // Path traversal strips directories cleanly.
        assert_eq!(sanitize_download_filename("../../etc/passwd"), "passwd");
        assert_eq!(
            sanitize_download_filename(r"C:\Users\alice\Desktop\report.md"),
            "report.md"
        );
        // Embedded .., NUL, control chars, illegal chars, and leading dots stripped.
        assert_eq!(
            sanitize_download_filename("..hidden\x00\x07<bad>:name?.json"),
            "hiddenbadname.json"
        );

        // Windows reserved device names neutralized (case-insensitive, first-dot stem).
        for reserved in [
            "CON",
            "CON.txt",
            "con.txt",
            "..CON.txt",
            "PRN",
            "AUX.json",
            "NUL",
            "nul.json",
            "COM1",
            "com9.md",
            "LPT1",
            "lpt9.log",
        ] {
            let out = sanitize_download_filename(reserved);
            assert!(
                out.starts_with("hydra-"),
                "expected reserved name {reserved} to be prefixed, got {out}"
            );
        }

        // UTF-8 safe truncation <= 128 chars preserving extension.
        let long_cjk = format!("{}.json", "员工包导出".repeat(40));
        let truncated = sanitize_download_filename(&long_cjk);
        assert!(truncated.chars().count() <= MAX_DOWNLOAD_FILENAME_CHARS);
        assert!(truncated.ends_with(".json"));
        assert!(!truncated.contains('/'));
        assert!(!truncated.contains('\\'));
        assert!(!truncated.contains(".."));
    }

    #[test]
    fn test_collision_safe_download_and_atomic_write() {
        let dir = std::env::temp_dir().join(format!(
            "hydra-dl-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        let (p0, n0) = write_download_atomic_no_overwrite(&dir, "coworker.json", b"first").unwrap();
        assert_eq!(n0, "coworker.json");
        assert_eq!(fs::read(&p0).unwrap(), b"first");

        let (p1, n1) = write_download_atomic_no_overwrite(&dir, "coworker.json", b"second").unwrap();
        assert_eq!(n1, "coworker-1.json");
        assert_eq!(fs::read(&p1).unwrap(), b"second");

        let (p2, n2) = write_download_atomic_no_overwrite(&dir, "coworker.json", b"third").unwrap();
        assert_eq!(n2, "coworker-2.json");
        assert_eq!(fs::read(&p2).unwrap(), b"third");

        // Original file was never overwritten.
        assert_eq!(fs::read(&p0).unwrap(), b"first");

        // Extensionless filename collision.
        let (_, e0) = resolve_collision_safe_download_path(&dir, "README").unwrap();
        assert_eq!(e0, "README");
        fs::write(dir.join(&e0), b"a").unwrap();
        let (_, e1) = resolve_collision_safe_download_path(&dir, "README").unwrap();
        assert_eq!(e1, "README-1");

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            // Dangling symlink at target filename must NEVER be followed or overwritten.
            let victim = dir.join("nonexistent-victim.txt");
            let dangling = dir.join("dangling.json");
            symlink(&victim, &dangling).unwrap();
            assert!(!dangling.exists()); // .exists() is false for dangling symlinks!

            let (_, resolved_name) =
                resolve_collision_safe_download_path(&dir, "dangling.json").unwrap();
            assert_eq!(resolved_name, "dangling-1.json");

            let (written_path, written_name) =
                write_download_atomic_no_overwrite(&dir, "dangling.json", b"safe").unwrap();
            assert_eq!(written_name, "dangling-1.json");
            assert_eq!(fs::read(&written_path).unwrap(), b"safe");
            assert!(!victim.exists(), "dangling symlink target must not be created");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_decode_bounded_base64_valid_invalid_and_10mib_cap() {
        assert_eq!(decode_bounded_base64("", MAX_DOWNLOAD_BYTES).unwrap(), b"");
        assert_eq!(
            decode_bounded_base64("SGVsbG8sIEh5ZHJhIQ==", MAX_DOWNLOAD_BYTES).unwrap(),
            b"Hello, Hydra!"
        );
        assert_eq!(
            decode_bounded_base64("YWJj", MAX_DOWNLOAD_BYTES).unwrap(),
            b"abc"
        );
        assert_eq!(
            decode_bounded_base64("YWI=", MAX_DOWNLOAD_BYTES).unwrap(),
            b"ab"
        );
        assert_eq!(
            decode_bounded_base64("YQ==", MAX_DOWNLOAD_BYTES).unwrap(),
            b"a"
        );

        // Reject data: URI prefixes, whitespace, control chars, invalid length/chars, non-canonical padding.
        for bad in [
            "abc",
            "SGVs*G8=",
            "YR==",
            "YQ==YQ==",
            "data:application/json;base64,SGVsbG8=",
            " SGVsbG8=",
            "SGVsbG8= ",
            "SGVs\nbG8=",
            "SGVs\r\nbG8=",
            "SGVs\tbG8=",
        ] {
            assert!(
                decode_bounded_base64(bad, MAX_DOWNLOAD_BYTES).is_err(),
                "must reject invalid base64: {bad:?}"
            );
        }

        // Exact 10 MiB limit passes (encoded length == 13_981_016 bytes); 10 MiB + 1 byte and
        // encoded length > 13_981_016 bytes are rejected upfront.
        let full_blocks = MAX_DOWNLOAD_BYTES / 3;
        let rem = MAX_DOWNLOAD_BYTES % 3;
        assert_eq!(rem, 1);
        let exact_b64 = format!("{}AA==", "AAAA".repeat(full_blocks));
        assert_eq!(exact_b64.len(), MAX_DOWNLOAD_BASE64_BYTES);
        let decoded = decode_bounded_base64(&exact_b64, MAX_DOWNLOAD_BYTES).unwrap();
        assert_eq!(decoded.len(), MAX_DOWNLOAD_BYTES);

        let over_1_byte_b64 = format!("{}AAA=", "AAAA".repeat(full_blocks));
        assert!(decode_bounded_base64(&over_1_byte_b64, MAX_DOWNLOAD_BYTES).is_err());

        let over_encoded_cap = format!("{exact_b64}AAAA");
        assert!(over_encoded_cap.len() > MAX_DOWNLOAD_BASE64_BYTES);
        assert!(decode_bounded_base64(&over_encoded_cap, MAX_DOWNLOAD_BYTES).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_download_rejects_symlinked_downloads_directory() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!(
            "hydra-dl-symlink-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let real_dir = base.join("real");
        let link_dir = base.join("link");
        fs::create_dir_all(&real_dir).unwrap();
        symlink(&real_dir, &link_dir).unwrap();

        let err = write_download_atomic_no_overwrite(&link_dir, "export.json", b"data")
            .expect_err("symlinked download directory must be rejected");
        assert!(
            err.to_ascii_lowercase().contains("symlink")
                || err.to_ascii_lowercase().contains("reparse"),
            "unexpected error: {err}"
        );
        let err2 = resolve_collision_safe_download_path(&link_dir, "export.json")
            .expect_err("symlinked download directory must be rejected");
        assert!(
            err2.to_ascii_lowercase().contains("symlink")
                || err2.to_ascii_lowercase().contains("reparse"),
            "unexpected error: {err2}"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn test_main_window_config_defers_creation_for_native_handlers() {
        let conf_text = include_str!("../tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(conf_text).unwrap();
        let main_win = conf["app"]["windows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["label"] == "main")
            .expect("main window config must exist");
        assert_eq!(
            main_win["create"],
            serde_json::Value::Bool(false),
            "main window must set create=false so setup() attaches .on_new_window and .on_download"
        );
    }
}
