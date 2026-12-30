//! Surgical in-place upgrade helpers for existing user-level `agent-server` services
//! (`com.hydra.agent.plist` on macOS / `hydra-agent.service` on Linux) so upgraded
//! desktop users automatically get `--peer-enabled` without overwriting custom binary
//! paths, flags, or environment variables.

#[cfg(not(windows))]
use std::fs::{self, OpenOptions};
#[cfg(not(windows))]
use std::io::Write;
#[cfg(not(windows))]
use std::path::Path;
#[cfg(not(windows))]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(not(windows))]
use crate::security::{is_reparse_or_symlink, is_sandboxed_service_env};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use crate::security::sanitized_command;
#[cfg(not(windows))]
use crate::system::split_systemd_tokens;

#[cfg(not(windows))]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(not(windows))]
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

#[cfg(not(windows))]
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

#[cfg(not(windows))]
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

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;
    use std::env;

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
