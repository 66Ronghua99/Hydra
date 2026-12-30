//! Safe local runtime cleanup & uninstall engine for Hydra Desktop (`DesktopToolsView`).
//!
//! Security & safety invariants:
//! - Strictly allowlisted managed OS service units and CLI binary names only.
//! - `~/.hydra` user data (config, keys, Coworker SOUL/MEMORY, task state) is ALWAYS
//!   preserved by default (`remove_data_dir = false`).
//! - Purging `~/.hydra` requires explicit `confirm_phrase == "UNINSTALL"`, strict
//!   canonical containment inside `$HOME` with exact `.hydra` basename, symlink/reparse
//!   rejection on the directory itself, and unlinking nested symlinks before removal.
//! - Fail-closed sandbox guard: when `HYDRA_NO_SERVICE_CTL=1` or `is_sandboxed_service_env()`
//!   is active, real OS service controllers (`launchctl` / `systemctl`) are NEVER invoked
//!   and real non-sandbox user `$HOME` directories are NEVER mutated.

#[path = "uninstall_fs.rs"]
mod fs_guard;

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::security::{is_reparse_or_symlink, is_sandboxed_service_env, is_temp_sandbox_path};
#[cfg(any(target_os = "macos", target_os = "linux"))]
use crate::security::sanitized_command;

pub const CONFIRM_DATA_PURGE_PHRASE: &str = "UNINSTALL";

const MACOS_SERVICE_LABELS: &[&str] = &["com.hydra.agent", "com.hydra.hub"];
const LINUX_SERVICE_UNITS: &[&str] = &[
    "hydra-agent.service",
    "hydra-hub.service",
    "hydra-tailscaled.service",
];
const WINDOWS_STARTUP_FILES: &[&str] = &["Hydra.lnk", "Hydra Agent.lnk", "Hydra Companion.lnk"];

#[derive(Debug, Clone)]
pub struct UninstallRoots {
    pub platform: String,
    pub home_dir: PathBuf,
    pub hydra_dir: PathBuf,
    pub launch_agents_dir: PathBuf,
    pub systemd_user_dir: PathBuf,
    pub windows_startup_dir: Option<PathBuf>,
    pub local_bin_dir: PathBuf,
}

