mod archive;
mod http;
mod manifest;

use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::companion_state::{companion_prefs_path, read_companion_preferences};
#[cfg(any(target_os = "macos", test))]
use crate::security::has_control_chars;
#[cfg(target_os = "macos")]
use crate::security::sanitized_command;
use crate::security::{hydra_home_dir, shell_single_quote, validate_mirror_url};

pub use archive::{extract_verified_macos_app_bundle, MAX_UNCOMPRESSED_ARCHIVE_BYTES};
pub use http::{
    validate_redirect_target, GITHUB_ALLOWED_REDIRECT_HOSTS, MAX_ARCHIVE_BYTES,
    MAX_DESKTOP_BUILDS_BYTES, MAX_METADATA_BYTES, MAX_REDIRECT_HOPS,
};
pub use manifest::{
    commits_match, extract_dev_commit_from_release_meta, is_newer_version, parse_checksums_file,
    DEFAULT_GITHUB_REPO,
};

use archive::{atomic_install_file, create_private_staging_dir};
use http::{
    apply_mirror_url, build_secure_http_client, download_bounded_to_file_and_sha256,
    fetch_bounded_text, resolve_pinned_mirror_addrs,
};
use manifest::{
    fetch_dev_latest_commit, fetch_verified_desktop_build_entry, normalize_channel,
    resolve_release_endpoint,
};

pub fn embedded_companion_version() -> &'static str {
    env!("HYDRA_DESKTOP_VERSION")
}

