use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::{Deserialize, Serialize};

use crate::config::{read_config_summary, AgentConfigSummary};
use crate::security::{
    hydra_home_dir, normalize_hub_origin, sanitized_command, validate_allowed_root,
    validate_cli_arg,
};
use crate::tailscale::{query_tailscale_status, TailscaleStatus};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BinaryCheck {
    pub id: String,
    pub installed: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubDbStatus {
    pub path: String,
    pub initialized: bool,
    pub is_laptop: bool,
    pub laptop_detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceStatus {
    pub manager: String,
    pub installed: bool,
    pub running: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvironmentSnapshot {
    pub platform: String,
    pub tailscale: TailscaleStatus,
    pub hub_db: HubDbStatus,
    pub config: AgentConfigSummary,
    pub service: ServiceStatus,
    pub hydra_binaries: Vec<BinaryCheck>,
    pub coding_clis: Vec<BinaryCheck>,
    pub pinned_workbench_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerEnrollRequest {
    pub hub_url: String,
    pub owner_pubkey: String,
    pub confirmed_owner_pubkey: String,
    pub pairing_token: String,
    pub machine_name: String,
    pub allowed_roots: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandOutputSummary {
    pub ok: bool,
    pub message: String,
}

pub fn find_tailscale_binary() -> Option<PathBuf> {
    if let Some(p) = find_in_path("tailscale") {
        return Some(p);
    }
    let mut candidates = vec![PathBuf::from(
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    )];
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        candidates.push(home.join(".local/bin/tailscale"));
        candidates.push(home.join(".hydra/ts/bin/tailscale"));
    }
    candidates.into_iter().find(|p| is_executable(p))
}

pub fn find_hydra_binary(name: &str) -> Option<PathBuf> {
    if let Some(p) = find_in_path(name) {
        return Some(p);
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(name);
            if is_executable(&sibling) {
                return Some(sibling);
            }
        }
    }
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        for rel in [".local/bin", ".hydra/bin", "bin"] {
            let p = home.join(rel).join(name);
            if is_executable(&p) {
                return Some(p);
            }
        }
    }
    None
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(bin);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn detect_laptop() -> (bool, String) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = sanitized_command(Path::new("/usr/bin/pmset"))
            .args(["-g", "batt"])
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                if text.contains("InternalBattery") {
                    return (true, "macOS InternalBattery".to_string());
                }
            }
        }
        (false, String::new())
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(entries) = fs::read_dir("/sys/class/power_supply") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().starts_with("BAT") {
                    return (true, format!("Linux battery {}", name.to_string_lossy()));
                }
            }
        }
        (false, String::new())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        (false, String::new())
    }
}

pub fn inspect_hub_db(hydra_dir: &Path) -> HubDbStatus {
    let db_path = hydra_dir.join("hub.db");
    let initialized = match fs::symlink_metadata(&db_path) {
        Ok(meta) => !meta.file_type().is_symlink() && meta.is_file() && meta.len() > 0,
        Err(_) => false,
    };
    let (is_laptop, laptop_detail) = detect_laptop();
    HubDbStatus {
        path: db_path.to_string_lossy().into_owned(),
        initialized,
        is_laptop,
        laptop_detail,
    }
}

