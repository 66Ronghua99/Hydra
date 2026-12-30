//! Bundled sidecar resolution and Unix atomic anti-downgrade staging (`[LM-BUNDLE-2..4]`, `[L-PKG-2..3]`).
//!
//! - Resolves bundled sidecars STRICTLY from `current_exe().parent()` (refusing symlinks/reparse points,
//!   checking Unix executable bits, NEVER falling back to `PATH`, CWD, `$HOME`, or `/tmp`).
//! - On macOS/Linux, atomically stages `hub`, `agent-server`, and `hydra` into `~/.hydra/bin/`
//!   (`0700` dirs, `O_CREAT|O_EXCL` temp file, `0755`, `sync_all`, `<tmp> version` <= 5s smoke test,
//!   re-verified non-symlink target before `rename`) while enforcing all 6 anti-downgrade rules so
//!   Fleet Web OTA upgrades are never silently overwritten.
//! - On Windows v1, `hydra.exe` is intentionally disabled and `hydra-hub.exe` / `hydra-agent-server.exe`
//!   run directly from `current_exe().parent()` without staging to `~/.hydra/bin/`.

use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{ensure_private_config_dir, rename_with_windows_retry};
use crate::security::{
    assert_not_reparse_or_symlink, hydra_home_dir, is_reparse_or_symlink, is_sandboxed_service_env,
    sanitized_command,
};
use crate::service_install::{control_hub_service, query_hub_service_status};
use crate::system::{control_user_service, query_user_service_status};

pub const VERSION_PROBE_TIMEOUT_SECS: u64 = 5;
pub const MAX_VERSION_STDOUT_BYTES: usize = 4 * 1024;

/// Serializes concurrent startup auto-staging, manual `stage_bundled_binaries` IPC,
/// and `setup_local_standalone` calls to prevent `O_CREAT|O_EXCL` / `rename` races (`[MF-3]`).
static STAGE_BINARIES_LOCK: Mutex<()> = Mutex::new(());
static STAGE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundledBinaryKind {
    Hub,
    AgentServer,
    HydraCli,
}