pub fn embedded_companion_commit() -> &'static str {
    env!("HYDRA_DESKTOP_COMMIT")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct InstallNetworkOptions {
    pub channel: Option<String>,
    pub mirror_url: Option<String>,
    pub proxy_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub release_tag: String,
    pub channel: String,
    pub update_available: bool,
    pub asset_name: String,
    pub expected_sha256: String,
    pub release_url: String,
    pub strategy: String,
    pub app_bundle_path: Option<String>,
    pub app_bundle_writable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyUpdateResult {
    pub strategy: String,
    pub release_tag: String,
    pub asset_name: String,
    pub sha256: String,
    pub target_path: String,
    pub restarted: bool,
    pub install_command: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct InstallerRuntimeConfig {
    pub release_base_override: Option<String>,
    pub latest_api_override: Option<String>,
    pub dev_base_override: Option<String>,
    pub dev_release_api_override: Option<String>,
    pub allow_test_http_local: bool,
    pub target_os: String,
    pub target_arch: String,
    pub current_version: String,
    pub current_commit: String,
    pub last_applied_sha256: Option<String>,
    pub downloads_dir: PathBuf,
    pub current_app_bundle: Option<(PathBuf, bool)>,
}

impl InstallerRuntimeConfig {
    fn from_host() -> Result<Self, String> {
        let home = if cfg!(windows) {
            env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
        } else {
            env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
        }
        .map(PathBuf::from)
        .ok_or_else(|| "Missing user home directory environment variable".to_string())?;
        let target_os = match env::consts::OS {
            "macos" => "darwin".to_string(),
            "linux" => "linux".to_string(),
            "windows" => "windows".to_string(),
            other => {
                return Err(format!(
                    "Hydra Desktop installer supports macOS, Linux, and Windows (got '{other}')"
                ))
            }
        };
        let target_arch = match env::consts::ARCH {
            "aarch64" => "arm64".to_string(),
            "x86_64" => "amd64".to_string(),
            other => {
                return Err(format!(
                    "Unsupported CPU architecture '{other}' (expected arm64 or amd64)"
                ))
            }
        };
        let current_app_bundle = if target_os == "darwin" {
            env::current_exe()
                .ok()
                .and_then(|exe| detect_macos_app_bundle(&exe))
        } else {
            None
        };
        let prefs_hydra_dir = hydra_home_dir().ok();
        let last_applied_sha256 = prefs_hydra_dir
            .as_ref()
            .and_then(|dir| read_companion_preferences(&companion_prefs_path(dir)).ok())
            .and_then(|prefs| prefs.last_applied_companion_sha256);
        Ok(Self {
            release_base_override: None,
            latest_api_override: None,
            dev_base_override: None,
            dev_release_api_override: None,
            allow_test_http_local: false,
            target_os,
            target_arch,
            current_version: embedded_companion_version().to_string(),
            current_commit: embedded_companion_commit().to_string(),
            last_applied_sha256,
            downloads_dir: home.join("Downloads"),
            current_app_bundle,
        })
    }
}

/// Detects whether `exe_path` is running inside a macOS `<Name>.app/Contents/MacOS/<bin>`
/// bundle and whether its parent directory is writable (false when running from a read-only DMG).
pub fn detect_macos_app_bundle(exe_path: &Path) -> Option<(PathBuf, bool)> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let bundle_name = bundle_dir.file_name()?.to_str()?;
    if !bundle_name.ends_with(".app") {
        return None;
    }
    let writable = is_app_bundle_writable(bundle_dir);
    Some((bundle_dir.to_path_buf(), writable))
}

fn is_app_bundle_writable(bundle_dir: &Path) -> bool {
    let Some(parent) = bundle_dir.parent() else {
        return false;
    };
    if parent.to_string_lossy().starts_with("/Volumes/") {
        return false;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = parent.join(format!(
        ".hydra-desktop-write-probe.{}.{}",
        std::process::id(),
        stamp
    ));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn companion_strategy_and_asset(
    rt: &InstallerRuntimeConfig,
) -> Result<(&'static str, &'static str), String> {
    match (rt.target_os.as_str(), rt.target_arch.as_str()) {
        ("darwin", "arm64") => {
            if let Some((_, true)) = &rt.current_app_bundle {
                Ok(("macos_self_replace", "hydra-darwin-arm64.app.tar.gz"))
            } else {
                Ok(("macos_dmg_download", "hydra-darwin-arm64.dmg"))
            }
        }
        ("linux", "amd64") => Ok(("linux_deb_download", "hydra-linux-amd64.deb")),
        ("windows", "amd64") => Ok(("windows_nsis_installer", "hydra-windows-amd64-setup.exe")),
        (os, arch) => Err(format!(
            "Hydra Desktop packaged updates are not available for {os}-{arch}"
        )),
    }
}

struct ResolvedUpdateSession {
    client: Client,
    mirror_url: Option<Url>,
    download_base: String,
    check: UpdateCheckResult,
}

fn prepare_companion_update_session(
    opts: &InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<ResolvedUpdateSession, String> {
    let channel = normalize_channel(opts.channel.as_deref())?;
    let mirror_url = match opts.mirror_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => Some(validate_mirror_url(
            m,
            !rt.allow_test_http_local,
            rt.allow_test_http_local,
        )?),
        None => None,
    };
    let mirror_host = mirror_url
        .as_ref()
        .and_then(|u| u.host_str().map(str::to_string));
    let pinned_mirror = match &mirror_url {
        Some(u) => resolve_pinned_mirror_addrs(u, rt.allow_test_http_local)?,
        None => None,
    };

    let client = build_secure_http_client(
        mirror_host,
        pinned_mirror,
        opts.proxy_url.as_deref(),
        rt.allow_test_http_local,
    )?;

    let (mut resolved_channel, mut release_tag, mut download_base, mut release_url) =
        resolve_release_endpoint(
            &client,
            &channel,
            mirror_url.as_ref(),
            opts.proxy_url.as_deref(),
            rt,
        )?;

    let (strategy, asset_name) = companion_strategy_and_asset(rt)?;
    let fetch_checksums_and_expected =
        |base: &str| -> Result<(BTreeMap<String, String>, String), String> {
            let checksums_url = apply_mirror_url(
                &format!("{base}/hydra-desktop-checksums.txt"),
                mirror_url.as_ref(),
            );
            let checksums_raw = fetch_bounded_text(
                &client,
                &checksums_url,
                MAX_METADATA_BYTES,
                opts.proxy_url.as_deref(),
            )?;
            let checksums = parse_checksums_file(&checksums_raw);
            let expected = checksums.get(asset_name).cloned().ok_or_else(|| {
                format!("hydra-desktop-checksums.txt is missing SHA-256 entry for '{asset_name}'")
            })?;
            Ok((checksums, expected))
        };

    let (checksums, expected_sha) = match fetch_checksums_and_expected(&download_base) {
        Ok(pair) => pair,
        // BUG-UPD-2: On `channel="auto"`, if `releases/latest` is an older pre-Windows release
        // missing this platform's asset or checksums file, smoothly fall back to `dev-latest`.
        Err(_) if channel == "auto" && resolved_channel == "release" => {
            resolved_channel = "dev".to_string();
            release_tag = "dev-latest".to_string();
            download_base = rt.dev_base_override.clone().unwrap_or_else(|| {
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/dev-latest")
            });
            release_url = rt.dev_base_override.clone().unwrap_or_else(|| {
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/dev-latest")
            });
            fetch_checksums_and_expected(&download_base)?
        }
        Err(e) => return Err(e),
    };

    let platform_key = format!("{}-{}", rt.target_os, rt.target_arch);
    let verified_build = fetch_verified_desktop_build_entry(
        &client,
        &download_base,
        mirror_url.as_ref(),
        opts.proxy_url.as_deref(),
        &platform_key,
        asset_name,
        &checksums,
    );

    let latest_version = verified_build
        .as_ref()
        .filter(|b| !b.version.is_empty())
        .map(|b| b.version.trim_start_matches('v').to_string())
        .unwrap_or_else(|| release_tag.trim_start_matches('v').to_string());

    // BUG-UPD-1 + per-platform OTA:
    // - `last_applied_sha256 == expected_sha` immediately marks up-to-date.
    // - On `dev`, prefer the cryptographically verified per-platform `desktop-builds.json` commit
    //   so Mac/Linux never see false update prompts when only Windows was rebuilt; fall back to
    //   global `dev-latest` release metadata only when `desktop-builds.json` is absent/rejected.
    let update_available = if resolved_channel == "dev" {
        if rt.last_applied_sha256.as_deref() == Some(expected_sha.as_str()) {
            false
        } else if !rt.current_commit.is_empty() {
            let per_platform_commit = verified_build
                .as_ref()
                .filter(|b| !b.commit.is_empty())
                .map(|b| b.commit.clone());
            let remote_commit = per_platform_commit
                .or_else(|| fetch_dev_latest_commit(&client, opts.proxy_url.as_deref(), rt));
            if let Some(ref rc) = remote_commit {
                !commits_match(&rt.current_commit, rc)
            } else {
                true
            }
        } else {
            true
        }
    } else {
        is_newer_version(&rt.current_version, &latest_version)
    };

    let check = UpdateCheckResult {
        current_version: rt.current_version.clone(),
        latest_version,
        release_tag,
        channel: resolved_channel,
        update_available,
        asset_name: asset_name.to_string(),
        expected_sha256: expected_sha,
        release_url,
        strategy: strategy.to_string(),
        app_bundle_path: rt
            .current_app_bundle
            .as_ref()
            .map(|(p, _)| p.to_string_lossy().into_owned()),
        app_bundle_writable: rt
            .current_app_bundle
            .as_ref()
            .map(|(_, w)| *w)
            .unwrap_or(false),
    };

    Ok(ResolvedUpdateSession {
        client,
        mirror_url,
        download_base,
        check,
    })
}

pub(crate) fn check_companion_update_with_runtime(
    opts: InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<UpdateCheckResult, String> {
    let session = prepare_companion_update_session(&opts, rt)?;
    Ok(session.check)
}

pub(crate) fn apply_companion_update_with_runtime(
    opts: InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<ApplyUpdateResult, String> {
    let session = prepare_companion_update_session(&opts, rt)?;
    let check = session.check;

    let staging_dir = create_private_staging_dir("hydra-desktop-upd")?;
    let asset_path = staging_dir.join(&check.asset_name);
    let asset_url = apply_mirror_url(
        &format!("{}/{}", session.download_base, check.asset_name),
        session.mirror_url.as_ref(),
    );

    let outcome = (|| -> Result<ApplyUpdateResult, String> {
        let actual_sha = download_bounded_to_file_and_sha256(
            &session.client,
            &asset_url,
            &asset_path,
            MAX_ARCHIVE_BYTES,
            opts.proxy_url.as_deref(),
        )?;
        if actual_sha != check.expected_sha256 {
            return Err(format!(
                "SHA-256 checksum mismatch for '{}': expected {}, got {actual_sha}",
                check.asset_name, check.expected_sha256
            ));
        }

        match check.strategy.as_str() {
            "macos_self_replace" => {
                let (current_app, writable) = rt.current_app_bundle.as_ref().ok_or_else(|| {
                    "Cannot self-replace: current macOS .app bundle not detected".to_string()
                })?;
                if !*writable {
                    return Err("Current macOS .app bundle is not writable".to_string());
                }
                let cur_meta = fs::symlink_metadata(current_app).map_err(|e| {
                    format!("Inspect current .app bundle '{}': {e}", current_app.display())
                })?;
                if cur_meta.file_type().is_symlink() || !cur_meta.is_dir() {
                    return Err(format!(
                        "Refusing to self-replace non-directory or symlink .app bundle '{}'",
                        current_app.display()
                    ));
                }
                let parent_dir = current_app
                    .parent()
                    .ok_or_else(|| "Current .app bundle missing parent directory".to_string())?;
                let stamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let sibling_stage = parent_dir.join(format!(
                    ".hydra-desktop-stage.{}.{stamp}",
                    std::process::id()
                ));
                fs::create_dir_all(&sibling_stage).map_err(|e| {
                    format!("Create sibling staging dir '{}': {e}", sibling_stage.display())
                })?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&sibling_stage, fs::Permissions::from_mode(0o700))
                        .map_err(|e| {
                            let _ = fs::remove_dir_all(&sibling_stage);
                            format!("Chmod sibling staging dir '{}': {e}", sibling_stage.display())
                        })?;
                }

                let extracted_app =
                    match extract_verified_macos_app_bundle(&asset_path, &sibling_stage) {
                        Ok(p) => p,
                        Err(e) => {
                            let _ = fs::remove_dir_all(&sibling_stage);
                            return Err(e);
                        }
                    };

                let backup_app = parent_dir.join(format!(
                    ".Hydra.app.bak.{}.{stamp}",
                    std::process::id()
                ));

                // Atomic swap with rollback.
                fs::rename(current_app, &backup_app).map_err(|e| {
                    let _ = fs::remove_dir_all(&sibling_stage);
                    format!("Backup current .app bundle: {e}")
                })?;
                if let Err(e) = fs::rename(&extracted_app, current_app) {
                    let _ = fs::rename(&backup_app, current_app);
                    let _ = fs::remove_dir_all(&sibling_stage);
                    return Err(format!("Replace .app bundle (rolled back): {e}"));
                }

                let _ = fs::remove_dir_all(&backup_app);
                let _ = fs::remove_dir_all(&sibling_stage);

                // Do NOT launch a second app instance here while the current process is still
                // running; `lib.rs:apply_companion_update` spawns a detached wait-for-exit
                // relaunch helper, records `last_applied_companion_sha256`, shuts down managed
                // processes, and exits this instance cleanly (symmetric with Windows NSIS).
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: current_app.to_string_lossy().into_owned(),
                    restarted: false,
                    install_command: None,
                    message: "Updated Hydra bundle on disk. Ready to restart into the new version."
                        .to_string(),
                })
            }
            "macos_dmg_download" => {
                let installed =
                    atomic_install_file(&asset_path, &rt.downloads_dir, &check.asset_name, 0o644)?;
                let target_str = installed.to_string_lossy().into_owned();
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: target_str.clone(),
                    restarted: false,
                    install_command: None,
                    message: format!(
                        "Verified DMG saved to {target_str}. Open it and drag Hydra.app to Applications."
                    ),
                })
            }
            "linux_deb_download" => {
                let installed =
                    atomic_install_file(&asset_path, &rt.downloads_dir, &check.asset_name, 0o644)?;
                let target_str = installed.to_string_lossy().into_owned();
                let cmd = format!("sudo dpkg -i {}", shell_single_quote(&target_str));
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: target_str.clone(),
                    restarted: false,
                    install_command: Some(cmd.clone()),
                    message: format!(
                        "Verified .deb package saved to {target_str}. Run `{cmd}` in a terminal to upgrade."
                    ),
                })
            }
            "windows_nsis_installer" => {
                // [W-UPD-1]: SHA-256 verified against hydra-desktop-checksums.txt; NEVER touch
                // Zone.Identifier ADS or attempt SmartScreen bypass; caller gracefully shuts down
                // embedded sidecars before launching directly (no cmd.exe).
                let installed =
                    atomic_install_file(&asset_path, &rt.downloads_dir, &check.asset_name, 0o755)?;
                let target_str = installed.to_string_lossy().into_owned();
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: target_str.clone(),
                    restarted: false,
                    install_command: None,
                    message: format!(
                        "Verified Windows installer saved to {target_str}. Launch it to complete the upgrade."
                    ),
                })
            }
            other => Err(format!("Unsupported update strategy '{other}'")),
        }
    })();

    let _ = fs::remove_dir_all(&staging_dir);
    // Do NOT pre-record `last_applied_companion_sha256` here: download-only strategies
    // (`macos_dmg_download`, `linux_deb_download`) require manual installation, and
    // self-restart strategies (`macos_self_replace`, `windows_nsis_installer`) persist the
    // hash in `lib.rs:apply_companion_update` strictly AFTER the relaunch/installer helper
    // has spawned successfully, preventing permanent update lockout on spawn failure.
    outcome
}

