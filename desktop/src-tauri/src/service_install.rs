use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::companion_state::{
    validate_local_hub_bind_addr, validate_local_hub_origin, validate_tailscale_hub_origin,
    HubNetworkMode,
};
use crate::config::ensure_private_config_dir;
use crate::security::{
    has_control_chars, hydra_home_dir, is_loopback_host, is_reparse_or_symlink,
    is_sandboxed_service_env, validate_cli_arg,
};
#[cfg(unix)]
use crate::security::sanitized_command;
#[cfg(not(windows))]
use crate::system::split_systemd_tokens;
use crate::system::{augmented_search_dirs, find_hydra_binary, ServiceStatus};

fn default_tailscale_network_mode() -> HubNetworkMode {
    HubNetworkMode::Tailscale
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HubServiceInstallRequest {
    #[serde(default = "default_tailscale_network_mode")]
    pub network_mode: HubNetworkMode,
    #[serde(default)]
    pub public_url: String,
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub allowed_users: Option<String>,
    #[serde(default)]
    pub db_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceInstallResult {
    pub service_name: String,
    pub manager: String,
    pub unit_path: String,
    pub installed: bool,
    pub started: bool,
    pub skipped_live_control: bool,
    pub detail: String,
}

pub fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn strip_control_chars(s: &str) -> String {
    s.chars()
        .filter(|&c| !c.is_control())
        .collect()
}

pub fn systemd_escape(s: &str) -> String {
    strip_control_chars(s)
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
        .replace('$', "$$")
}

pub fn systemd_env_escape(s: &str) -> String {
    strip_control_chars(s)
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
}

pub fn systemd_path_escape(s: &str) -> String {
    strip_control_chars(s).replace('%', "%%")
}

/// Validates a loopback-only bind address (`127.0.0.1:8080`, `localhost:8080`, `[::1]:8080`).
/// Rejects embedded credentials, query, fragment, and non-empty path segments.
pub fn validate_loopback_bind_addr(raw: &str) -> Result<String, String> {
    let trimmed = validate_cli_arg("addr", raw)?;
    if trimmed.contains('/') || trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('@') {
        return Err(format!(
            "Invalid bind address '{trimmed}': must be plain host:port without credentials, path, query, or fragment"
        ));
    }
    let parsed = Url::parse(&format!("http://{trimmed}"))
        .map_err(|e| format!("Invalid bind address '{trimmed}': {e}"))?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return Err(format!(
            "Invalid bind address '{trimmed}': must be plain host:port without credentials, path, query, or fragment"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("Bind address '{trimmed}' missing host"))?;
    if !is_loopback_host(host) {
        return Err(format!(
            "Refusing non-loopback Hub bind address '{trimmed}' in --tailscale-serve mode (must be 127.0.0.1, localhost, or [::1])"
        ));
    }
    let port = parsed
        .port()
        .ok_or_else(|| format!("Bind address '{trimmed}' must specify an explicit port"))?;
    if port == 0 {
        return Err("Bind address port must be in 1..65535".to_string());
    }
    Ok(format!("{host}:{port}"))
}

/// Validates `--public-url` for Tailscale Serve mode (strictly non-loopback HTTPS, normalized origin).
pub fn validate_hub_service_public_url(raw: &str) -> Result<String, String> {
    validate_tailscale_hub_origin(raw)
}

/// Validates optional comma-separated `--allowed-tailscale-users` CSV.
pub fn validate_allowed_tailscale_users(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = raw else {
        return Ok(None);
    };
    if has_control_chars(s) {
        return Err("allowed_users must not contain control characters".to_string());
    }
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let mut users = Vec::new();
    for part in trimmed.split(',') {
        let u = part.trim();
        if u.is_empty() {
            continue;
        }
        if u.starts_with('-') || u.chars().any(char::is_whitespace) {
            return Err(format!("Invalid Tailscale user entry '{u}'"));
        }
        users.push(u.to_string());
    }
    if users.is_empty() {
        return Ok(None);
    }
    Ok(Some(users.join(",")))
}

pub fn render_hub_launchd_plist(
    hub_bin: &Path,
    db_path: &Path,
    addr: &str,
    public_url: &str,
    allowed_users: Option<&str>,
    home_dir: &Path,
    log_dir: &Path,
) -> String {
    render_hub_launchd_plist_for_mode(
        hub_bin,
        db_path,
        HubNetworkMode::Tailscale,
        addr,
        public_url,
        allowed_users,
        home_dir,
        log_dir,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn render_hub_launchd_plist_for_mode(
    hub_bin: &Path,
    db_path: &Path,
    mode: HubNetworkMode,
    addr: &str,
    public_url: &str,
    allowed_users: Option<&str>,
    home_dir: &Path,
    log_dir: &Path,
) -> String {
    let work_dir = db_path.parent().unwrap_or(home_dir);
    let mut mode_args = String::new();
    match mode {
        HubNetworkMode::Local => {
            mode_args.push_str(
                "    <string>--secure-cookies=false</string>\n    <string>--allow-funnel=false</string>\n",
            );
        }
        HubNetworkMode::Tailscale => {
            mode_args.push_str(
                "    <string>--secure-cookies=true</string>\n    <string>--tailscale-serve</string>\n    <string>--allow-funnel=false</string>\n",
            );
            if let Some(users) = allowed_users {
                mode_args.push_str(&format!(
                    "    <string>--allowed-tailscale-users</string>\n    <string>{}</string>\n",
                    xml_escape(users)
                ));
            }
        }
    }
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hydra.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>{hub_bin}</string>
    <string>serve</string>
    <string>--db</string>
    <string>{db_path}</string>
    <string>--addr</string>
    <string>{addr}</string>
    <string>--public-url</string>
    <string>{public_url}</string>
{mode_args}    <string>--hub-service-label</string>
    <string>com.hydra.hub</string>
  </array>
  <key>WorkingDirectory</key>
  <string>{work_dir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>{log_file}</string>
  <key>StandardErrorPath</key>
  <string>{log_file}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>{home_dir}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
</dict>
</plist>
"#,
        hub_bin = xml_escape(&hub_bin.to_string_lossy()),
        db_path = xml_escape(&db_path.to_string_lossy()),
        addr = xml_escape(addr),
        public_url = xml_escape(public_url),
        mode_args = mode_args,
        work_dir = xml_escape(&work_dir.to_string_lossy()),
        log_file = xml_escape(&log_dir.join("hub.log").to_string_lossy()),
        home_dir = xml_escape(&home_dir.to_string_lossy()),
    )
}

pub fn render_hub_systemd_unit(
    hub_bin: &Path,
    db_path: &Path,
    addr: &str,
    public_url: &str,
    allowed_users: Option<&str>,
    home_dir: &Path,
) -> String {
    render_hub_systemd_unit_for_mode(
        hub_bin,
        db_path,
        HubNetworkMode::Tailscale,
        addr,
        public_url,
        allowed_users,
        home_dir,
    )
}

pub fn render_hub_systemd_unit_for_mode(
    hub_bin: &Path,
    db_path: &Path,
    mode: HubNetworkMode,
    addr: &str,
    public_url: &str,
    allowed_users: Option<&str>,
    home_dir: &Path,
) -> String {
    let work_dir = db_path.parent().unwrap_or(home_dir);
    let (description, mut exec_start) = match mode {
        HubNetworkMode::Local => (
            "Hydra Pure Relay Hub (Local Loopback)",
            format!(
                "\"{}\" serve --db \"{}\" --addr \"{}\" --public-url \"{}\" --secure-cookies=false --allow-funnel=false --hub-service-name \"hydra-hub\"",
                systemd_escape(&hub_bin.to_string_lossy()),
                systemd_escape(&db_path.to_string_lossy()),
                systemd_escape(addr),
                systemd_escape(public_url),
            ),
        ),
        HubNetworkMode::Tailscale => (
            "Hydra Pure Relay Hub (Tailscale Serve)",
            format!(
                "\"{}\" serve --db \"{}\" --addr \"{}\" --public-url \"{}\" --secure-cookies=true --tailscale-serve --allow-funnel=false --hub-service-name \"hydra-hub\"",
                systemd_escape(&hub_bin.to_string_lossy()),
                systemd_escape(&db_path.to_string_lossy()),
                systemd_escape(addr),
                systemd_escape(public_url),
            ),
        ),
    };
    if mode == HubNetworkMode::Tailscale {
        if let Some(users) = allowed_users {
            exec_start.push_str(&format!(
                " --allowed-tailscale-users \"{}\"",
                systemd_escape(users)
            ));
        }
    }
    format!(
        r#"[Unit]
Description={description}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory={work_dir}
Environment="HOME={home_dir}"
Environment="LANG=C.UTF-8"
ExecStart={exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
"#,
        description = description,
        work_dir = systemd_path_escape(&work_dir.to_string_lossy()),
        home_dir = systemd_env_escape(&home_dir.to_string_lossy()),
        exec_start = exec_start,
    )
}

pub fn render_agent_launchd_plist(
    agent_bin: &Path,
    config_dir: &Path,
    home_dir: &Path,
    log_dir: &Path,
    service_path: &str,
) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hydra.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>{agent_bin}</string>
    <string>serve</string>
    <string>--config-dir</string>
    <string>{config_dir}</string>
    <string>--peer-enabled</string>
  </array>
  <key>WorkingDirectory</key>
  <string>{home_dir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>{log_file}</string>
  <key>StandardErrorPath</key>
  <string>{log_file}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>{home_dir}</string>
    <key>PATH</key>
    <string>{service_path}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
</dict>
</plist>
"#,
        agent_bin = xml_escape(&agent_bin.to_string_lossy()),
        config_dir = xml_escape(&config_dir.to_string_lossy()),
        home_dir = xml_escape(&home_dir.to_string_lossy()),
        log_file = xml_escape(&log_dir.join("agent-server.log").to_string_lossy()),
        service_path = xml_escape(service_path),
    )
}

pub fn render_agent_systemd_unit(
    agent_bin: &Path,
    config_dir: &Path,
    home_dir: &Path,
    service_path: &str,
) -> String {
    let exec_start = format!(
        "\"{}\" serve --config-dir \"{}\" --peer-enabled",
        systemd_escape(&agent_bin.to_string_lossy()),
        systemd_escape(&config_dir.to_string_lossy()),
    );
    format!(
        r#"[Unit]
Description=Hydra Agent Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory={home_dir}
Environment="HOME={home_env}"
Environment="PATH={path_env}"
Environment="LANG=C.UTF-8"
ExecStart={exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
"#,
        home_dir = systemd_path_escape(&home_dir.to_string_lossy()),
        home_env = systemd_env_escape(&home_dir.to_string_lossy()),
        path_env = systemd_env_escape(service_path),
        exec_start = exec_start,
    )
}

fn ensure_service_parent_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(format!("Refusing symlink service directory '{}'", dir.display()));
        }
        if !meta.is_dir() {
            return Err(format!("Service directory '{}' is not a directory", dir.display()));
        }
        return Ok(());
    }
    fs::create_dir_all(dir)
        .map_err(|e| format!("Create service directory '{}': {e}", dir.display()))
}

fn atomic_write_service_file(
    target: &Path,
    content: &[u8],
    validate_plutil: bool,
) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Service file missing parent directory".to_string())?;
    ensure_service_parent_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite symlink service file '{}'",
                target.display()
            ));
        }
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(
        ".{}.tmp.{}.{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("service"),
        std::process::id(),
        stamp
    ));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o644);
    }

    let mut f = opts
        .open(&tmp_path)
        .map_err(|e| format!("Create temp service file '{}': {e}", tmp_path.display()))?;
    if let Err(e) = f.write_all(content).and_then(|()| f.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp service file '{}': {e}", tmp_path.display()));
    }
    drop(f);

    if validate_plutil {
        #[cfg(target_os = "macos")]
        {
            let plutil = if Path::new("/usr/bin/plutil").is_file() {
                Path::new("/usr/bin/plutil")
            } else {
                Path::new("plutil")
            };
            let out = sanitized_command(plutil)
                .args(["-lint", &tmp_path.to_string_lossy()])
                .output()
                .map_err(|e| {
                    let _ = fs::remove_file(&tmp_path);
                    format!("Run plutil -lint: {e}")
                })?;
            if !out.status.success() {
                let _ = fs::remove_file(&tmp_path);
                let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                return Err(format!("Generated LaunchAgent plist failed plutil -lint: {msg}"));
            }
        }
    }

    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to overwrite symlink service file '{}'",
                target.display()
            ));
        }
    }

    fs::rename(&tmp_path, target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Install service file '{}': {e}", target.display())
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o644));
    }
    Ok(())
}