impl BundledBinaryKind {
    pub const ALL_UNIX: &'static [BundledBinaryKind] = &[
        BundledBinaryKind::Hub,
        BundledBinaryKind::AgentServer,
        BundledBinaryKind::HydraCli,
    ];

    pub const ALL_WINDOWS: &'static [BundledBinaryKind] = &[
        BundledBinaryKind::Hub,
        BundledBinaryKind::AgentServer,
    ];

    pub fn installed_filename(&self) -> &'static str {
        match self {
            BundledBinaryKind::Hub => "hub",
            BundledBinaryKind::AgentServer => "agent-server",
            BundledBinaryKind::HydraCli => "hydra",
        }
    }

    pub fn sidecar_filename(&self, is_windows: bool) -> Option<&'static str> {
        match (self, is_windows) {
            (BundledBinaryKind::Hub, true) => Some("hydra-hub.exe"),
            (BundledBinaryKind::Hub, false) => Some("hydra-hub"),
            (BundledBinaryKind::AgentServer, true) => Some("hydra-agent-server.exe"),
            (BundledBinaryKind::AgentServer, false) => Some("hydra-agent-server"),
            // Windows v1 intentionally disables hydra.exe (`[LM-BUNDLE-2]`).
            (BundledBinaryKind::HydraCli, true) => None,
            (BundledBinaryKind::HydraCli, false) => Some("hydra"),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StagedBinaryItem {
    pub name: String,
    /// `"installed"` | `"upgraded"` | `"force_replaced"` | `"skipped_same_sha"` |
    /// `"skipped_same_commit"` | `"kept_existing"` | `"bundled_direct"` | `"unavailable"`
    pub action: String,
    pub dest_path: String,
    pub bundled_version: String,
    pub installed_version: String,
    pub sha256: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StageBundledBinariesResult {
    pub platform: String,
    pub bundled_available: bool,
    pub target_dir: String,
    pub items: Vec<StagedBinaryItem>,
    pub hub_restarted: bool,
    pub agent_restarted: bool,
    pub skipped_live_control: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedVersionMetadata {
    pub raw: String,
    pub version: String,
    pub channel: String,
    pub commit: String,
    pub built_raw: Option<String>,
    pub built_unix_secs: Option<i64>,
    pub dev_date: Option<u32>,
    pub semver: Option<(u64, u64, u64)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryProbe {
    pub sha256: String,
    pub version_raw: String,
    pub version: Option<ParsedVersionMetadata>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StageDecision {
    Install,
    Upgrade(String),
    ForceReplace(String),
    SkipSameSha,
    SkipSameCommit,
    KeepExisting(String),
}

/// Strictly resolves a bundled sidecar binary from `base_dir` (which MUST be `current_exe().parent()`).
/// Rejects symlinks / NTFS Reparse Points on both `base_dir` and the target file, verifies Unix
/// executable bits (`mode & 0o111 != 0`), refuses `HydraCli` on Windows, and NEVER falls back to `PATH`.
pub fn resolve_bundled_binary_in_dir(
    base_dir: &Path,
    kind: BundledBinaryKind,
    is_windows: bool,
) -> Result<PathBuf, String> {
    let sidecar_name = kind.sidecar_filename(is_windows).ok_or_else(|| {
        format!(
            "Bundled binary '{}' is not shipped on Windows v1",
            kind.installed_filename()
        )
    })?;
    let dir_meta = assert_not_reparse_or_symlink(base_dir)?;
    if !dir_meta.is_dir() {
        return Err(format!(
            "Bundled sidecar directory '{}' is not a directory",
            base_dir.display()
        ));
    }
    let bin_path = base_dir.join(sidecar_name);
    let bin_meta = assert_not_reparse_or_symlink(&bin_path).map_err(|_| {
        format!(
            "Bundled binary '{}' not found or invalid alongside Hydra Companion executable",
            sidecar_name
        )
    })?;
    if !bin_meta.is_file() {
        return Err(format!(
            "Bundled binary '{}' is not a regular file",
            bin_path.display()
        ));
    }
    #[cfg(unix)]
    if !is_windows {
        use std::os::unix::fs::PermissionsExt;
        if bin_meta.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "Bundled binary '{}' is not executable",
                bin_path.display()
            ));
        }
    }
    Ok(bin_path)
}

pub fn resolve_bundled_binary(kind: BundledBinaryKind) -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to locate current executable: {e}"))?;
    let parent = exe
        .parent()
        .ok_or_else(|| "Current executable missing parent directory".to_string())?;
    resolve_bundled_binary_in_dir(parent, kind, cfg!(windows))
}

/// Parses strict `v?MAJOR.MINOR.PATCH` SemVer matching Go's `internal/version/version.go`.
pub fn parse_strict_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let s = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let mut parts = s.split('.');
    let major_s = parts.next()?;
    let minor_s = parts.next()?;
    let patch_s = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    for p in [major_s, minor_s, patch_s] {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    Some((
        major_s.parse().ok()?,
        minor_s.parse().ok()?,
        patch_s.parse().ok()?,
    ))
}

/// Parses a `dev-YYYYMMDD-<sha>` version tag date into `YYYYMMDD` (with calendar bounds).
pub fn parse_dev_version_date(ver: &str) -> Option<u32> {
    let rest = ver.trim().strip_prefix("dev-")?;
    let date_part = rest.split('-').next()?;
    if date_part.len() != 8 || !date_part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year: u32 = date_part[0..4].parse().ok()?;
    let month: u32 = date_part[4..6].parse().ok()?;
    let day: u32 = date_part[6..8].parse().ok()?;
    if !(2020..=2100).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    let max_day = days_in_month(year as i32, month);
    if day == 0 || day > max_day {
        return None;
    }
    Some(year * 10_000 + month * 100 + day)
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Converts a validated Gregorian civil date to days since 1970-01-01 (Howard Hinnant algorithm).
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Strictly parses an RFC3339 UTC/offset timestamp into UTC Unix epoch seconds.
pub fn parse_rfc3339_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i32 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u32 = s[11..13].parse().ok()?;
    let min: u32 = s[14..16].parse().ok()?;
    let sec: u32 = s[17..19].parse().ok()?;

    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    if day == 0 || day > days_in_month(year, month) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }

    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot
            .bytes()
            .take_while(|c| c.is_ascii_digit())
            .count();
        if frac_len == 0 {
            return None;
        }
        rest = &after_dot[frac_len..];
    }

    let offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) && rest.as_bytes()[3] == b':' {
        let sign: i64 = if rest.starts_with('+') { 1 } else { -1 };
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + i64::from(hour) * 3600 + i64::from(min) * 60 + i64::from(sec);
    Some(secs - offset_secs)
}

/// Parses structured output from `internal/version/version.go`:
/// `<version> channel=<ch> [commit=<sha>] [built=<RFC3339>] [<os>/<arch>]`.
pub fn parse_version_output(raw: &str) -> Option<ParsedVersionMetadata> {
    let line = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut tokens = line.split_whitespace();
    let version = tokens.next()?.to_string();
    if version.is_empty() || version == "unknown" {
        return None;
    }

    let mut channel = String::new();
    let mut commit = String::new();
    let mut built_raw: Option<String> = None;
    let mut built_unix_secs: Option<i64> = None;

    for tok in tokens {
        if let Some(ch) = tok.strip_prefix("channel=") {
            channel = ch.trim().to_ascii_lowercase();
        } else if let Some(c) = tok.strip_prefix("commit=") {
            let clean = c.trim().to_ascii_lowercase();
            if clean.len() >= 7 && clean.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                commit = clean;
            }
        } else if let Some(bt) = tok.strip_prefix("built=") {
            let clean = bt.trim().to_string();
            built_unix_secs = parse_rfc3339_unix_secs(&clean);
            built_raw = Some(clean);
        }
    }

    if channel.is_empty() {
        return None;
    }

    let semver = parse_strict_semver(&version);
    let dev_date = parse_dev_version_date(&version);

    Some(ParsedVersionMetadata {
        raw: line.to_string(),
        version,
        channel,
        commit,
        built_raw,
        built_unix_secs,
        dev_date,
        semver,
    })
}

