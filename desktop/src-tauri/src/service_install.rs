use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::config::ensure_private_config_dir;
use crate::security::{
    has_control_chars, hydra_home_dir, is_loopback_host, is_sandboxed_service_env,
    normalize_hub_origin, validate_cli_arg,
};
#[cfg(unix)]
use crate::security::sanitized_command;
use crate::system::{augmented_search_dirs, find_hydra_binary, ServiceStatus};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubServiceInstallRequest {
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

/// Validates `--public-url` for Tailscale Serve mode (strictly HTTPS, normalized origin).
pub fn validate_hub_service_public_url(raw: &str) -> Result<String, String> {
    let origin = normalize_hub_origin(raw)?;
    let parsed = Url::parse(&origin).map_err(|e| format!("Invalid public_url: {e}"))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "Hub service --public-url must use https:// in --tailscale-serve mode (got '{origin}')"
        ));
    }
    Ok(origin)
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
    let work_dir = db_path.parent().unwrap_or(home_dir);
    let mut extra_args = String::new();
    if let Some(users) = allowed_users {
        extra_args.push_str(&format!(
            "    <string>--allowed-tailscale-users</string>\n    <string>{}</string>\n",
            xml_escape(users)
        ));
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
    <string>--secure-cookies=true</string>
    <string>--tailscale-serve</string>
    <string>--hub-service-label</string>
    <string>com.hydra.hub</string>
{extra_args}  </array>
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
        extra_args = extra_args,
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
    let work_dir = db_path.parent().unwrap_or(home_dir);
    let mut exec_start = format!(
        "\"{}\" serve --db \"{}\" --addr \"{}\" --public-url \"{}\" --secure-cookies=true --tailscale-serve --hub-service-name \"hydra-hub\"",
        systemd_escape(&hub_bin.to_string_lossy()),
        systemd_escape(&db_path.to_string_lossy()),
        systemd_escape(addr),
        systemd_escape(public_url),
    );
    if let Some(users) = allowed_users {
        exec_start.push_str(&format!(
            " --allowed-tailscale-users \"{}\"",
            systemd_escape(users)
        ));
    }
    format!(
        r#"[Unit]
Description=Hydra Pure Relay Hub (Tailscale Serve)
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
        "\"{}\" serve --config-dir \"{}\"",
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
        let out = sanitized_command(Path::new("/bin/launchctl"))
            .args(["bootstrap", &domain, &plist_path.to_string_lossy()])
            .output()
            .map_err(|e| format!("Invoke /bin/launchctl bootstrap: {e}"))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("launchctl bootstrap failed with {}", out.status)
            } else {
                msg
            });
        }
        Ok((
            true,
            false,
            format!("Installed and started macOS LaunchAgent '{label}'"),
        ))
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

/// Installs the user-level Hub service (`com.hydra.hub.plist` / `hydra-hub.service`) in
/// `--tailscale-serve` mode (loopback `--addr`, HTTPS `--public-url`, `--secure-cookies=true`,
/// NEVER `--allow-funnel`). Zero repo dependency, zero `sudo`, zero `sh -c`, P0 sandbox guarded.
pub fn install_hub_service_at(
    home_dir: &Path,
    hydra_dir: &Path,
    hub_bin: &Path,
    req: &HubServiceInstallRequest,
    target_os: &str,
) -> Result<ServiceInstallResult, String> {
    let public_url = validate_hub_service_public_url(&req.public_url)?;
    let addr = validate_loopback_bind_addr(req.addr.as_deref().unwrap_or("127.0.0.1:8080"))?;
    let allowed_users = validate_allowed_tailscale_users(req.allowed_users.as_deref())?;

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
            let xml = render_hub_launchd_plist(
                hub_bin,
                &db_path,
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
            let unit = render_hub_systemd_unit(
                hub_bin,
                &db_path,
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
        assert!(plist.contains("<string>--allowed-tailscale-users</string>"));
        assert!(plist.contains("<string>alice@example.com,bob@example.com</string>"));
        assert!(!plist.contains("--allow-funnel"));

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

        // Reject non-loopback addr and non-HTTPS public URL.
        assert!(install_hub_service_at(
            &home,
            &hydra_dir,
            &hub_bin,
            &HubServiceInstallRequest {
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
        assert!(!unit.contains("--allow-funnel"));

        let agent_res = install_agent_service_at(&home, &hydra_dir, &agent_bin, "linux").unwrap();
        assert!(agent_res.skipped_live_control);
        let agent_unit = fs::read_to_string(&agent_res.unit_path).unwrap();
        assert!(agent_unit.contains("serve --config-dir"));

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
}