fn static_service_path_string() -> String {
    let dirs: Vec<PathBuf> = augmented_search_dirs()
        .into_iter()
        .filter(|d| !has_control_chars(&d.to_string_lossy()))
        .collect();
    env::join_paths(dirs)
        .ok()
        .map(|os| os.to_string_lossy().into_owned())
        .filter(|s| !has_control_chars(s))
        .unwrap_or_else(|| "/usr/local/bin:/usr/bin:/bin".to_string())
}

fn validate_db_path(custom: &str) -> Result<PathBuf, String> {
    let clean = validate_cli_arg("db_path", custom)?;
    let p = PathBuf::from(&clean);
    if !p.is_absolute() {
        return Err("db_path must be an absolute path".to_string());
    }
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("db_path must not contain '..' path traversal segments".to_string());
    }
    if let Ok(meta) = fs::symlink_metadata(&p) {
        if meta.file_type().is_symlink() {
            return Err(format!("Refusing symlink db_path '{}'", p.display()));
        }
        if meta.is_dir() {
            return Err(format!("db_path '{}' must not be a directory", p.display()));
        }
    }
    if let Some(parent) = p.parent() {
        if let Ok(meta) = fs::symlink_metadata(parent) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing symlink parent directory '{}' for db_path",
                    parent.display()
                ));
            }
        }
    }
    Ok(p)
}

#[cfg(target_os = "macos")]
fn current_uid_string() -> String {
    sanitized_command(Path::new("/usr/bin/id"))
        .arg("-u")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or_else(|| "501".to_string())
}