impl UninstallRoots {
    pub fn for_current_host() -> Result<Self, String> {
        let home_dir = if cfg!(windows) {
            env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
        } else {
            env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
        }
        .map(PathBuf::from)
        .ok_or_else(|| "Unable to determine user home directory".to_string())?;

        let windows_startup_dir = if cfg!(windows) {
            env::var_os("APPDATA")
                .map(PathBuf::from)
                .map(|d| d.join("Microsoft\\Windows\\Start Menu\\Programs\\Startup"))
        } else {
            None
        };

        Ok(Self {
            platform: env::consts::OS.to_string(),
            hydra_dir: home_dir.join(".hydra"),
            launch_agents_dir: home_dir.join("Library/LaunchAgents"),
            systemd_user_dir: home_dir.join(".config/systemd/user"),
            windows_startup_dir,
            local_bin_dir: home_dir.join(".local/bin"),
            home_dir,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UninstallServiceTarget {
    pub name: String,
    pub manager: String,
    pub path: String,
    pub exists: bool,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UninstallBinaryTarget {
    pub name: String,
    pub path: String,
    pub source: String,
    pub is_symlink: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UninstallDataDirSummary {
    pub path: String,
    pub exists: bool,
    pub item_count: usize,
    pub preserved_by_default: bool,
    pub notable_entries: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalUninstallInspection {
    pub platform: String,
    pub sandboxed: bool,
    pub services: Vec<UninstallServiceTarget>,
    pub cli_binaries: Vec<UninstallBinaryTarget>,
    pub data_dir: UninstallDataDirSummary,
    pub next_steps: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LocalUninstallOptions {
    #[serde(default)]
    pub remove_services: bool,
    #[serde(default)]
    pub remove_cli_binaries: bool,
    #[serde(default)]
    pub remove_data_dir: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UninstallOutcomeEntry {
    pub kind: String,
    pub target: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalUninstallResult {
    pub platform: String,
    pub sandboxed: bool,
    pub removed: Vec<UninstallOutcomeEntry>,
    pub skipped: Vec<UninstallOutcomeEntry>,
    pub preserved: Vec<UninstallOutcomeEntry>,
    pub errors: Vec<UninstallOutcomeEntry>,
    pub next_steps: Vec<String>,
}

pub(crate) fn outcome(
    kind: &str,
    target: impl Into<String>,
    detail: impl Into<String>,
) -> UninstallOutcomeEntry {
    UninstallOutcomeEntry {
        kind: kind.to_string(),
        target: target.into(),
        detail: detail.into(),
    }
}

pub trait ServiceController {
    fn is_service_running(&self, platform: &str, name: &str) -> bool;
    fn stop_and_disable_service(&self, platform: &str, name: &str) -> Result<String, String>;
    fn reload_after_removal(&self, platform: &str) -> Result<(), String>;
}

pub struct OsServiceController;

impl ServiceController for OsServiceController {
    fn is_service_running(&self, platform: &str, name: &str) -> bool {
        if is_sandboxed_service_env() {
            return false;
        }
        match platform {
            "macos" => {
                #[cfg(target_os = "macos")]
                {
                    let target = format!("gui/{}/{name}", current_uid_string());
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
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = name;
                    false
                }
            }
            "linux" => {
                #[cfg(target_os = "linux")]
                {
                    sanitized_command(Path::new("systemctl"))
                        .args(["--user", "is-active", "--quiet", name])
                        .status()
                        .map(|s| s.success())
                        .unwrap_or(false)
                }
                #[cfg(not(target_os = "linux"))]
                {
                    let _ = name;
                    false
                }
            }
            _ => false,
        }
    }

    fn stop_and_disable_service(&self, platform: &str, name: &str) -> Result<String, String> {
        if is_sandboxed_service_env() {
            return Ok(format!(
                "Skipped live OS service stop for '{name}' in sandbox mode"
            ));
        }
        match platform {
            "macos" => {
                #[cfg(target_os = "macos")]
                {
                    let target = format!("gui/{}/{name}", current_uid_string());
                    let _ = sanitized_command(Path::new("/bin/launchctl"))
                        .args(["bootout", &target])
                        .output();
                    Ok(format!("Unloaded macOS LaunchAgent '{name}'"))
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Ok(format!("Skipped macOS service '{name}' on non-macOS host"))
                }
            }
            "linux" => {
                #[cfg(target_os = "linux")]
                {
                    let _ = sanitized_command(Path::new("systemctl"))
                        .args(["--user", "disable", "--now", name])
                        .output();
                    Ok(format!("Disabled and stopped systemd user unit '{name}'"))
                }
                #[cfg(not(target_os = "linux"))]
                {
                    Ok(format!("Skipped Linux service '{name}' on non-Linux host"))
                }
            }
            _ => Ok(format!("No OS service controller action required for '{name}'")),
        }
    }

    fn reload_after_removal(&self, platform: &str) -> Result<(), String> {
        if is_sandboxed_service_env() {
            return Ok(());
        }
        if platform == "linux" {
            #[cfg(target_os = "linux")]
            {
                let _ = sanitized_command(Path::new("systemctl"))
                    .args(["--user", "daemon-reload"])
                    .output();
            }
        }
        Ok(())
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

pub fn platform_next_steps(platform: &str) -> Vec<String> {
    match platform {
        "macos" => vec![
            "Quit Hydra from the menu bar icon.".to_string(),
            "Drag /Applications/Hydra.app to Trash to remove the desktop app bundle.".to_string(),
        ],
        "windows" => vec![
            "Quit Hydra from the system tray icon.".to_string(),
            "Open Settings -> Apps -> Installed apps and uninstall Hydra.".to_string(),
        ],
        "linux" => vec![
            "Quit Hydra from the system tray icon.".to_string(),
            "Remove the desktop package via: sudo dpkg -r hydra-desktop".to_string(),
        ],
        _ => vec!["Quit Hydra and remove the installed application package.".to_string()],
    }
}

pub fn validate_uninstall_options(options: &LocalUninstallOptions) -> Result<(), String> {
    if !options.remove_services && !options.remove_cli_binaries && !options.remove_data_dir {
        return Err("Select at least one cleanup target before running uninstall".to_string());
    }
    if options.remove_data_dir
        && options.confirm_phrase.as_deref().map(str::trim) != Some(CONFIRM_DATA_PURGE_PHRASE)
    {
        return Err(format!(
            "Removing ~/.hydra data requires exact confirmation phrase '{CONFIRM_DATA_PURGE_PHRASE}'"
        ));
    }
    Ok(())
}

pub fn validate_sandbox_home_dir(home_dir: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(home_dir).map_err(|e| {
        format!(
            "Blocked sandboxed uninstall: inspect HOME '{}': {e}",
            home_dir.display()
        )
    })?;
    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "Blocked sandboxed uninstall: HOME '{}' is a symlink or reparse point",
            home_dir.display()
        ));
    }
    if !is_temp_sandbox_path(home_dir) {
        return Err(
            "Blocked local uninstall while HYDRA_NO_SERVICE_CTL=1 or sandbox mode is active on a non-sandbox HOME directory"
                .to_string(),
        );
    }
    let canon = fs::canonicalize(home_dir).map_err(|e| {
        format!(
            "Blocked sandboxed uninstall: canonicalize HOME '{}': {e}",
            home_dir.display()
        )
    })?;
    if !is_temp_sandbox_path(&canon) {
        return Err(format!(
            "Blocked sandboxed uninstall: canonical HOME '{}' escapes temporary sandbox directory",
            canon.display()
        ));
    }
    Ok(())
}

pub fn prepare_local_uninstall_host(
    options: &LocalUninstallOptions,
) -> Result<(UninstallRoots, bool), String> {
    validate_uninstall_options(options)?;
    let roots = UninstallRoots::for_current_host()?;
    let sandboxed = is_sandboxed_service_env();
    if sandboxed {
        validate_sandbox_home_dir(&roots.home_dir)?;
    }
    Ok((roots, sandboxed))
}

pub fn inspect_local_uninstall_targets_host() -> Result<LocalUninstallInspection, String> {
    let roots = UninstallRoots::for_current_host()?;
    let sandboxed = is_sandboxed_service_env();
    Ok(inspect_local_uninstall_targets_in(
        &roots,
        &OsServiceController,
        sandboxed,
    ))
}

pub fn run_local_uninstall_prepared(
    roots: &UninstallRoots,
    options: &LocalUninstallOptions,
    sandboxed: bool,
) -> Result<LocalUninstallResult, String> {
    run_local_uninstall_in(roots, options, &OsServiceController, sandboxed)
}

pub fn inspect_local_uninstall_targets_in(
    roots: &UninstallRoots,
    ctl: &dyn ServiceController,
    sandboxed: bool,
) -> LocalUninstallInspection {
    LocalUninstallInspection {
        platform: roots.platform.clone(),
        sandboxed,
        services: scan_services(roots, ctl, sandboxed),
        cli_binaries: fs_guard::scan_cli_binaries(roots),
        data_dir: fs_guard::scan_data_dir(&roots.hydra_dir),
        next_steps: platform_next_steps(&roots.platform),
    }
}

pub fn run_local_uninstall_in(
    roots: &UninstallRoots,
    options: &LocalUninstallOptions,
    ctl: &dyn ServiceController,
    sandboxed: bool,
) -> Result<LocalUninstallResult, String> {
    validate_uninstall_options(options)?;

    let mut result = LocalUninstallResult {
        platform: roots.platform.clone(),
        sandboxed,
        removed: Vec::new(),
        skipped: Vec::new(),
        preserved: Vec::new(),
        errors: Vec::new(),
        next_steps: platform_next_steps(&roots.platform),
    };

    if options.remove_services {
        cleanup_services(roots, ctl, sandboxed, &mut result);
    } else {
        result
            .skipped
            .push(outcome("service", "background_services", "Not selected for cleanup"));
    }

    if options.remove_cli_binaries {
        fs_guard::cleanup_cli_binaries(roots, &mut result);
    } else {
        result
            .skipped
            .push(outcome("binary", "cli_binaries", "Not selected for cleanup"));
    }

    if options.remove_data_dir {
        fs_guard::cleanup_data_dir(roots, &mut result);
    } else if roots.hydra_dir.exists() || fs::symlink_metadata(&roots.hydra_dir).is_ok() {
        result.preserved.push(outcome(
            "data_dir",
            roots.hydra_dir.to_string_lossy(),
            "Preserved by default (config, keys, Coworker SOUL/MEMORY)",
        ));
    }

    Ok(result)
}

fn service_candidates(roots: &UninstallRoots) -> Vec<(&'static str, &'static str, PathBuf, PathBuf)> {
    match roots.platform.as_str() {
        "macos" => MACOS_SERVICE_LABELS
            .iter()
            .map(|&label| {
                let path = roots.launch_agents_dir.join(format!("{label}.plist"));
                (label, "launchd", roots.launch_agents_dir.clone(), path)
            })
            .collect(),
        "linux" => LINUX_SERVICE_UNITS
            .iter()
            .map(|&unit| {
                let path = roots.systemd_user_dir.join(unit);
                (unit, "systemd --user", roots.systemd_user_dir.clone(), path)
            })
            .collect(),
        "windows" => roots
            .windows_startup_dir
            .as_ref()
            .map(|startup_dir| {
                WINDOWS_STARTUP_FILES
                    .iter()
                    .map(|&fname| (fname, "windows startup", startup_dir.clone(), startup_dir.join(fname)))
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn scan_services(
    roots: &UninstallRoots,
    ctl: &dyn ServiceController,
    sandboxed: bool,
) -> Vec<UninstallServiceTarget> {
    let mut out = Vec::new();
    for (name, manager, _, path) in service_candidates(roots) {
        let exists = fs::symlink_metadata(&path).is_ok();
        let running = if sandboxed {
            false
        } else {
            ctl.is_service_running(&roots.platform, name)
        };
        if exists || running {
            out.push(UninstallServiceTarget {
                name: name.to_string(),
                manager: manager.to_string(),
                path: path.to_string_lossy().into_owned(),
                exists,
                running,
            });
        }
    }
    out
}

fn cleanup_services(
    roots: &UninstallRoots,
    ctl: &dyn ServiceController,
    sandboxed: bool,
    result: &mut LocalUninstallResult,
) {
    let mut any_unit_removed = false;
    for (name, _manager, expected_dir, path) in service_candidates(roots) {
        let exists = fs::symlink_metadata(&path).is_ok();
        let running = if sandboxed {
            false
        } else {
            ctl.is_service_running(&roots.platform, name)
        };
        if !exists && !running {
            continue;
        }

        if sandboxed {
            result.skipped.push(outcome(
                "service",
                name,
                "Skipped OS service control in sandbox mode",
            ));
        } else {
            match ctl.stop_and_disable_service(&roots.platform, name) {
                Ok(detail) => result.removed.push(outcome("service", name, detail)),
                Err(e) => result.errors.push(outcome("service", name, e)),
            }
        }

        if exists {
            match fs_guard::remove_allowlisted_regular_file(&path, &expected_dir, &roots.home_dir) {
                Ok(()) => {
                    any_unit_removed = true;
                    result.removed.push(outcome(
                        "service",
                        path.to_string_lossy(),
                        "Removed service unit file",
                    ));
                }
                Err(e) => result
                    .errors
                    .push(outcome("service", path.to_string_lossy(), e)),
            }
        }
    }

    if any_unit_removed && !sandboxed {
        if let Err(e) = ctl.reload_after_removal(&roots.platform) {
            result.errors.push(outcome("service", "service_manager", e));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn make_temp_sandbox(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = env::temp_dir().join(format!(
            "hydra-uninstall-test-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_roots(base: &Path, platform: &str) -> UninstallRoots {
        let home_dir = base.join("home");
        fs::create_dir_all(&home_dir).unwrap();
        UninstallRoots {
            platform: platform.to_string(),
            hydra_dir: home_dir.join(".hydra"),
            launch_agents_dir: home_dir.join("Library/LaunchAgents"),
            systemd_user_dir: home_dir.join(".config/systemd/user"),
            windows_startup_dir: Some(home_dir.join("AppData/Startup")),
            local_bin_dir: home_dir.join(".local/bin"),
            home_dir,
        }
    }

    struct MockServiceController {
        running: Vec<String>,
        stopped: RefCell<Vec<String>>,
        reloaded: RefCell<usize>,
    }

    impl MockServiceController {
        fn new(running: &[&str]) -> Self {
            Self {
                running: running.iter().map(|s| (*s).to_string()).collect(),
                stopped: RefCell::new(Vec::new()),
                reloaded: RefCell::new(0),
            }
        }
    }

    impl ServiceController for MockServiceController {
        fn is_service_running(&self, _platform: &str, name: &str) -> bool {
            self.running.iter().any(|r| r == name)
        }

        fn stop_and_disable_service(&self, _platform: &str, name: &str) -> Result<String, String> {
            self.stopped.borrow_mut().push(name.to_string());
            Ok(format!("stopped {name}"))
        }

        fn reload_after_removal(&self, _platform: &str) -> Result<(), String> {
            *self.reloaded.borrow_mut() += 1;
            Ok(())
        }
    }

    #[test]
    fn test_default_cleanup_removes_services_and_bins_while_preserving_data_dir() {
        let sandbox = make_temp_sandbox("preserve-data");
        let roots = make_roots(&sandbox, "macos");
        fs::create_dir_all(&roots.launch_agents_dir).unwrap();
        fs::create_dir_all(roots.hydra_dir.join("bin")).unwrap();
        fs::create_dir_all(roots.hydra_dir.join("coworkers")).unwrap();
        fs::create_dir_all(&roots.local_bin_dir).unwrap();

        let plist = roots.launch_agents_dir.join("com.hydra.agent.plist");
        fs::write(&plist, "<plist/>").unwrap();
        let hydra_bin = roots.hydra_dir.join("bin/hydra");
        let agent_bin = roots.hydra_dir.join("bin/agent-server");
        fs::write(&hydra_bin, "bin").unwrap();
        fs::write(&agent_bin, "bin").unwrap();
        fs::write(roots.hydra_dir.join("config.yaml"), "peer_enabled: true\n").unwrap();
        fs::write(roots.hydra_dir.join("machine.key"), "secret-key").unwrap();
        fs::write(roots.hydra_dir.join("coworkers/SOUL.md"), "soul").unwrap();

        let unrelated_bin = roots.local_bin_dir.join("hub");
        fs::write(&unrelated_bin, "user-own-tool").unwrap();

        #[cfg(unix)]
        {
            let managed_link = roots.local_bin_dir.join("hydra");
            std::os::unix::fs::symlink(&hydra_bin, &managed_link).unwrap();
            let rel_link = roots.local_bin_dir.join("agent-server");
            std::os::unix::fs::symlink("../../.hydra/bin/agent-server", &rel_link).unwrap();
        }

        let ctl = MockServiceController::new(&["com.hydra.agent"]);
        let inspected = inspect_local_uninstall_targets_in(&roots, &ctl, false);
        assert_eq!(inspected.services.len(), 1);
        assert!(inspected.services[0].running);
        assert!(inspected.data_dir.exists);
        assert!(inspected.data_dir.preserved_by_default);
        assert!(inspected
            .data_dir
            .notable_entries
            .contains(&"config.yaml".to_string()));
        assert!(!inspected
            .cli_binaries
            .iter()
            .any(|b| b.path == unrelated_bin.to_string_lossy()));

        let res = run_local_uninstall_in(
            &roots,
            &LocalUninstallOptions {
                remove_services: true,
                remove_cli_binaries: true,
                remove_data_dir: false,
                confirm_phrase: None,
            },
            &ctl,
            false,
        )
        .expect("cleanup should succeed");

        assert!(res.errors.is_empty(), "unexpected errors: {:?}", res.errors);
        assert_eq!(ctl.stopped.borrow().as_slice(), &["com.hydra.agent"]);
        assert!(!plist.exists());
        assert!(!hydra_bin.exists());
        assert!(!agent_bin.exists());
        #[cfg(unix)]
        {
            assert!(fs::symlink_metadata(roots.local_bin_dir.join("hydra")).is_err());
            assert!(fs::symlink_metadata(roots.local_bin_dir.join("agent-server")).is_err());
        }

        assert!(unrelated_bin.exists());
        assert_eq!(fs::read_to_string(&unrelated_bin).unwrap(), "user-own-tool");
        assert!(roots.hydra_dir.join("config.yaml").exists());
        assert!(roots.hydra_dir.join("machine.key").exists());
        assert!(roots.hydra_dir.join("coworkers/SOUL.md").exists());
        assert!(res.preserved.iter().any(|p| p.kind == "data_dir"));

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn test_remove_data_dir_requires_exact_uninstall_phrase() {
        let sandbox = make_temp_sandbox("phrase-gate");
        let roots = make_roots(&sandbox, "linux");
        fs::create_dir_all(&roots.hydra_dir).unwrap();
        fs::write(roots.hydra_dir.join("config.yaml"), "k: v\n").unwrap();

        let ctl = MockServiceController::new(&[]);
        for bad_phrase in [None, Some(""), Some("uninstall"), Some("DELETE"), Some("YES")] {
            let err = run_local_uninstall_in(
                &roots,
                &LocalUninstallOptions {
                    remove_services: false,
                    remove_cli_binaries: false,
                    remove_data_dir: true,
                    confirm_phrase: bad_phrase.map(str::to_string),
                },
                &ctl,
                true,
            )
            .expect_err("must reject missing/wrong confirmation phrase");
            assert!(err.contains(CONFIRM_DATA_PURGE_PHRASE));
            assert!(roots.hydra_dir.join("config.yaml").exists());
        }

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn test_remove_data_dir_with_phrase_purges_safely_without_following_nested_symlinks() {
        let sandbox = make_temp_sandbox("safe-purge");
        let roots = make_roots(&sandbox, "linux");
        fs::create_dir_all(roots.hydra_dir.join("worktrees")).unwrap();
        fs::write(roots.hydra_dir.join("config.yaml"), "k: v\n").unwrap();

        let external_repo = sandbox.join("important-user-repo");
        fs::create_dir_all(&external_repo).unwrap();
        let external_file = external_repo.join("README.md");
        fs::write(&external_file, "do-not-delete").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&external_repo, roots.hydra_dir.join("worktrees/linked-repo"))
            .unwrap();

        let ctl = MockServiceController::new(&[]);
        let res = run_local_uninstall_in(
            &roots,
            &LocalUninstallOptions {
                remove_services: false,
                remove_cli_binaries: false,
                remove_data_dir: true,
                confirm_phrase: Some("  UNINSTALL  ".to_string()),
            },
            &ctl,
            true,
        )
        .expect("purge with exact phrase should succeed");

        assert!(res.errors.is_empty(), "unexpected errors: {:?}", res.errors);
        assert!(!roots.hydra_dir.exists());
        assert!(external_file.exists());
        assert_eq!(fs::read_to_string(&external_file).unwrap(), "do-not-delete");

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn test_sandbox_mode_blocks_service_controller_calls() {
        let sandbox = make_temp_sandbox("sandbox-guard");
        let roots = make_roots(&sandbox, "linux");
        fs::create_dir_all(&roots.systemd_user_dir).unwrap();
        let unit = roots.systemd_user_dir.join("hydra-agent.service");
        fs::write(&unit, "[Service]\nExecStart=/bin/true\n").unwrap();

        let ctl = MockServiceController::new(&["hydra-agent.service"]);
        let inspected = inspect_local_uninstall_targets_in(&roots, &ctl, true);
        assert!(inspected.sandboxed);
        assert_eq!(inspected.services.len(), 1);
        assert!(!inspected.services[0].running);

        let res = run_local_uninstall_in(
            &roots,
            &LocalUninstallOptions {
                remove_services: true,
                remove_cli_binaries: false,
                remove_data_dir: false,
                confirm_phrase: None,
            },
            &ctl,
            true,
        )
        .expect("sandboxed run should succeed");

        assert!(ctl.stopped.borrow().is_empty());
        assert_eq!(*ctl.reloaded.borrow(), 0);
        assert!(res.skipped.iter().any(|s| s.detail.contains("sandbox")));
        assert!(!unit.exists());

        let os_ctl = OsServiceController;
        assert!(!os_ctl.is_service_running("macos", "com.hydra.agent"));
        assert!(os_ctl
            .stop_and_disable_service("macos", "com.hydra.agent")
            .unwrap()
            .contains("sandbox"));

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn test_symlink_escape_and_forbidden_roots_rejected_fail_closed() {
        let sandbox = make_temp_sandbox("symlink-escape");
        let mut roots = make_roots(&sandbox, "macos");
        fs::create_dir_all(&roots.launch_agents_dir).unwrap();

        // 1. Forbidden / non-.hydra data_dir must be rejected.
        roots.hydra_dir = roots.home_dir.clone();
        assert!(fs_guard::safe_purge_hydra_data_dir(&roots.home_dir, &roots.hydra_dir).is_err());
        assert!(fs_guard::safe_purge_hydra_data_dir(&roots.home_dir, Path::new("/")).is_err());
        let non_hydra = roots.home_dir.join("Documents");
        fs::create_dir_all(&non_hydra).unwrap();
        assert!(fs_guard::safe_purge_hydra_data_dir(&roots.home_dir, &non_hydra).is_err());
        assert!(non_hydra.exists());

        #[cfg(unix)]
        {
            let outside_dir = sandbox.join("outside-secret");
            fs::create_dir_all(&outside_dir).unwrap();
            let outside_file = outside_dir.join("secret.txt");
            fs::write(&outside_file, "keep-me").unwrap();

            // 2. Symlinked ~/.hydra pointing outside MUST be rejected without deleting target.
            let linked_hydra = roots.home_dir.join(".hydra");
            std::os::unix::fs::symlink(&outside_dir, &linked_hydra).unwrap();
            assert!(fs_guard::safe_purge_hydra_data_dir(&roots.home_dir, &linked_hydra).is_err());
            assert!(outside_file.exists());

            // 3. Symlinked service plist pointing outside MUST be rejected fail-closed.
            let linked_plist = roots.launch_agents_dir.join("com.hydra.agent.plist");
            std::os::unix::fs::symlink(&outside_file, &linked_plist).unwrap();
            let ctl = MockServiceController::new(&[]);
            roots.hydra_dir = linked_hydra;
            let res = run_local_uninstall_in(
                &roots,
                &LocalUninstallOptions {
                    remove_services: true,
                    remove_cli_binaries: false,
                    remove_data_dir: false,
                    confirm_phrase: None,
                },
                &ctl,
                true,
            )
            .unwrap();
            assert!(!res.errors.is_empty());
            assert!(outside_file.exists());
            assert!(fs::symlink_metadata(&linked_plist).is_ok());

            // 4. Symlink in ~/.local/bin pointing outside Hydra MUST be preserved even when ~/.hydra is a symlink.
            fs::create_dir_all(&roots.local_bin_dir).unwrap();
            let unrelated_link = roots.local_bin_dir.join("hydra");
            std::os::unix::fs::symlink(&outside_file, &unrelated_link).unwrap();
            let bin_res = run_local_uninstall_in(
                &roots,
                &LocalUninstallOptions {
                    remove_services: false,
                    remove_cli_binaries: true,
                    remove_data_dir: false,
                    confirm_phrase: None,
                },
                &ctl,
                true,
            )
            .unwrap();
            assert!(fs::symlink_metadata(&unrelated_link).is_ok());
            assert!(outside_file.exists());
            assert!(bin_res.preserved.iter().any(|p| p.kind == "binary"));
        }

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[cfg(unix)]
    #[test]
    fn test_dangling_dotdot_and_dev_bundle_symlinks_rejected_as_unmanaged() {
        let sandbox = make_temp_sandbox("dangling-and-dev-bundle");
        let roots = make_roots(&sandbox, "macos");
        fs::create_dir_all(roots.hydra_dir.join("bin")).unwrap();
        fs::create_dir_all(&roots.local_bin_dir).unwrap();

        // 1. Dangling symlink containing `..` escaping ~/.hydra MUST return false.
        let escape_target = roots
            .hydra_dir
            .join("bin/../../../usr/local/my-tool-does-not-exist");
        let dangling_link = roots.local_bin_dir.join("hydra");
        std::os::unix::fs::symlink(&escape_target, &dangling_link).unwrap();
        assert!(
            !fs_guard::is_managed_hydra_symlink(&dangling_link, &roots.hydra_dir, &roots.home_dir),
            "dangling .. escape symlink must fail closed"
        );

        // 2. Dev build artifact under target/release/bundle/macos/Hydra.app/... MUST NOT match.
        let dev_bundle_bin = sandbox
            .join("repo/desktop/src-tauri/target/release/bundle/macos/Hydra.app/Contents/MacOS");
        fs::create_dir_all(&dev_bundle_bin).unwrap();
        let dev_hydra = dev_bundle_bin.join("hydra");
        fs::write(&dev_hydra, "dev-bin").unwrap();
        let dev_link = roots.local_bin_dir.join("agent-server");
        std::os::unix::fs::symlink(&dev_hydra, &dev_link).unwrap();
        assert!(
            !fs_guard::is_managed_hydra_symlink(&dev_link, &roots.hydra_dir, &roots.home_dir),
            "dev build Hydra.app path outside installed app prefixes must not match"
        );

        // 3. Exact $HOME/Applications/Hydra.app/Contents/MacOS/hydra IS recognized as managed.
        let installed_app_bin = roots
            .home_dir
            .join("Applications/Hydra.app/Contents/MacOS");
        fs::create_dir_all(&installed_app_bin).unwrap();
        let installed_hydra = installed_app_bin.join("hydra");
        fs::write(&installed_hydra, "app-bin").unwrap();
        let app_link = roots.local_bin_dir.join("hub");
        std::os::unix::fs::symlink(&installed_hydra, &app_link).unwrap();
        assert!(
            fs_guard::is_managed_hydra_symlink(&app_link, &roots.hydra_dir, &roots.home_dir),
            "$HOME/Applications/Hydra.app/Contents/MacOS binary should match"
        );

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[cfg(unix)]
    #[test]
    fn test_intermediate_symlink_directory_inside_home_rejected_fail_closed() {
        let sandbox = make_temp_sandbox("intermediate-symlink");
        let roots = make_roots(&sandbox, "macos");
        fs::create_dir_all(roots.hydra_dir.join("bin")).unwrap();
        let hydra_bin = roots.hydra_dir.join("bin/hydra");
        fs::write(&hydra_bin, "bin").unwrap();

        // ~/.local is a symlink pointing to another directory inside $HOME.
        let decoy_dir = roots.home_dir.join("decoy-local");
        fs::create_dir_all(decoy_dir.join("bin")).unwrap();
        let decoy_link = decoy_dir.join("bin/hydra");
        std::os::unix::fs::symlink(&hydra_bin, &decoy_link).unwrap();
        std::os::unix::fs::symlink(&decoy_dir, roots.home_dir.join(".local")).unwrap();

        assert!(
            fs_guard::ensure_no_symlink_components_under(&roots.home_dir, &roots.local_bin_dir)
                .is_err(),
            "intermediate symlink ~/.local must be rejected fail-closed"
        );

        let ctl = MockServiceController::new(&[]);
        let res = run_local_uninstall_in(
            &roots,
            &LocalUninstallOptions {
                remove_services: false,
                remove_cli_binaries: true,
                remove_data_dir: false,
                confirm_phrase: None,
            },
            &ctl,
            true,
        )
        .unwrap();
        assert!(
            res.errors
                .iter()
                .any(|e| e.detail.contains("symlink/reparse")),
            "expected symlink component error, got: {:?}",
            res.errors
        );
        assert!(
            fs::symlink_metadata(&decoy_link).is_ok(),
            "file under symlinked ~/.local must NOT be deleted"
        );

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[cfg(unix)]
    #[test]
    fn test_validate_sandbox_home_dir_rejects_tmp_symlink_escaping_sandbox() {
        let sandbox = make_temp_sandbox("sbx-home-escape");
        // Valid real temp directory passes.
        assert!(validate_sandbox_home_dir(&sandbox).is_ok());

        // Non-temp directory fails closed.
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert!(validate_sandbox_home_dir(manifest_dir).is_err());

        // 1. Direct symlink inside /tmp pointing outside temp fails closed.
        let direct_link = sandbox.join("home-link");
        std::os::unix::fs::symlink(manifest_dir, &direct_link).unwrap();
        let err1 = validate_sandbox_home_dir(&direct_link)
            .expect_err("direct symlink HOME under /tmp must fail closed");
        assert!(err1.contains("symlink"));

        // 2. Child path under a /tmp symlink pointing outside temp fails canonical sandbox check.
        let escaped_child = direct_link.join("src");
        assert!(escaped_child.is_dir());
        let err2 = validate_sandbox_home_dir(&escaped_child)
            .expect_err("canonical escape from /tmp must fail closed");
        assert!(err2.contains("escapes temporary sandbox"));

        let _ = fs::remove_dir_all(&sandbox);
    }
}