/// Static POSIX shell script for macOS single-instance self-update relaunch.
/// Zero string interpolation: `old_pid` and `app_path` are passed strictly as positional
/// arguments (`$1` and `$2`). Waits up to 15s for the old PID to exit cleanly (with a
/// SIGTERM fallback if still alive), then opens the updated `.app` bundle WITHOUT `-n`.
pub const MACOS_RELAUNCH_SCRIPT: &str = concat!(
    "pid=\"$1\"\n",
    "app=\"$2\"\n",
    "i=0\n",
    "while [ \"$i\" -lt 150 ] && /bin/kill -0 \"$pid\" 2>/dev/null; do\n",
    "  /bin/sleep 0.1\n",
    "  i=$((i + 1))\n",
    "done\n",
    "if /bin/kill -0 \"$pid\" 2>/dev/null; then\n",
    "  /bin/kill -TERM \"$pid\" 2>/dev/null || true\n",
    "  j=0\n",
    "  while [ \"$j\" -lt 30 ] && /bin/kill -0 \"$pid\" 2>/dev/null; do\n",
    "    /bin/sleep 0.1\n",
    "    j=$((j + 1))\n",
    "  done\n",
    "fi\n",
    "exec /usr/bin/open \"$app\"\n",
);

#[cfg(any(target_os = "macos", test))]
fn validate_macos_relaunch_inputs_with_sandbox(
    app_path: &Path,
    old_pid: u32,
    sandboxed: bool,
) -> Result<(), String> {
    if old_pid == 0 {
        return Err("Refusing macOS relaunch: old_pid must be greater than 0".to_string());
    }
    if sandboxed {
        return Err(
            "Refusing macOS relaunch in sandboxed/test environment (HYDRA_NO_SERVICE_CTL / sandbox HOME)"
                .to_string(),
        );
    }
    if !app_path.is_absolute() {
        return Err(format!(
            "Refusing macOS relaunch: app path '{}' must be absolute",
            app_path.display()
        ));
    }
    let path_str = app_path
        .to_str()
        .ok_or_else(|| "Refusing macOS relaunch: app path is not valid UTF-8".to_string())?;
    if has_control_chars(path_str) {
        return Err(
            "Refusing macOS relaunch: app path must not contain control characters".to_string(),
        );
    }
    let file_name = app_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !file_name.ends_with(".app") || file_name == ".app" {
        return Err(format!(
            "Refusing macOS relaunch: app path '{}' must be a .app bundle",
            app_path.display()
        ));
    }
    let meta = crate::security::assert_not_reparse_or_symlink(app_path)?;
    if !meta.is_dir() {
        return Err(format!(
            "Refusing macOS relaunch: app path '{}' is not a directory",
            app_path.display()
        ));
    }
    Ok(())
}