fn activate_macos_launchd(label: &str, plist_path: &Path) -> Result<(bool, bool, String), String> {
    if is_sandboxed_service_env() {
        return Ok((
            false,
            true,
            format!(
                "Installed LaunchAgent plist '{}' (skipped live launchctl activation in sandbox/test mode)",
                plist_path.display()
            ),
        ));
    }
    #[cfg(target_os = "macos")]
    {
        let uid = current_uid_string();
        let domain = format!("gui/{uid}");
        let target = format!("gui/{uid}/{label}");
        let _ = sanitized_command(Path::new("/bin/launchctl"))
            .args(["bootout", &target])
            .output();
        // `launchctl bootout` can tear down asynchronously on macOS, briefly returning
        // errno 5 on an immediate `bootstrap`; retry with short bounded backoff.
        let mut last_err = String::new();
        for attempt in 0..3 {
            let out = sanitized_command(Path::new("/bin/launchctl"))
                .args(["bootstrap", &domain, &plist_path.to_string_lossy()])
                .output()
                .map_err(|e| format!("Invoke /bin/launchctl bootstrap: {e}"))?;
            if out.status.success() {
                return Ok((
                    true,
                    false,
                    format!("Installed and started macOS LaunchAgent '{label}'"),
                ));
            }
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            last_err = if msg.is_empty() {
                format!("launchctl bootstrap failed with {}", out.status)
            } else {
                msg
            };
            if attempt < 2 {
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }
        Err(last_err)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (label, plist_path);
        Ok((false, true, "Not running on macOS".to_string()))
    }
}

fn activate_linux_systemd(unit_name: &str, unit_path: &Path) -> Result<(bool, bool, String), String> {
    if is_sandboxed_service_env() {
        return Ok((
            false,
            true,
            format!(
                "Installed systemd user unit '{}' (skipped live systemctl --user activation in sandbox/test mode)",
                unit_path.display()
            ),
        ));
    }
    #[cfg(target_os = "linux")]
    {
        let reload = sanitized_command(Path::new("systemctl"))
            .args(["--user", "daemon-reload"])
            .output()
            .map_err(|e| format!("Invoke systemctl --user daemon-reload: {e}"))?;
        if !reload.status.success() {
            let msg = String::from_utf8_lossy(&reload.stderr).trim().to_string();
            return Err(format!("systemctl --user daemon-reload failed: {msg}"));
        }
        let enable = sanitized_command(Path::new("systemctl"))
            .args(["--user", "enable", "--now", unit_name])
            .output()
            .map_err(|e| format!("Invoke systemctl --user enable --now: {e}"))?;
        if !enable.status.success() {
            let msg = String::from_utf8_lossy(&enable.stderr).trim().to_string();
            return Err(format!("systemctl --user enable --now {unit_name} failed: {msg}"));
        }
        Ok((
            true,
            false,
            format!("Installed and started systemd user service '{unit_name}'"),
        ))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (unit_name, unit_path);
        Ok((false, true, "Not running on Linux".to_string()))
    }
}

/// Installs the user-level Hub service (`com.hydra.hub.plist` / `hydra-hub.service`) in either
/// `HubNetworkMode::Local` (loopback `127.0.0.1:<1024..=65535>`, `http://127.0.0.1:<port>`,
/// `--secure-cookies=false`, `--allow-funnel=false`, NO `--tailscale-serve`, NO `--allowed-tailscale-users`)
/// or `HubNetworkMode::Tailscale` (loopback `--addr`, non-loopback HTTPS `--public-url`,
/// `--secure-cookies=true`, `--tailscale-serve`, `--allow-funnel=false`).
/// Zero repo dependency, zero `sudo`, zero `sh -c`, P0 sandbox guarded.
pub fn install_hub_service_at(
    home_dir: &Path,
    hydra_dir: &Path,
    hub_bin: &Path,
    req: &HubServiceInstallRequest,
    target_os: &str,
) -> Result<ServiceInstallResult, String> {
    let (addr, public_url, allowed_users) = match req.network_mode {
        HubNetworkMode::Local => {
            let raw_addr = req.addr.as_deref().unwrap_or("127.0.0.1:8080");
            let (clean_addr, port) = validate_local_hub_bind_addr(raw_addr)?;
            let canonical_url = format!("http://127.0.0.1:{port}");
            if !req.public_url.trim().is_empty() {
                let (validated_url, url_port) = validate_local_hub_origin(&req.public_url)?;
                if url_port != port || validated_url != canonical_url {
                    return Err(format!(
                        "Local Hub --public-url '{validated_url}' must match --addr '{clean_addr}'"
                    ));
                }
            }
            if validate_allowed_tailscale_users(req.allowed_users.as_deref())?.is_some() {
                return Err(
                    "allowed_users (--allowed-tailscale-users) is forbidden in local standalone mode"
                        .to_string(),
                );
            }
            (clean_addr, canonical_url, None)
        }
        HubNetworkMode::Tailscale => {
            let public_url = validate_hub_service_public_url(&req.public_url)?;
            let addr =
                validate_loopback_bind_addr(req.addr.as_deref().unwrap_or("127.0.0.1:8080"))?;
            let allowed_users = validate_allowed_tailscale_users(req.allowed_users.as_deref())?;
            (addr, public_url, allowed_users)
        }
    };

    let db_path = match req.db_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => validate_db_path(custom)?,
        None => hydra_dir.join("hub.db"),
    };

    ensure_private_config_dir(hydra_dir)?;
    let log_dir = hydra_dir.join("logs");
    ensure_private_config_dir(&log_dir)?;

    match target_os {
        "macos" => {
            let plist_path = home_dir.join("Library/LaunchAgents/com.hydra.hub.plist");
            let xml = render_hub_launchd_plist_for_mode(
                hub_bin,
                &db_path,
                req.network_mode,
                &addr,
                &public_url,
                allowed_users.as_deref(),
                home_dir,
                &log_dir,
            );
            atomic_write_service_file(&plist_path, xml.as_bytes(), true)?;
            let (started, skipped, detail) = activate_macos_launchd("com.hydra.hub", &plist_path)?;
            Ok(ServiceInstallResult {
                service_name: "com.hydra.hub".to_string(),
                manager: "launchd (user)".to_string(),
                unit_path: plist_path.to_string_lossy().into_owned(),
                installed: true,
                started,
                skipped_live_control: skipped,
                detail,
            })
        }
        "linux" => {
            let unit_path = home_dir.join(".config/systemd/user/hydra-hub.service");
            let unit = render_hub_systemd_unit_for_mode(
                hub_bin,
                &db_path,
                req.network_mode,
                &addr,
                &public_url,
                allowed_users.as_deref(),
                home_dir,
            );
            atomic_write_service_file(&unit_path, unit.as_bytes(), false)?;
            let (started, skipped, detail) =
                activate_linux_systemd("hydra-hub.service", &unit_path)?;
            Ok(ServiceInstallResult {
                service_name: "hydra-hub.service".to_string(),
                manager: "systemd --user".to_string(),
                unit_path: unit_path.to_string_lossy().into_owned(),
                installed: true,
                started,
                skipped_live_control: skipped,
                detail,
            })
        }
        other => Err(format!(
            "User service installation is only supported on macOS and Linux (got '{other}')"
        )),
    }
}