fn commits_match(a: &str, b: &str) -> bool {
    if a.len() < 7 || b.len() < 7 {
        return false;
    }
    a == b || a.starts_with(b) || b.starts_with(a)
}

/// Evaluates the 6 deterministic anti-downgrade rules (`[LM-BUNDLE-4]`):
/// 1. Missing target -> `Install`.
/// 2. Identical SHA-256 -> `SkipSameSha` (idempotent, no restart).
/// 3. Symlink/non-regular target -> handled fail-closed BEFORE calling this function.
/// 4. Same channel `release` (valid SemVer) -> upgrade ONLY if `bundled_semver > installed_semver`.
/// 5. Same channel `dev` -> same commit skips; otherwise upgrade ONLY if `bundled_built > installed_built`
///    (secondary fallback: `dev-YYYYMMDD-<sha>` date strictly newer); older/equal/missing/unparseable
///    keeps existing binary (Fail-Closed).
/// 6. Cross-channel or unparseable version -> Fail-Closed keep existing during auto-sync;
///    only explicit manual `force_sync: true` replaces across channels/versions.
pub fn decide_binary_staging(
    bundled: &BinaryProbe,
    installed: Option<&BinaryProbe>,
    force_sync: bool,
) -> StageDecision {
    let Some(existing) = installed else {
        return StageDecision::Install;
    };

    if bundled.sha256 == existing.sha256 {
        return StageDecision::SkipSameSha;
    }

    if force_sync {
        return StageDecision::ForceReplace("manual_force_sync".to_string());
    }

    let (Some(b_meta), Some(i_meta)) = (&bundled.version, &existing.version) else {
        return StageDecision::KeepExisting("unparseable_version".to_string());
    };

    if b_meta.channel != i_meta.channel {
        return StageDecision::KeepExisting(format!(
            "cross_channel: installed={}, bundled={}",
            i_meta.channel, b_meta.channel
        ));
    }

    match b_meta.channel.as_str() {
        "release" => match (b_meta.semver, i_meta.semver) {
            (Some(b_sv), Some(i_sv)) => {
                if b_sv > i_sv {
                    StageDecision::Upgrade(format!(
                        "release_upgrade: {} -> {}",
                        i_meta.version, b_meta.version
                    ))
                } else {
                    StageDecision::KeepExisting(format!(
                        "no_downgrade_release: installed={} >= bundled={}",
                        i_meta.version, b_meta.version
                    ))
                }
            }
            _ => StageDecision::KeepExisting("unparseable_release_semver".to_string()),
        },
        "dev" => {
            if !b_meta.commit.is_empty()
                && !i_meta.commit.is_empty()
                && commits_match(&b_meta.commit, &i_meta.commit)
            {
                return StageDecision::SkipSameCommit;
            }
            // If either side explicitly emitted `built=...` that failed RFC3339 parsing -> fail closed.
            if (b_meta.built_raw.is_some() && b_meta.built_unix_secs.is_none())
                || (i_meta.built_raw.is_some() && i_meta.built_unix_secs.is_none())
            {
                return StageDecision::KeepExisting("unparseable_dev_built_timestamp".to_string());
            }
            if let (Some(b_ts), Some(i_ts)) = (b_meta.built_unix_secs, i_meta.built_unix_secs) {
                if b_ts > i_ts {
                    return StageDecision::Upgrade(format!(
                        "dev_upgrade_built: {} -> {}",
                        i_meta.version, b_meta.version
                    ));
                }
                return StageDecision::KeepExisting(format!(
                    "no_downgrade_dev_built: installed={} >= bundled={}",
                    i_meta.built_raw.as_deref().unwrap_or(""),
                    b_meta.built_raw.as_deref().unwrap_or("")
                ));
            }
            // Secondary fallback when `built=` is absent on at least one side: `dev-YYYYMMDD-<sha>`.
            if let (Some(b_date), Some(i_date)) = (b_meta.dev_date, i_meta.dev_date) {
                if b_date > i_date {
                    return StageDecision::Upgrade(format!(
                        "dev_upgrade_date: {} -> {}",
                        i_meta.version, b_meta.version
                    ));
                }
                return StageDecision::KeepExisting(format!(
                    "no_downgrade_dev_date: installed={} >= bundled={}",
                    i_meta.version, b_meta.version
                ));
            }
            StageDecision::KeepExisting("missing_dev_timestamp".to_string())
        }
        other => StageDecision::KeepExisting(format!("unsupported_auto_upgrade_channel:{other}")),
    }
}

pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut f = File::open(path)
        .map_err(|e| format!("Open '{}' for SHA-256: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("Read '{}' for SHA-256: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

/// Runs `<bin_path> version` with sanitized env, bounded stdout (`<= 4 KiB`), and `<= 5s` timeout.
pub fn run_version_smoke_test(bin_path: &Path) -> Result<String, String> {
    #[cfg(windows)]
    let job = crate::win_api::WinJobObject::new_kill_on_close()
        .map_err(|e| format!("Create Win32 Job Object for version probe: {e}"))?;

    let mut child = sanitized_command(bin_path)
        .arg("version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Spawn '{} version': {e}", bin_path.display()))?;

    #[cfg(windows)]
    if let Err(e) = job.assign_child(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("Assign version probe to Job Object: {e}"));
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(p) = stdout_pipe {
            let _ = p.take(MAX_VERSION_STDOUT_BYTES as u64).read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || -> Vec<u8> {
        let mut buf = Vec::new();
        if let Some(p) = stderr_pipe {
            let _ = p.take(MAX_VERSION_STDOUT_BYTES as u64).read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(VERSION_PROBE_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!(
                        "'{} version' timed out after {VERSION_PROBE_TIMEOUT_SECS}s",
                        bin_path.display()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!("Wait for '{} version': {e}", bin_path.display()));
            }
        }
    };

    let stdout_bytes = out_handle.join().unwrap_or_default();
    let stderr_bytes = err_handle.join().unwrap_or_default();
    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        return Err(format!(
            "'{} version' exited with {status}: {stderr}",
            bin_path.display()
        ));
    }
    Ok(String::from_utf8_lossy(&stdout_bytes).trim().to_string())
}

fn probe_binary(path: &Path) -> Result<BinaryProbe, String> {
    let sha256 = compute_file_sha256(path)?;
    let version_raw = run_version_smoke_test(path).unwrap_or_default();
    let version = parse_version_output(&version_raw);
    Ok(BinaryProbe {
        sha256,
        version_raw,
        version,
    })
}

/// Atomically installs `src` to `dest_dir/name` (`[LM-BUNDLE-3]`):
/// - Ensures `dest_dir` is a non-symlink `0700` private dir
/// - Refuses symlink/reparse or non-regular destination before copy and before rename
/// - Writes via `O_CREAT|O_EXCL` `.{name}.tmp.{pid}.{nanos}`, `sync_all`, `0755`,
///   runs `<tmp> version` (`<= 5s`) smoke test, then atomically renames.
fn atomic_stage_unix_binary(src: &Path, dest_dir: &Path, name: &str) -> Result<PathBuf, String> {
    ensure_private_config_dir(dest_dir)?;
    let dest_path = dest_dir.join(name);
    if let Ok(meta) = fs::symlink_metadata(&dest_path) {
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err(format!(
                "Refusing to overwrite symlink or non-regular binary '{}'",
                dest_path.display()
            ));
        }
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = STAGE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = dest_dir.join(format!(
        ".{name}.tmp.{}.{stamp}.{seq}",
        std::process::id()
    ));

    let mut reader = File::open(src)
        .map_err(|e| format!("Open bundled binary '{}': {e}", src.display()))?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o755);
    }
    let mut writer = opts
        .open(&tmp_path)
        .map_err(|e| format!("Create temp staged binary '{}': {e}", tmp_path.display()))?;
    if let Err(e) = std::io::copy(&mut reader, &mut writer)
        .and_then(|_| writer.flush())
        .and_then(|()| writer.sync_all())
    {
        drop(writer);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp staged binary '{}': {e}", tmp_path.display()));
    }
    drop(writer);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Chmod temp staged binary '{}' to 0755: {e}", tmp_path.display()));
        }
    }

    if let Err(e) = run_version_smoke_test(&tmp_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Staged binary '{name}' failed version smoke test: {e}"));
    }

    // Re-check destination immediately before atomic rename (TOCTOU defense).
    if let Ok(meta) = fs::symlink_metadata(&dest_path) {
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to overwrite symlink or non-regular binary '{}'",
                dest_path.display()
            ));
        }
    }

    rename_with_windows_retry(&tmp_path, &dest_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically replace '{}': {e}", dest_path.display())
    })?;
    Ok(dest_path)
}

/// Core testable staging implementation for Unix (`~/.hydra/bin/{hub,agent-server,hydra}`)
/// and Windows (read-only direct sidecar verification next to `current_exe()`).
pub fn stage_bundled_binaries_in(
    bundled_dir: &Path,
    hydra_dir: &Path,
    force_sync: bool,
    is_windows: bool,
) -> Result<StageBundledBinariesResult, String> {
    stage_bundled_binaries_in_with_options(bundled_dir, hydra_dir, force_sync, is_windows, true)
}