/// Spawns a detached POSIX session helper that waits for `old_pid` to exit and then
/// launches the replaced macOS `.app` bundle via `/usr/bin/open "$app"` (without `-n`),
/// preventing duplicate instances during self-update.
#[cfg(target_os = "macos")]
pub fn spawn_macos_relaunch_after_exit(app_path: &Path, old_pid: u32) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    extern "C" {
        fn setsid() -> i32;
    }

    validate_macos_relaunch_inputs_with_sandbox(
        app_path,
        old_pid,
        crate::security::is_sandboxed_service_env(),
    )?;

    let mut cmd = sanitized_command(Path::new("/bin/sh"));
    cmd.arg("-c")
        .arg(MACOS_RELAUNCH_SCRIPT)
        .arg("hydra-relaunch")
        .arg(old_pid.to_string())
        .arg(app_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // SAFETY: `setsid(2)` is async-signal-safe per POSIX.1-2008 and detaches the
    // relaunch helper into a new session so terminating the old app process cannot
    // signal or kill the helper before `/usr/bin/open` runs.
    unsafe {
        cmd.pre_exec(|| {
            if setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to spawn macOS relaunch helper: {e}"))
}

#[cfg(not(target_os = "macos"))]
pub fn spawn_macos_relaunch_after_exit(_app_path: &Path, _old_pid: u32) -> Result<(), String> {
    Err("macOS relaunch helper is only supported on macOS".to_string())
}

pub fn check_companion_update(opts: InstallNetworkOptions) -> Result<UpdateCheckResult, String> {
    let rt = InstallerRuntimeConfig::from_host()?;
    check_companion_update_with_runtime(opts, &rt)
}

pub fn apply_companion_update(opts: InstallNetworkOptions) -> Result<ApplyUpdateResult, String> {
    let rt = InstallerRuntimeConfig::from_host()?;
    apply_companion_update_with_runtime(opts, &rt)
}

#[cfg(test)]
mod tests;