/// Installs the user-level Agent service (`com.hydra.agent.plist` / `hydra-agent.service`)
/// with augmented static `PATH`. Zero repo dependency, zero `sudo`, zero `sh -c`, P0 sandbox guarded.
pub fn install_agent_service_at(
    home_dir: &Path,
    hydra_dir: &Path,
    agent_bin: &Path,
    target_os: &str,
) -> Result<ServiceInstallResult, String> {
    ensure_private_config_dir(hydra_dir)?;
    let log_dir = hydra_dir.join("logs");
    ensure_private_config_dir(&log_dir)?;
    let service_path = static_service_path_string();

    match target_os {
        "macos" => {
            let plist_path = home_dir.join("Library/LaunchAgents/com.hydra.agent.plist");
            let xml = render_agent_launchd_plist(
                agent_bin,
                hydra_dir,
                home_dir,
                &log_dir,
                &service_path,
            );
            atomic_write_service_file(&plist_path, xml.as_bytes(), true)?;
            let (started, skipped, detail) =
                activate_macos_launchd("com.hydra.agent", &plist_path)?;
            Ok(ServiceInstallResult {
                service_name: "com.hydra.agent".to_string(),
                manager: "launchd (user)".to_string(),
                unit_path: plist_path.to_string_lossy().into_owned(),
                installed: true,
                started,
                skipped_live_control: skipped,
                detail,
            })
        }
        "linux" => {
            let unit_path = home_dir.join(".config/systemd/user/hydra-agent.service");
            let unit =
                render_agent_systemd_unit(agent_bin, hydra_dir, home_dir, &service_path);
            atomic_write_service_file(&unit_path, unit.as_bytes(), false)?;
            let (started, skipped, detail) =
                activate_linux_systemd("hydra-agent.service", &unit_path)?;
            Ok(ServiceInstallResult {
                service_name: "hydra-agent.service".to_string(),
                manager: "systemd --user".to_string(),
                unit_path: unit_path.to_string_lossy().into_owned(),
                installed: true,
                started,
                skipped_live_control: skipped,
                detail,
            })
        }
        other => Err(format!(
            "User service installation is only supported on macOS and Linux (got '{other}')"
        )),
    }
}

/// Checks whether `<hydra_dir>/config.yaml` explicitly enables `peer_enabled: true`.
#[cfg(not(windows))]
pub(crate) fn config_yaml_enables_peer(hydra_dir: &Path) -> bool {
    let cfg_path = hydra_dir.join("config.yaml");
    let Ok(meta) = fs::symlink_metadata(&cfg_path) else {
        return false;
    };
    if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() > 256 * 1024 {
        return false;
    }
    let Ok(contents) = fs::read_to_string(&cfg_path) else {
        return false;
    };
    for raw_line in contents.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if let Some(rest) = line.strip_prefix("peer_enabled:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'');
            if val.eq_ignore_ascii_case("true") {
                return true;
            }
        }
    }
    false
}

#[cfg(not(windows))]
fn is_default_user_hydra_dir(home_dir: &Path, hydra_dir: &Path) -> bool {
    let default_dir = home_dir.join(".hydra");
    if hydra_dir == default_dir {
        return true;
    }
    match (fs::canonicalize(&default_dir), fs::canonicalize(hydra_dir)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

#[cfg(not(windows))]
fn extract_plist_program_args_block(xml: &str) -> Option<&str> {
    let key_idx = xml.find("<key>ProgramArguments</key>")?;
    let after_key = &xml[key_idx + "<key>ProgramArguments</key>".len()..];
    let arr_open = after_key.find("<array>")? + "<array>".len();
    let rest = &after_key[arr_open..];
    let arr_close = rest.find("</array>")?;
    Some(&rest[..arr_close])
}

#[cfg(not(windows))]
fn find_systemd_exec_start_line(unit: &str) -> Option<&str> {
    let mut in_service = false;
    for line in unit.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_service = trimmed.eq_ignore_ascii_case("[Service]");
            continue;
        }
        if in_service && trimmed.starts_with("ExecStart=") {
            return Some(trimmed);
        }
    }
    None
}

#[cfg(not(windows))]
fn systemd_exec_line_has_continuation(line: &str) -> bool {
    line.trim_end().ends_with('\\')
}

#[cfg(not(windows))]
fn unit_targets_hydra_dir(contents: &str, target_os: &str, hydra_dir: &Path) -> bool {
    let dir_str = hydra_dir.to_string_lossy();
    match target_os {
        "macos" => {
            let Some(prog_block) = extract_plist_program_args_block(contents) else {
                return false;
            };
            let escaped = xml_escape(&dir_str);
            let args: Vec<&str> = prog_block
                .split("<string>")
                .skip(1)
                .filter_map(|part| part.split("</string>").next())
                .map(str::trim)
                .collect();
            for pair in args.windows(2) {
                if pair[0] == "--config-dir" && (pair[1] == dir_str || pair[1] == escaped) {
                    return true;
                }
            }
            for arg in &args {
                if let Some(val) = arg.strip_prefix("--config-dir=") {
                    if val == dir_str || val == escaped {
                        return true;
                    }
                }
            }
            false
        }
        "linux" => {
            let Some(exec_line) = find_systemd_exec_start_line(contents) else {
                return false;
            };
            if systemd_exec_line_has_continuation(exec_line) {
                return false;
            }
            let exec_val = exec_line.trim_start_matches("ExecStart=").trim();
            let tokens = split_systemd_tokens(exec_val);
            for pair in tokens.windows(2) {
                if pair[0] == "--config-dir" && pair[1] == dir_str {
                    return true;
                }
            }
            for tok in &tokens {
                if let Some(val) = tok.strip_prefix("--config-dir=") {
                    if val == dir_str {
                        return true;
                    }
                }
            }
            false
        }
        _ => false,
    }
}

/// Returns `true` ONLY when all strict pre-checks hold:
/// 1. `hydra_dir` is the user's default `<home_dir>/.hydra` directory;
/// 2. `<hydra_dir>/config.yaml` does NOT already enable `peer_enabled: true`;
/// 3. The user-level Agent service file exists as a regular non-symlink file <= 256 KiB;
/// 4. The service file explicitly targets `hydra_dir` via `--config-dir` (exact token match,
///    rejecting multi-line `\` continuations on Linux);
/// 5. Its `ProgramArguments` / `ExecStart` lacks `--peer-enabled`.
#[cfg(not(windows))]
pub(crate) fn legacy_agent_service_needs_peer_upgrade_for_dir(
    home_dir: &Path,
    hydra_dir: &Path,
    target_os: &str,
) -> bool {
    if !is_default_user_hydra_dir(home_dir, hydra_dir) {
        return false;
    }
    if config_yaml_enables_peer(hydra_dir) {
        return false;
    }
    let unit_path = match target_os {
        "macos" => home_dir.join("Library/LaunchAgents/com.hydra.agent.plist"),
        "linux" => home_dir.join(".config/systemd/user/hydra-agent.service"),
        _ => return false,
    };
    let Ok(meta) = fs::symlink_metadata(&unit_path) else {
        return false;
    };
    if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() > 256 * 1024 {
        return false;
    }
    let Ok(contents) = fs::read_to_string(&unit_path) else {
        return false;
    };
    if !unit_targets_hydra_dir(&contents, target_os, hydra_dir) {
        return false;
    }
    match target_os {
        "macos" => extract_plist_program_args_block(&contents)
            .map(|blk| {
                !blk.contains("<string>--peer-enabled</string>") && !blk.contains("--peer-enabled=")
            })
            .unwrap_or(false),
        "linux" => find_systemd_exec_start_line(&contents)
            .filter(|line| !systemd_exec_line_has_continuation(line))
            .map(|line| {
                let exec_val = line.trim_start_matches("ExecStart=").trim();
                let tokens = split_systemd_tokens(exec_val);
                !tokens
                    .iter()
                    .any(|t| t == "--peer-enabled" || t.starts_with("--peer-enabled="))
            })
            .unwrap_or(false),
        _ => false,
    }
}