/// Pure file-staging variant with explicit `restart_services` control so unified desktop
/// startup can stage into a caller-specified `hydra_dir` without ever invoking OS service
/// control (`launchctl`/`systemctl`).
pub fn stage_bundled_binaries_in_with_options(
    bundled_dir: &Path,
    hydra_dir: &Path,
    force_sync: bool,
    is_windows: bool,
    restart_services: bool,
) -> Result<StageBundledBinariesResult, String> {
    let _guard = STAGE_BINARIES_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let platform = if is_windows {
        "windows".to_string()
    } else {
        std::env::consts::OS.to_string()
    };

    if is_windows {
        let mut items = Vec::new();
        let mut all_available = true;
        for &kind in BundledBinaryKind::ALL_WINDOWS {
            match resolve_bundled_binary_in_dir(bundled_dir, kind, true) {
                Ok(path) => {
                    let sha = compute_file_sha256(&path).unwrap_or_default();
                    items.push(StagedBinaryItem {
                        name: kind.installed_filename().to_string(),
                        action: "bundled_direct".to_string(),
                        dest_path: path.to_string_lossy().into_owned(),
                        bundled_version: String::new(),
                        installed_version: String::new(),
                        sha256: sha,
                        reason: "windows_direct_sidecar".to_string(),
                    });
                }
                Err(e) => {
                    all_available = false;
                    items.push(StagedBinaryItem {
                        name: kind.installed_filename().to_string(),
                        action: "unavailable".to_string(),
                        dest_path: String::new(),
                        bundled_version: String::new(),
                        installed_version: String::new(),
                        sha256: String::new(),
                        reason: e,
                    });
                }
            }
        }
        return Ok(StageBundledBinariesResult {
            platform,
            bundled_available: all_available,
            target_dir: bundled_dir.to_string_lossy().into_owned(),
            items,
            hub_restarted: false,
            agent_restarted: false,
            skipped_live_control: is_sandboxed_service_env(),
        });
    }

    ensure_private_config_dir(hydra_dir)?;
    let bin_dir = hydra_dir.join("bin");
    ensure_private_config_dir(&bin_dir)?;

    let mut items = Vec::new();
    let mut any_bundled = false;
    let mut hub_replaced = false;
    let mut agent_replaced = false;

    for &kind in BundledBinaryKind::ALL_UNIX {
        let name = kind.installed_filename();
        let dest_path = bin_dir.join(name);

        // Rule 3: destination symlink / non-regular file MUST fail closed even before probing or force_sync.
        if let Ok(meta) = fs::symlink_metadata(&dest_path) {
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                return Err(format!(
                    "Refusing to overwrite symlink or non-regular binary '{}'",
                    dest_path.display()
                ));
            }
        }

        let bundled_path = match resolve_bundled_binary_in_dir(bundled_dir, kind, false) {
            Ok(p) => {
                any_bundled = true;
                p
            }
            Err(e) => {
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "unavailable".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: String::new(),
                    installed_version: String::new(),
                    sha256: String::new(),
                    reason: e,
                });
                continue;
            }
        };

        let bundled_probe = probe_binary(&bundled_path)?;
        let installed_probe = if dest_path.exists() {
            Some(probe_binary(&dest_path)?)
        } else {
            None
        };

        let decision = decide_binary_staging(&bundled_probe, installed_probe.as_ref(), force_sync);
        let installed_ver_str = installed_probe
            .as_ref()
            .map(|p| p.version_raw.clone())
            .unwrap_or_default();

        match decision {
            StageDecision::Install => {
                atomic_stage_unix_binary(&bundled_path, &bin_dir, name)?;
                if kind == BundledBinaryKind::Hub {
                    hub_replaced = true;
                } else if kind == BundledBinaryKind::AgentServer {
                    agent_replaced = true;
                }
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "installed".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: bundled_probe.version_raw,
                    installed_version: installed_ver_str,
                    sha256: bundled_probe.sha256,
                    reason: "initial_install".to_string(),
                });
            }
            StageDecision::Upgrade(reason) => {
                atomic_stage_unix_binary(&bundled_path, &bin_dir, name)?;
                if kind == BundledBinaryKind::Hub {
                    hub_replaced = true;
                } else if kind == BundledBinaryKind::AgentServer {
                    agent_replaced = true;
                }
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "upgraded".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: bundled_probe.version_raw,
                    installed_version: installed_ver_str,
                    sha256: bundled_probe.sha256,
                    reason,
                });
            }
            StageDecision::ForceReplace(reason) => {
                atomic_stage_unix_binary(&bundled_path, &bin_dir, name)?;
                if kind == BundledBinaryKind::Hub {
                    hub_replaced = true;
                } else if kind == BundledBinaryKind::AgentServer {
                    agent_replaced = true;
                }
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "force_replaced".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: bundled_probe.version_raw,
                    installed_version: installed_ver_str,
                    sha256: bundled_probe.sha256,
                    reason,
                });
            }
            StageDecision::SkipSameSha => {
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "skipped_same_sha".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: bundled_probe.version_raw,
                    installed_version: installed_ver_str,
                    sha256: bundled_probe.sha256,
                    reason: "identical_sha256".to_string(),
                });
            }
            StageDecision::SkipSameCommit => {
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "skipped_same_commit".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: bundled_probe.version_raw,
                    installed_version: installed_ver_str,
                    sha256: installed_probe
                        .as_ref()
                        .map(|p| p.sha256.clone())
                        .unwrap_or_default(),
                    reason: "identical_dev_commit".to_string(),
                });
            }
            StageDecision::KeepExisting(reason) => {
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "kept_existing".to_string(),
                    dest_path: dest_path.to_string_lossy().into_owned(),
                    bundled_version: bundled_probe.version_raw,
                    installed_version: installed_ver_str,
                    sha256: installed_probe
                        .as_ref()
                        .map(|p| p.sha256.clone())
                        .unwrap_or_default(),
                    reason,
                });
            }
        }
    }

    let sandboxed = is_sandboxed_service_env();
    let mut hub_restarted = false;
    let mut agent_restarted = false;
    if restart_services && !sandboxed {
        if hub_replaced && query_hub_service_status().running {
            hub_restarted = control_hub_service("restart").is_ok();
        }
        if agent_replaced && query_user_service_status().running {
            agent_restarted = control_user_service("restart").is_ok();
        }
    }

    Ok(StageBundledBinariesResult {
        platform,
        bundled_available: any_bundled
            && items
                .iter()
                .all(|it| it.action != "unavailable"),
        target_dir: bin_dir.to_string_lossy().into_owned(),
        items,
        hub_restarted,
        agent_restarted,
        skipped_live_control: sandboxed || !restart_services,
    })
}