pub fn query_user_service_status() -> ServiceStatus {
    #[cfg(target_os = "macos")]
    {
        let plist = env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join("Library/LaunchAgents/com.hydra.agent.plist"));
        let installed = plist.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let uid = current_uid_string();
        let target = format!("gui/{uid}/com.hydra.agent");
        let running = sanitized_command(Path::new("/bin/launchctl"))
            .args(["print", &target])
            .output()
            .map(|o| {
                if !o.status.success() {
                    return false;
                }
                let stdout = String::from_utf8_lossy(&o.stdout);
                stdout.contains("state = running") || stdout.contains("pid =")
            })
            .unwrap_or(false);
        ServiceStatus {
            manager: "launchd (user)".to_string(),
            installed,
            running,
            detail: if running {
                "com.hydra.agent running".to_string()
            } else if installed {
                "com.hydra.agent installed (stopped)".to_string()
            } else {
                "LaunchAgent not installed".to_string()
            },
        }
    }
    #[cfg(target_os = "linux")]
    {
        let unit = env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join(".config/systemd/user/hydra-agent.service"));
        let installed = unit.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let running = sanitized_command(Path::new("systemctl"))
            .args(["--user", "is-active", "--quiet", "hydra-agent.service"])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        ServiceStatus {
            manager: "systemd --user".to_string(),
            installed,
            running,
            detail: if running {
                "hydra-agent.service active".to_string()
            } else if installed {
                "hydra-agent.service installed (inactive)".to_string()
            } else {
                "systemd user unit not installed".to_string()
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

/// Starts, stops, or restarts the user-level agent service (ZERO sudo).
pub fn control_user_service(action: &str) -> Result<ServiceStatus, String> {
    if !matches!(action, "start" | "stop" | "restart") {
        return Err(format!("Unsupported service action '{action}'"));
    }

    #[cfg(target_os = "macos")]
    {
        let uid = current_uid_string();
        let plist = env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Missing HOME".to_string())?
            .join("Library/LaunchAgents/com.hydra.agent.plist");
        if !plist.is_file() {
            return Err("LaunchAgent com.hydra.agent is not installed (run ./scripts/install-agent-service.sh)".to_string());
        }
        let domain = format!("gui/{uid}");
        let label = format!("gui/{uid}/com.hydra.agent");
        let plist_str = plist.to_string_lossy().into_owned();
        let out = match action {
            "start" => {
                // Bootstrap if unloaded, then kickstart.
                let _ = sanitized_command(Path::new("/bin/launchctl"))
                    .args(["bootstrap", &domain, &plist_str])
                    .output();
                sanitized_command(Path::new("/bin/launchctl"))
                    .args(["kickstart", &label])
                    .output()
            }
            "restart" => sanitized_command(Path::new("/bin/launchctl"))
                .args(["kickstart", "-k", &label])
                .output(),
            "stop" => sanitized_command(Path::new("/bin/launchctl"))
                .args(["bootout", &label])
                .output(),
            _ => unreachable!(),
        }
        .map_err(|e| format!("Failed to invoke launchctl: {e}"))?;

        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("launchctl {action} failed with {}", out.status)
            } else {
                msg
            });
        }
        Ok(query_user_service_status())
    }

    #[cfg(target_os = "linux")]
    {
        let out = sanitized_command(Path::new("systemctl"))
            .args(["--user", action, "hydra-agent.service"])
            .output()
            .map_err(|e| format!("Failed to invoke systemctl --user: {e}"))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("systemctl --user {action} failed with {}", out.status)
            } else {
                msg
            });
        }
        Ok(query_user_service_status())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Service management only supported on macOS and Linux".to_string())
    }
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

pub fn collect_environment_snapshot() -> Result<EnvironmentSnapshot, String> {
    let hydra_dir = hydra_home_dir()?;
    let config_path = hydra_dir.join("config.yaml");
    let config = read_config_summary(&config_path)?;
    let tailscale = query_tailscale_status();
    let hub_db = inspect_hub_db(&hydra_dir);
    let service = query_user_service_status();

    let hydra_binaries = ["hydra", "agent-server", "hub"]
        .into_iter()
        .map(|name| {
            let found = find_hydra_binary(name);
            BinaryCheck {
                id: name.to_string(),
                installed: found.is_some(),
                path: found
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            }
        })
        .collect();

    let coding_clis = [
        ("agy", "agy"),
        ("codex", "codex"),
        ("omp", "omp"),
        ("kimi-code", "kimi"),
    ]
    .into_iter()
    .map(|(id, bin_name)| {
        let found = find_in_path(bin_name).or_else(|| find_in_path(id));
        BinaryCheck {
            id: id.to_string(),
            installed: found.is_some(),
            path: found
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default(),
        }
    })
    .collect();

    let pinned_workbench_url = derive_pinned_workbench_url(&config, &tailscale);

    Ok(EnvironmentSnapshot {
        platform: env::consts::OS.to_string(),
        tailscale,
        hub_db,
        config,
        service,
        hydra_binaries,
        coding_clis,
        pinned_workbench_url,
    })
}