/// Surgically inserts `<string>--peer-enabled</string>` into `<key>ProgramArguments</key>`
/// `<array>...</array>`, preserving custom binary path, custom flags, `EnvironmentVariables`,
/// and user `PATH` 100% verbatim.
#[cfg(not(windows))]
pub(crate) fn patch_macos_launchd_plist_add_peer_enabled(xml: &str) -> Result<String, String> {
    let key_tag = "<key>ProgramArguments</key>";
    let key_idx = xml
        .find(key_tag)
        .ok_or_else(|| "LaunchAgent plist missing <key>ProgramArguments</key>".to_string())?;
    let after_key_offset = key_idx + key_tag.len();
    let arr_open_rel = xml[after_key_offset..]
        .find("<array>")
        .ok_or_else(|| "LaunchAgent plist missing ProgramArguments <array>".to_string())?;
    let body_start = after_key_offset + arr_open_rel + "<array>".len();
    let arr_close_rel = xml[body_start..]
        .find("</array>")
        .ok_or_else(|| "LaunchAgent plist missing ProgramArguments </array>".to_string())?;
    let body_end = body_start + arr_close_rel;
    let body = &xml[body_start..body_end];
    if body.contains("<string>--peer-enabled</string>") || body.contains("--peer-enabled=") {
        return Ok(xml.to_string());
    }

    let item_indent = body
        .lines()
        .rev()
        .find_map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("<string>") {
                Some(&line[..line.len() - trimmed.len()])
            } else {
                None
            }
        })
        .unwrap_or("    ");

    let insert_pos = if let Some(last_nl) = xml[body_start..body_end].rfind('\n') {
        body_start + last_nl + 1
    } else {
        body_end
    };

    let mut out = String::with_capacity(xml.len() + 48);
    out.push_str(&xml[..insert_pos]);
    out.push_str(item_indent);
    out.push_str("<string>--peer-enabled</string>\n");
    out.push_str(&xml[insert_pos..]);
    Ok(out)
}

/// Surgically appends `--peer-enabled` to `ExecStart=` inside `[Service]`, preserving
/// custom binary path, custom flags, `Environment=`, and all other directives verbatim.
/// Fails closed when `ExecStart=` uses a trailing backslash (`\`) line continuation.
#[cfg(not(windows))]
pub(crate) fn patch_linux_systemd_unit_add_peer_enabled(unit: &str) -> Result<String, String> {
    let mut in_service = false;
    let mut patched = false;
    let mut out_lines: Vec<String> = Vec::new();
    let had_trailing_newline = unit.ends_with('\n');

    for line in unit.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_service = trimmed.eq_ignore_ascii_case("[Service]");
            out_lines.push(line.to_string());
            continue;
        }
        if in_service && !patched && trimmed.starts_with("ExecStart=") {
            if systemd_exec_line_has_continuation(line) {
                return Err(
                    "Refusing to surgically patch multi-line systemd ExecStart= with trailing '\\'"
                        .to_string(),
                );
            }
            let exec_val = trimmed.trim_start_matches("ExecStart=").trim();
            let tokens = split_systemd_tokens(exec_val);
            if tokens
                .iter()
                .any(|t| t == "--peer-enabled" || t.starts_with("--peer-enabled="))
            {
                return Ok(unit.to_string());
            }
            out_lines.push(format!("{} --peer-enabled", line.trim_end()));
            patched = true;
            continue;
        }
        out_lines.push(line.to_string());
    }

    if !patched {
        return Err("systemd unit missing ExecStart= in [Service]".to_string());
    }
    let mut result = out_lines.join("\n");
    if had_trailing_newline {
        result.push('\n');
    }
    Ok(result)
}

/// Surgically patches an existing user-level Agent service file in-place to add
/// `--peer-enabled` using `atomic_write_service_file` (unique temp file, `0o644`,
/// `plutil -lint`, double symlink check), preserving user binary paths, custom flags,
/// and environment variables, then safely reloads via `activate_macos_launchd` /
/// `systemctl --user`.
#[cfg(not(windows))]
pub(crate) fn surgically_upgrade_legacy_agent_service(
    home_dir: &Path,
    hydra_dir: &Path,
    target_os: &str,
) -> Result<bool, String> {
    if !legacy_agent_service_needs_peer_upgrade_for_dir(home_dir, hydra_dir, target_os) {
        return Ok(false);
    }
    let unit_path = match target_os {
        "macos" => home_dir.join("Library/LaunchAgents/com.hydra.agent.plist"),
        "linux" => home_dir.join(".config/systemd/user/hydra-agent.service"),
        other => {
            return Err(format!(
                "Surgical service upgrade unsupported on target OS '{other}'"
            ));
        }
    };
    let original = fs::read_to_string(&unit_path)
        .map_err(|e| format!("Read legacy service file '{}': {e}", unit_path.display()))?;
    let patched = match target_os {
        "macos" => patch_macos_launchd_plist_add_peer_enabled(&original)?,
        "linux" => patch_linux_systemd_unit_add_peer_enabled(&original)?,
        _ => unreachable!(),
    };
    if patched == original {
        return Ok(false);
    }
    atomic_write_service_file(&unit_path, patched.as_bytes(), target_os == "macos")?;

    if is_sandboxed_service_env() {
        return Ok(true);
    }

    match target_os {
        "macos" => {
            let _ = activate_macos_launchd("com.hydra.agent", &unit_path)?;
        }
        "linux" => {
            #[cfg(target_os = "linux")]
            {
                let reload = sanitized_command(Path::new("systemctl"))
                    .args(["--user", "daemon-reload"])
                    .output()
                    .map_err(|e| format!("Invoke systemctl --user daemon-reload: {e}"))?;
                if !reload.status.success() {
                    let msg = String::from_utf8_lossy(&reload.stderr).trim().to_string();
                    return Err(format!("systemctl --user daemon-reload failed: {msg}"));
                }
                let restart = sanitized_command(Path::new("systemctl"))
                    .args(["--user", "restart", "hydra-agent.service"])
                    .output()
                    .map_err(|e| format!("Invoke systemctl --user restart: {e}"))?;
                if !restart.status.success() {
                    let msg = String::from_utf8_lossy(&restart.stderr).trim().to_string();
                    return Err(format!("systemctl --user restart failed: {msg}"));
                }
            }
        }
        _ => {}
    }

    Ok(true)
}

pub fn install_hub_service(req: HubServiceInstallRequest) -> Result<ServiceInstallResult, String> {
    let home_dir = env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "Missing HOME environment variable".to_string())?;
    let hydra_dir = hydra_home_dir()?;
    let hub_bin = find_hydra_binary("hub")
        .ok_or_else(|| "hub binary not found; install Hydra Hub binaries first".to_string())?;
    install_hub_service_at(&home_dir, &hydra_dir, &hub_bin, &req, env::consts::OS)
}

pub fn install_agent_service() -> Result<ServiceInstallResult, String> {
    let home_dir = env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "Missing HOME environment variable".to_string())?;
    let hydra_dir = hydra_home_dir()?;
    let agent_bin = find_hydra_binary("agent-server")
        .ok_or_else(|| "agent-server binary not found; install Hydra Agent binaries first".to_string())?;
    install_agent_service_at(&home_dir, &hydra_dir, &agent_bin, env::consts::OS)
}