/// Stages bundled binaries into the caller-specified `hydra_dir` without touching OS services.
#[cfg(not(windows))]
pub fn stage_bundled_binaries_to_dir_no_restart(
    hydra_dir: &Path,
) -> Result<StageBundledBinariesResult, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to locate current executable: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Current executable missing parent directory".to_string())?;
    stage_bundled_binaries_in_with_options(exe_dir, hydra_dir, false, cfg!(windows), false)
}

/// Production entry point using `current_exe().parent()` and `~/.hydra`.
pub fn stage_bundled_binaries_default(force_sync: bool) -> Result<StageBundledBinariesResult, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to locate current executable: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Current executable missing parent directory".to_string())?;
    let hydra_dir = hydra_home_dir()?;
    stage_bundled_binaries_in(exe_dir, &hydra_dir, force_sync, cfg!(windows))
}

/// Read-only inspection used by `EnvironmentSnapshot` (zero writes, zero restarts, fast).
pub fn inspect_bundled_binaries_readonly(hydra_dir: &Path) -> (bool, Vec<StagedBinaryItem>) {
    let Ok(exe) = std::env::current_exe() else {
        return (false, Vec::new());
    };
    let Some(exe_dir) = exe.parent() else {
        return (false, Vec::new());
    };
    let kinds = if cfg!(windows) {
        BundledBinaryKind::ALL_WINDOWS
    } else {
        BundledBinaryKind::ALL_UNIX
    };
    let bin_dir = hydra_dir.join("bin");
    let mut items = Vec::new();
    let mut all_available = true;
    for &kind in kinds {
        let name = kind.installed_filename();
        match resolve_bundled_binary_in_dir(exe_dir, kind, cfg!(windows)) {
            Ok(bundled_path) => {
                let dest = if cfg!(windows) {
                    bundled_path.clone()
                } else {
                    bin_dir.join(name)
                };
                let dest_regular = fs::symlink_metadata(&dest)
                    .map(|m| !is_reparse_or_symlink(&m) && m.is_file())
                    .unwrap_or(false);
                let action = if cfg!(windows) {
                    "bundled_direct"
                } else if dest_regular {
                    "staged"
                } else {
                    "pending_stage"
                };
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: action.to_string(),
                    dest_path: dest.to_string_lossy().into_owned(),
                    bundled_version: String::new(),
                    installed_version: String::new(),
                    sha256: String::new(),
                    reason: String::new(),
                });
            }
            Err(e) => {
                all_available = false;
                items.push(StagedBinaryItem {
                    name: name.to_string(),
                    action: "unavailable".to_string(),
                    dest_path: if cfg!(windows) {
                        String::new()
                    } else {
                        bin_dir.join(name).to_string_lossy().into_owned()
                    },
                    bundled_version: String::new(),
                    installed_version: String::new(),
                    sha256: String::new(),
                    reason: e,
                });
            }
        }
    }
    (all_available, items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn temp_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_mock_version_bin(path: &Path, version_line: &str, extra_comment: &str) {
        use std::os::unix::fs::PermissionsExt;
        let script = format!("#!/bin/sh\n# {extra_comment}\nprintf '%s\\n' '{version_line}'\n");
        fs::write(path, script).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn test_version_and_rfc3339_parsers() {
        assert_eq!(parse_strict_semver("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_strict_semver("0.10.2"), Some((0, 10, 2)));
        assert_eq!(parse_strict_semver("dev-20261225-8eabe18"), None);
        assert_eq!(parse_strict_semver("1.2"), None);

        assert_eq!(parse_dev_version_date("dev-20261225-8eabe18"), Some(20261225));
        assert_eq!(parse_dev_version_date("dev-20261399-8eabe18"), None);

        let ts_utc = parse_rfc3339_unix_secs("2026-12-25T03:00:00Z").unwrap();
        let ts_offset = parse_rfc3339_unix_secs("2026-12-25T11:00:00+08:00").unwrap();
        assert_eq!(ts_utc, ts_offset);
        assert!(parse_rfc3339_unix_secs("2026-12-25T04:00:00Z").unwrap() > ts_utc);
        assert_eq!(parse_rfc3339_unix_secs("not-a-timestamp"), None);

        let meta = parse_version_output(
            "v1.4.0 channel=release commit=8eabe18 built=2026-12-25T03:00:00Z darwin/arm64",
        )
        .unwrap();
        assert_eq!(meta.version, "v1.4.0");
        assert_eq!(meta.channel, "release");
        assert_eq!(meta.commit, "8eabe18");
        assert_eq!(meta.semver, Some((1, 4, 0)));
        assert_eq!(meta.built_unix_secs, Some(ts_utc));
    }

    #[test]
    fn test_anti_downgrade_decision_matrix_all_six_rules() {
        let mk_probe = |sha: &str, ver_str: &str| BinaryProbe {
            sha256: sha.to_string(),
            version_raw: ver_str.to_string(),
            version: parse_version_output(ver_str),
        };

        // 1. Missing target -> Install.
        let b_rel_120 = mk_probe(
            "aaa",
            "v1.2.0 channel=release commit=1111111 built=2026-12-25T03:00:00Z darwin/arm64",
        );
        assert_eq!(decide_binary_staging(&b_rel_120, None, false), StageDecision::Install);

        // 2. Identical SHA-256 -> SkipSameSha.
        assert_eq!(
            decide_binary_staging(&b_rel_120, Some(&b_rel_120), false),
            StageDecision::SkipSameSha
        );

        // 4a. Same channel release: bundled > installed -> Upgrade.
        let i_rel_110 = mk_probe(
            "bbb",
            "v1.1.0 channel=release commit=0000000 built=2026-12-20T03:00:00Z darwin/arm64",
        );
        assert!(matches!(
            decide_binary_staging(&b_rel_120, Some(&i_rel_110), false),
            StageDecision::Upgrade(_)
        ));

        // 4b. Same channel release: bundled <= installed (OTA newer!) -> KeepExisting (NO downgrade!).
        let i_rel_130 = mk_probe(
            "ccc",
            "v1.3.0 channel=release commit=2222222 built=2026-12-26T03:00:00Z darwin/arm64",
        );
        assert!(matches!(
            decide_binary_staging(&b_rel_120, Some(&i_rel_130), false),
            StageDecision::KeepExisting(_)
        ));
        let i_rel_120_diff_sha = mk_probe(
            "ddd",
            "v1.2.0 channel=release commit=3333333 built=2026-12-25T03:00:00Z darwin/arm64",
        );
        assert!(matches!(
            decide_binary_staging(&b_rel_120, Some(&i_rel_120_diff_sha), false),
            StageDecision::KeepExisting(_)
        ));

        // 5a. Same channel dev: same commit -> SkipSameCommit.
        let b_dev_new = mk_probe(
            "e1",
            "dev-20261225-abcdef1 channel=dev commit=abcdef1 built=2026-12-25T10:00:00Z darwin/arm64",
        );
        let i_dev_same_commit = mk_probe(
            "e2",
            "dev-20261225-abcdef1 channel=dev commit=abcdef1234567890 built=2026-12-25T09:00:00Z darwin/arm64",
        );
        assert_eq!(
            decide_binary_staging(&b_dev_new, Some(&i_dev_same_commit), false),
            StageDecision::SkipSameCommit
        );

        // 5b. Same channel dev: strictly newer built timestamp -> Upgrade; older/equal/missing -> KeepExisting.
        let i_dev_old = mk_probe(
            "e3",
            "dev-20261224-1234567 channel=dev commit=1234567 built=2026-12-24T10:00:00Z darwin/arm64",
        );
        assert!(matches!(
            decide_binary_staging(&b_dev_new, Some(&i_dev_old), false),
            StageDecision::Upgrade(_)
        ));
        let i_dev_newer = mk_probe(
            "e4",
            "dev-20261226-7654321 channel=dev commit=7654321 built=2026-12-26T10:00:00Z darwin/arm64",
        );
        assert!(matches!(
            decide_binary_staging(&b_dev_new, Some(&i_dev_newer), false),
            StageDecision::KeepExisting(_)
        ));
        let i_dev_no_ts = mk_probe("e5", "dev-local channel=dev commit=7654321 darwin/arm64");
        assert!(matches!(
            decide_binary_staging(&b_dev_new, Some(&i_dev_no_ts), false),
            StageDecision::KeepExisting(_)
        ));

        // 6a. Cross-channel -> Fail-Closed KeepExisting when force_sync=false; ForceReplace when force_sync=true.
        assert!(matches!(
            decide_binary_staging(&b_rel_120, Some(&i_dev_old), false),
            StageDecision::KeepExisting(_)
        ));
        assert!(matches!(
            decide_binary_staging(&b_rel_120, Some(&i_dev_old), true),
            StageDecision::ForceReplace(_)
        ));

        // 6b. Unparseable existing version -> Fail-Closed KeepExisting when force_sync=false.
        let i_garbage = mk_probe("g1", "custom-build-without-channel");
        assert!(matches!(
            decide_binary_staging(&b_rel_120, Some(&i_garbage), false),
            StageDecision::KeepExisting(_)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn test_stage_bundled_binaries_unix_permissions_anti_downgrade_and_symlink_rejection() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("hydra-stage-unix");
        let bundled = dir.join("bundled");
        let hydra_dir = dir.join(".hydra");
        fs::create_dir_all(&bundled).unwrap();

        let v120 = "v1.2.0 channel=release commit=1111111 built=2026-12-25T03:00:00Z darwin/arm64";
        write_mock_version_bin(&bundled.join("hydra-hub"), v120, "b1");
        write_mock_version_bin(&bundled.join("hydra-agent-server"), v120, "b1");
        write_mock_version_bin(&bundled.join("hydra"), v120, "b1");

        // 1. Initial install stages all 3 binaries with 0700 dirs and 0755 files, skipping live control in sandbox.
        let res1 = stage_bundled_binaries_in(&bundled, &hydra_dir, false, false).unwrap();
        assert!(res1.bundled_available);
        assert!(res1.skipped_live_control);
        assert!(!res1.hub_restarted);
        assert!(!res1.agent_restarted);
        assert_eq!(res1.items.len(), 3);
        assert!(res1.items.iter().all(|i| i.action == "installed"));

        let bin_dir = hydra_dir.join("bin");
        assert_eq!(
            fs::symlink_metadata(&hydra_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::symlink_metadata(&bin_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        for name in ["hub", "agent-server", "hydra"] {
            let p = bin_dir.join(name);
            assert!(p.is_file());
            assert_eq!(
                fs::symlink_metadata(&p).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }

        // 2. Second run with identical files -> skipped_same_sha.
        let res2 = stage_bundled_binaries_in(&bundled, &hydra_dir, false, false).unwrap();
        assert!(res2.items.iter().all(|i| i.action == "skipped_same_sha"));

        // 3. Simulate Web Fleet OTA upgrading hub to v1.5.0 -> Companion v1.2.0 MUST NOT downgrade!
        let v150 = "v1.5.0 channel=release commit=9999999 built=2026-12-28T03:00:00Z darwin/arm64";
        write_mock_version_bin(&bin_dir.join("hub"), v150, "ota");
        let res3 = stage_bundled_binaries_in(&bundled, &hydra_dir, false, false).unwrap();
        let hub_item = res3.items.iter().find(|i| i.name == "hub").unwrap();
        assert_eq!(hub_item.action, "kept_existing");
        assert!(run_version_smoke_test(&bin_dir.join("hub"))
            .unwrap()
            .contains("v1.5.0"));

        // 4. Manual force_sync replaces even when installed is newer.
        let res4 = stage_bundled_binaries_in(&bundled, &hydra_dir, true, false).unwrap();
        let hub_force = res4.items.iter().find(|i| i.name == "hub").unwrap();
        assert_eq!(hub_force.action, "force_replaced");
        assert!(run_version_smoke_test(&bin_dir.join("hub"))
            .unwrap()
            .contains("v1.2.0"));

        // 5. Symlink destination MUST fail closed even with force_sync=true!
        let evil = dir.join("evil");
        write_mock_version_bin(&evil, v120, "evil");
        let _ = fs::remove_file(bin_dir.join("hydra"));
        std::os::unix::fs::symlink(&evil, bin_dir.join("hydra")).unwrap();
        assert!(stage_bundled_binaries_in(&bundled, &hydra_dir, true, false).is_err());

        // 6. Windows v1 rejects HydraCli sidecar resolution.
        assert!(resolve_bundled_binary_in_dir(&bundled, BundledBinaryKind::HydraCli, true).is_err());

        // 7. Concurrent staging threads serialize cleanly with monotonic temp names ([MF-3]).
        let _ = fs::remove_file(bin_dir.join("hydra"));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let b = bundled.clone();
            let h = hydra_dir.clone();
            handles.push(std::thread::spawn(move || {
                stage_bundled_binaries_in(&b, &h, true, false)
            }));
        }
        for h in handles {
            let r = h.join().unwrap().unwrap();
            assert!(r.bundled_available);
            assert_eq!(r.items.len(), 3);
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