pub fn derive_pinned_workbench_url(
    config: &AgentConfigSummary,
    tailscale: &TailscaleStatus,
) -> String {
    if !config.hub_url.trim().is_empty() {
        if let Ok(origin) = normalize_hub_origin(&config.hub_url) {
            return origin;
        }
    }
    if tailscale.https_enabled && !tailscale.serve_targets.is_empty() {
        if let Some(self_node) = &tailscale.self_node {
            if !self_node.dns_name.is_empty() {
                if let Ok(origin) = normalize_hub_origin(&format!("https://{}", self_node.dns_name))
                {
                    return origin;
                }
            }
        }
    }
    String::new()
}

pub fn run_skills_subcommand(sub: &str) -> Result<CommandOutputSummary, String> {
    if !matches!(sub, "status" | "sync") {
        return Err(format!("Unsupported skills action '{sub}'"));
    }
    let agent_bin = find_hydra_binary("agent-server")
        .ok_or_else(|| "agent-server binary not found in PATH or ~/.local/bin".to_string())?;
    let out = sanitized_command(&agent_bin)
        .args(["skills", sub])
        .output()
        .map_err(|e| format!("Failed to invoke agent-server skills {sub}: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("agent-server skills {sub} exited with {}", out.status)
        });
    }
    Ok(CommandOutputSummary {
        ok: true,
        message: if stdout.is_empty() { stderr } else { stdout },
    })
}

/// Enrolls this desktop machine as a Hydra Worker by piping the pairing token STRICTLY via
/// `agent-server enroll --token-file -` stdin (ZERO token in argv or child env).
/// Enforces explicit human Owner PubKey Fingerprint match before invoking `agent-server`.
pub fn enroll_worker(req: WorkerEnrollRequest) -> Result<CommandOutputSummary, String> {
    let hub_origin = normalize_hub_origin(&req.hub_url)?;
    let owner_fp = validate_cli_arg("owner_pubkey", &req.owner_pubkey)?;
    let confirmed_fp = validate_cli_arg("confirmed_owner_pubkey", &req.confirmed_owner_pubkey)?;
    if !owner_fp.eq_ignore_ascii_case(&confirmed_fp) {
        return Err(
            "Owner Public Key Fingerprint confirmation does not match; enrollment aborted"
                .to_string(),
        );
    }

    let token = validate_cli_arg("pairing_token", &req.pairing_token)?;
    let machine_name = if req.machine_name.trim().is_empty() {
        "hydra-desktop".to_string()
    } else {
        validate_cli_arg("machine_name", &req.machine_name)?
    };

    if req.allowed_roots.is_empty() {
        return Err("Select at least one allowed workspace directory before enrolling".to_string());
    }
    let mut validated_roots = Vec::with_capacity(req.allowed_roots.len());
    for root in &req.allowed_roots {
        validated_roots.push(validate_allowed_root(root)?);
    }

    let hydra_dir = hydra_home_dir()?;
    let agent_bin = find_hydra_binary("agent-server")
        .ok_or_else(|| "agent-server binary not found in PATH or ~/.local/bin".to_string())?;

    let mut child = sanitized_command(&agent_bin)
        .args([
            "enroll",
            "--hub",
            &hub_origin,
            "--owner-pubkey",
            &owner_fp,
            "--name",
            &machine_name,
            "--allowed-roots",
            &validated_roots.join(","),
            "--config-dir",
            &hydra_dir.to_string_lossy(),
            "--token-file",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start agent-server enroll: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        writeln!(stdin, "{token}")
            .map_err(|e| format!("Failed to pipe pairing token to agent-server: {e}"))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("Wait for agent-server enroll: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Err(if !stderr.is_empty() {
            stderr
        } else {
            format!("agent-server enroll failed with {}", output.status)
        });
    }

    Ok(CommandOutputSummary {
        ok: true,
        message: if stdout.is_empty() {
            "Enrolled successfully.".to_string()
        } else {
            stdout
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_enroll_worker_rejects_mismatched_fingerprint_before_spawning() {
        let err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:bbb222".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec![env::temp_dir().to_string_lossy().into_owned()],
        })
        .unwrap_err();
        assert!(err.contains("does not match"));
    }

    #[test]
    fn test_enroll_worker_rejects_root_directory() {
        let err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec!["/".to_string()],
        })
        .unwrap_err();
        assert!(err.contains("unrestricted filesystem root"));
    }
}