/// Queries the user-level Hub service status (read-only; skips live service manager probes in sandbox/test mode).
pub fn query_hub_service_status() -> ServiceStatus {
    #[cfg(target_os = "macos")]
    {
        let plist = env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join("Library/LaunchAgents/com.hydra.hub.plist"));
        let installed = plist.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let running = if is_sandboxed_service_env() {
            false
        } else {
            let uid = current_uid_string();
            let target = format!("gui/{uid}/com.hydra.hub");
            sanitized_command(Path::new("/bin/launchctl"))
                .args(["print", &target])
                .output()
                .map(|o| {
                    if !o.status.success() {
                        return false;
                    }
                    let stdout = String::from_utf8_lossy(&o.stdout);
                    stdout.contains("state = running") || stdout.contains("pid =")
                })
                .unwrap_or(false)
        };
        ServiceStatus {
            manager: "launchd (user)".to_string(),
            installed,
            running,
            detail: if running {
                "com.hydra.hub running".to_string()
            } else if installed {
                "com.hydra.hub installed (stopped)".to_string()
            } else {
                "Hub LaunchAgent not installed".to_string()
            },
        }
    }
    #[cfg(target_os = "linux")]
    {
        let unit = env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join(".config/systemd/user/hydra-hub.service"));
        let installed = unit.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let running = if is_sandboxed_service_env() {
            false
        } else {
            sanitized_command(Path::new("systemctl"))
                .args(["--user", "is-active", "--quiet", "hydra-hub.service"])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        ServiceStatus {
            manager: "systemd --user".to_string(),
            installed,
            running,
            detail: if running {
                "hydra-hub.service active".to_string()
            } else if installed {
                "hydra-hub.service installed (inactive)".to_string()
            } else {
                "Hub systemd user unit not installed".to_string()
            },
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        ServiceStatus {
            manager: "unsupported".to_string(),
            installed: false,
            running: false,
            detail: "Service management only supported on macOS and Linux".to_string(),
        }
    }
}

/// Starts, stops, or restarts the user-level Hub service (`com.hydra.hub` / `hydra-hub.service`).
/// Strictly guarded by `is_sandboxed_service_env()` (`[L-SW-5]`, P0 live-host safety red line).
pub fn control_hub_service(action: &str) -> Result<ServiceStatus, String> {
    if !matches!(action, "start" | "stop" | "restart") {
        return Err(format!("Unsupported Hub service action '{action}'"));
    }
    if is_sandboxed_service_env() {
        return Err(
            "Live Hub service control is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1 or sandboxed HOME)"
                .to_string(),
        );
    }

    #[cfg(target_os = "macos")]
    {
        let uid = current_uid_string();
        let plist = env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Missing HOME".to_string())?
            .join("Library/LaunchAgents/com.hydra.hub.plist");
        let meta = fs::symlink_metadata(&plist)
            .map_err(|_| "LaunchAgent com.hydra.hub is not installed".to_string())?;
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err("Refusing symlink or invalid com.hydra.hub plist".to_string());
        }
        let domain = format!("gui/{uid}");
        let label = format!("gui/{uid}/com.hydra.hub");
        let plist_str = plist.to_string_lossy().into_owned();
        let out = match action {
            "start" => {
                let _ = sanitized_command(Path::new("/bin/launchctl"))
                    .args(["bootstrap", &domain, &plist_str])
                    .output();
                sanitized_command(Path::new("/bin/launchctl"))
                    .args(["kickstart", &label])
                    .output()
            }
            "restart" => {
                let _ = sanitized_command(Path::new("/bin/launchctl"))
                    .args(["bootstrap", &domain, &plist_str])
                    .output();
                sanitized_command(Path::new("/bin/launchctl"))
                    .args(["kickstart", "-k", &label])
                    .output()
            }
            "stop" => sanitized_command(Path::new("/bin/launchctl"))
                .args(["bootout", &label])
                .output(),
            _ => unreachable!(),
        }
        .map_err(|e| format!("Failed to invoke launchctl for com.hydra.hub: {e}"))?;

        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("launchctl {action} com.hydra.hub failed with {}", out.status)
            } else {
                msg
            });
        }
        Ok(query_hub_service_status())
    }

    #[cfg(target_os = "linux")]
    {
        let unit = env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Missing HOME".to_string())?
            .join(".config/systemd/user/hydra-hub.service");
        let meta = fs::symlink_metadata(&unit)
            .map_err(|_| "systemd user unit hydra-hub.service is not installed".to_string())?;
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err("Refusing symlink or invalid hydra-hub.service unit".to_string());
        }
        let out = sanitized_command(Path::new("systemctl"))
            .args(["--user", action, "hydra-hub.service"])
            .output()
            .map_err(|e| format!("Failed to invoke systemctl --user for hydra-hub: {e}"))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!(
                    "systemctl --user {action} hydra-hub.service failed with {}",
                    out.status
                )
            } else {
                msg
            });
        }
        Ok(query_hub_service_status())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Hub user service management is only supported on macOS and Linux".to_string())
    }
}

/// Read-only inspection of installed macOS/Linux Hub service unit to determine whether
/// it passes `--tailscale-serve` (used only for legacy `companion.json` inference, `[L-MODE-2]`).
pub fn hub_service_unit_has_tailscale_serve(home_dir: &Path) -> bool {
    const MAX_UNIT_BYTES: u64 = 128 * 1024;
    let candidates = [
        home_dir.join("Library/LaunchAgents/com.hydra.hub.plist"),
        home_dir.join(".config/systemd/user/hydra-hub.service"),
    ];
    for path in candidates {
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !is_reparse_or_symlink(&meta) && meta.is_file() && meta.len() <= MAX_UNIT_BYTES {
                if let Ok(raw) = fs::read_to_string(&path) {
                    if raw.contains("--tailscale-serve") {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_install_hub_and_agent_services_macos_plutil_and_sandbox_skip() {
        let dir = temp_dir("hydra-svc-mac");
        let home = dir.join("home");
        let hydra_dir = home.join(".hydra");
        fs::create_dir_all(&home).unwrap();
        let hub_bin = dir.join("hub");
        let agent_bin = dir.join("agent-server");
        fs::write(&hub_bin, "#!/bin/sh\n").unwrap();
        fs::write(&agent_bin, "#!/bin/sh\n").unwrap();

        let hub_res = install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Tailscale,
                public_url: "https://mac-mini.tail1234.ts.net".to_string(),
                addr: Some("127.0.0.1:8080".to_string()),
                allowed_users: Some("alice@example.com, bob@example.com".to_string()),
                db_path: None,
            },
            "macos",
        )
        .unwrap();
        assert!(hub_res.installed);
        assert!(!hub_res.started);
        assert!(hub_res.skipped_live_control);

        let plist = fs::read_to_string(&hub_res.unit_path).unwrap();
        assert!(plist.contains("<string>--tailscale-serve</string>"));
        assert!(plist.contains("<string>--secure-cookies=true</string>"));
        assert!(plist.contains("<string>--allow-funnel=false</string>"));
        assert!(!plist.contains("--allow-funnel=true"));
        assert!(plist.contains("<string>--allowed-tailscale-users</string>"));
        assert!(plist.contains("<string>alice@example.com,bob@example.com</string>"));
        assert!(hub_service_unit_has_tailscale_serve(&home));

        let agent_res = install_agent_service_at(&home, &hydra_dir, &agent_bin, "macos").unwrap();
        assert!(agent_res.installed);
        assert!(agent_res.skipped_live_control);
        let agent_plist = fs::read_to_string(&agent_res.unit_path).unwrap();
        assert!(agent_plist.contains("<string>com.hydra.agent</string>"));
        assert!(agent_plist.contains("<string>--config-dir</string>"));

        // Reject userinfo/path/query/fragment in bind address.
        for bad_addr in [
            "user:pass@127.0.0.1:8080",
            "127.0.0.1:8080/foo",
            "127.0.0.1:8080?x=1",
            "127.0.0.1:8080#frag",
            "user:pass@127.0.0.1:8080/foo",
        ] {
            assert!(
                validate_loopback_bind_addr(bad_addr).is_err(),
                "expected bad bind addr rejected: {bad_addr}"
            );
        }

        // Reject '..' in db_path and symlink db_path / symlink parent dir.
        assert!(validate_db_path("/tmp/foo/../hub.db").is_err());
        #[cfg(unix)]
        {
            let real_db = dir.join("real.db");
            fs::write(&real_db, "").unwrap();
            let sym_db = dir.join("sym.db");
            std::os::unix::fs::symlink(&real_db, &sym_db).unwrap();
            assert!(validate_db_path(&sym_db.to_string_lossy()).is_err());

            let real_dir = dir.join("real-parent");
            fs::create_dir_all(&real_dir).unwrap();
            let sym_dir = dir.join("sym-parent");
            std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
            assert!(validate_db_path(&sym_dir.join("hub.db").to_string_lossy()).is_err());
        }

        // systemd_*_escape must strip control characters so newlines cannot inject directives.
        assert!(!systemd_escape("foo\nExecStartPost=/bin/evil").contains('\n'));
        assert!(!systemd_env_escape("bar\r\nUser=root").contains('\n'));
        assert!(!systemd_path_escape("/tmp/a\nb").contains('\n'));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_install_services_linux_systemd_escaping_and_rejections() {
        let dir = temp_dir("hydra-svc-lin");
        let home = dir.join("home with 100%");
        let hydra_dir = home.join(".hydra");
        fs::create_dir_all(&home).unwrap();
        let hub_bin = dir.join("hub");
        let agent_bin = dir.join("agent-server");
        fs::write(&hub_bin, "#!/bin/sh\n").unwrap();
        fs::write(&agent_bin, "#!/bin/sh\n").unwrap();

        // Reject non-loopback addr and non-HTTPS public URL in Tailscale mode.
        assert!(install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Tailscale,
                public_url: "https://mac.tail1234.ts.net".to_string(),
                addr: Some("0.0.0.0:8080".to_string()),
                allowed_users: None,
                db_path: None,
            },
            "linux",
        )
        .is_err());

        assert!(install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Tailscale,
                public_url: "http://127.0.0.1:8080".to_string(),
                addr: Some("127.0.0.1:8080".to_string()),
                allowed_users: None,
                db_path: None,
            },
            "linux",
        )
        .is_err());

        let hub_res = install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Tailscale,
                public_url: "https://linux-hub.tail1234.ts.net".to_string(),
                addr: Some("127.0.0.1:8080".to_string()),
                allowed_users: None,
                db_path: None,
            },
            "linux",
        )
        .unwrap();
        assert!(hub_res.skipped_live_control);
        let unit = fs::read_to_string(&hub_res.unit_path).unwrap();
        assert!(unit.contains("100%%"));
        assert!(unit.contains("--tailscale-serve"));
        assert!(unit.contains("--secure-cookies=true"));
        assert!(unit.contains("--allow-funnel=false"));
        assert!(!unit.contains("--allow-funnel=true"));

        let agent_res = install_agent_service_at(&home, &hydra_dir, &agent_bin, "linux").unwrap();
        assert!(agent_res.skipped_live_control);
        let agent_unit = fs::read_to_string(&agent_res.unit_path).unwrap();
        assert!(agent_unit.contains("serve --config-dir"));
        assert!(agent_unit.contains("--peer-enabled"));

        let mac_agent_res = install_agent_service_at(&home, &hydra_dir, &agent_bin, "macos").unwrap();
        assert!(mac_agent_res.skipped_live_control);
        let mac_agent_plist = fs::read_to_string(&mac_agent_res.unit_path).unwrap();
        assert!(mac_agent_plist.contains("<string>--peer-enabled</string>"));

        // Symlink service file target must be rejected.
        #[cfg(unix)]
        {
            let real = dir.join("real.service");
            fs::write(&real, "").unwrap();
            let _ = fs::remove_file(&agent_res.unit_path);
            std::os::unix::fs::symlink(&real, &agent_res.unit_path).unwrap();
            assert!(install_agent_service_at(&home, &hydra_dir, &agent_bin, "linux").is_err());
        }

        // Reject userinfo/path/query/fragment in bind address.
        for bad_addr in [
            "user:pass@127.0.0.1:8080",
            "127.0.0.1:8080/foo",
            "127.0.0.1:8080?x=1",
            "127.0.0.1:8080#frag",
            "user:pass@127.0.0.1:8080/foo",
        ] {
            assert!(
                validate_loopback_bind_addr(bad_addr).is_err(),
                "expected bad bind addr rejected: {bad_addr}"
            );
        }

        // Reject '..' in db_path and symlink db_path / symlink parent dir.
        assert!(validate_db_path("/tmp/foo/../hub.db").is_err());
        #[cfg(unix)]
        {
            let real_db = dir.join("real.db");
            fs::write(&real_db, "").unwrap();
            let sym_db = dir.join("sym.db");
            std::os::unix::fs::symlink(&real_db, &sym_db).unwrap();
            assert!(validate_db_path(&sym_db.to_string_lossy()).is_err());

            let real_dir = dir.join("real-parent");
            fs::create_dir_all(&real_dir).unwrap();
            let sym_dir = dir.join("sym-parent");
            std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
            assert!(validate_db_path(&sym_dir.join("hub.db").to_string_lossy()).is_err());
        }

        // systemd_*_escape must strip control characters so newlines cannot inject directives.
        assert!(!systemd_escape("foo\nExecStartPost=/bin/evil").contains('\n'));
        assert!(!systemd_env_escape("bar\r\nUser=root").contains('\n'));
        assert!(!systemd_path_escape("/tmp/a\nb").contains('\n'));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_install_hub_service_local_mode_macos_linux_and_sandbox_control_guard() {
        let dir = temp_dir("hydra-svc-local");
        let home = dir.join("home");
        let hydra_dir = home.join(".hydra");
        fs::create_dir_all(&home).unwrap();
        let hub_bin = dir.join("hub");
        fs::write(&hub_bin, "#!/bin/sh\n").unwrap();

        // macOS Local mode plist: loopback addr/url, --secure-cookies=false, --allow-funnel=false, NO --tailscale-serve.
        let mac_res = install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: String::new(),
                addr: Some("127.0.0.1:8085".to_string()),
                allowed_users: None,
                db_path: None,
            },
            "macos",
        )
        .unwrap();
        assert!(mac_res.installed);
        assert!(mac_res.skipped_live_control);
        let plist = fs::read_to_string(&mac_res.unit_path).unwrap();
        assert!(plist.contains("<string>127.0.0.1:8085</string>"));
        assert!(plist.contains("<string>http://127.0.0.1:8085</string>"));
        assert!(plist.contains("<string>--secure-cookies=false</string>"));
        assert!(plist.contains("<string>--allow-funnel=false</string>"));
        assert!(!plist.contains("--tailscale-serve"));
        assert!(!plist.contains("--allowed-tailscale-users"));
        assert!(!hub_service_unit_has_tailscale_serve(&home));

        // Linux Local mode unit.
        let lin_res = install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: "http://127.0.0.1:8085".to_string(),
                addr: Some("127.0.0.1:8085".to_string()),
                allowed_users: None,
                db_path: None,
            },
            "linux",
        )
        .unwrap();
        let unit = fs::read_to_string(&lin_res.unit_path).unwrap();
        assert!(unit.contains("--addr \"127.0.0.1:8085\""));
        assert!(unit.contains("--public-url \"http://127.0.0.1:8085\""));
        assert!(unit.contains("--secure-cookies=false"));
        assert!(unit.contains("--allow-funnel=false"));
        assert!(!unit.contains("--tailscale-serve"));

        // Local mode rejects: privileged port (<1024), non-127.0.0.1 addr, https public_url, port mismatch, allowed_users.
        for bad_req in [
            HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: String::new(),
                addr: Some("127.0.0.1:80".to_string()),
                allowed_users: None,
                db_path: None,
            },
            HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: String::new(),
                addr: Some("0.0.0.0:8080".to_string()),
                allowed_users: None,
                db_path: None,
            },
            HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: "https://mac.tail1234.ts.net".to_string(),
                addr: Some("127.0.0.1:8080".to_string()),
                allowed_users: None,
                db_path: None,
            },
            HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: "http://127.0.0.1:8081".to_string(),
                addr: Some("127.0.0.1:8080".to_string()),
                allowed_users: None,
                db_path: None,
            },
            HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: String::new(),
                addr: Some("127.0.0.1:8080".to_string()),
                allowed_users: Some("alice@example.com".to_string()),
                db_path: None,
            },
        ] {
            assert!(install_hub_service_at(&home, &hydra_dir, &hub_bin, &bad_req, "linux").is_err());
        }

        // Hub service live control MUST fail closed in sandbox/test mode.
        let ctrl_err = control_hub_service("restart").unwrap_err();
        assert!(ctrl_err.contains("disabled in sandbox/test mode"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn test_legacy_agent_service_surgical_upgrade_prechecks_and_patch() {
        use std::os::unix::fs::PermissionsExt;

        let dir = env::temp_dir().join(format!(
            "hydra-svc-surgical-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let hydra_dir = dir.join(".hydra");
        let staging_dir = dir.join(".hydra-staging");
        let plist_dir = dir.join("Library/LaunchAgents");
        let unit_dir = dir.join(".config/systemd/user");
        fs::create_dir_all(&hydra_dir).unwrap();
        fs::create_dir_all(&staging_dir).unwrap();
        fs::create_dir_all(&plist_dir).unwrap();
        fs::create_dir_all(&unit_dir).unwrap();

        // Missing service files do not trigger upgrade.
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "macos"));
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "linux"));

        // Realistic legacy macOS plist with custom binary, custom flags, custom EnvironmentVariables & PATH.
        let plist_path = plist_dir.join("com.hydra.agent.plist");
        let legacy_plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hydra.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/custom/bin/agent-server</string>
    <string>serve</string>
    <string>--config-dir</string>
    <string>{}</string>
    <string>--update-mode</string>
    <string>manual</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HTTP_PROXY</key>
    <string>http://127.0.0.1:7890</string>
    <key>PATH</key>
    <string>/opt/custom/tools:/opt/homebrew/bin:/usr/bin</string>
  </dict>
</dict>
</plist>
"#,
            hydra_dir.display()
        );
        fs::write(&plist_path, &legacy_plist).unwrap();

        // Non-default hydra_dir must NOT trigger OS service upgrade.
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &staging_dir, "macos"));
        // Default hydra_dir matching --config-dir triggers upgrade.
        assert!(legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "macos"));

        // If config.yaml already enables peer_enabled: true, do NOT mutate OS service.
        fs::write(hydra_dir.join("config.yaml"), "peer_enabled: true\n").unwrap();
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "macos"));
        let _ = fs::remove_file(hydra_dir.join("config.yaml"));

        // Surgical macOS upgrade uses atomic_write_service_file (0o644 + plutil -lint) and preserves custom config.
        let patched = surgically_upgrade_legacy_agent_service(&dir, &hydra_dir, "macos")
            .expect("macOS surgical upgrade should succeed");
        assert!(patched);
        let plist_mode = fs::metadata(&plist_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(plist_mode, 0o644, "service plist permissions must remain 0o644");
        let updated_plist = fs::read_to_string(&plist_path).unwrap();
        assert!(updated_plist.contains("<string>--peer-enabled</string>"));
        assert!(updated_plist.contains("<string>/opt/custom/bin/agent-server</string>"));
        assert!(updated_plist.contains("<string>--update-mode</string>"));
        assert!(updated_plist.contains("<key>HTTP_PROXY</key>"));
        assert!(updated_plist.contains("<string>/opt/custom/tools:/opt/homebrew/bin:/usr/bin</string>"));
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "macos"));

        // Linux prefix collision guard: `--config-dir .../.hydra-staging` must NOT match `.../.hydra`.
        let unit_path = unit_dir.join("hydra-agent.service");
        fs::write(
            &unit_path,
            format!(
                "[Unit]\nDescription=Hydra\n[Service]\nExecStart=/opt/custom/agent-server serve --config-dir {} --custom-flag\n",
                staging_dir.display()
            ),
        )
        .unwrap();
        assert!(
            !legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "linux"),
            "prefix-matching .hydra-staging must NOT match .hydra"
        );

        // Linux multi-line `\` continuation guard: must fail closed in both detector and patcher.
        let multiline_unit = format!(
            "[Service]\nExecStart=/opt/custom/agent-server serve --config-dir \"{}\" \\\n  --custom-flag\n",
            hydra_dir.display()
        );
        fs::write(&unit_path, &multiline_unit).unwrap();
        assert!(
            !legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "linux"),
            "multi-line backslash-continued ExecStart must fail closed"
        );
        assert!(
            patch_linux_systemd_unit_add_peer_enabled(&multiline_unit).is_err(),
            "patcher must reject multi-line backslash-continued ExecStart"
        );

        // Valid single-line Linux systemd unit targeting hydra_dir gets surgically patched in-place.
        fs::write(
            &unit_path,
            format!(
                "[Unit]\nDescription=Hydra\n[Service]\nEnvironment=\"HTTP_PROXY=http://127.0.0.1:7890\"\nExecStart=\"/opt/custom/agent-server\" serve --config-dir \"{}\" --custom-flag\n",
                hydra_dir.display()
            ),
        )
        .unwrap();
        assert!(legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "linux"));
        let patched_linux = surgically_upgrade_legacy_agent_service(&dir, &hydra_dir, "linux")
            .expect("Linux surgical upgrade should succeed");
        assert!(patched_linux);
        let updated_unit = fs::read_to_string(&unit_path).unwrap();
        assert!(updated_unit.contains("Environment=\"HTTP_PROXY=http://127.0.0.1:7890\""));
        assert!(updated_unit.contains("\"/opt/custom/agent-server\" serve --config-dir"));
        assert!(updated_unit.contains("--custom-flag --peer-enabled"));
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "linux"));

        // Symlinked service files must fail closed.
        let _ = fs::remove_file(&unit_path);
        let outside = dir.join("outside.service");
        fs::write(
            &outside,
            format!(
                "[Service]\nExecStart=\"/usr/bin/agent-server\" serve --config-dir \"{}\"\n",
                hydra_dir.display()
            ),
        )
        .unwrap();
        std::os::unix::fs::symlink(&outside, &unit_path).unwrap();
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&dir, &hydra_dir, "linux"));

        let _ = fs::remove_dir_all(&dir);
    }
}
