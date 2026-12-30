//! Filesystem & symlink-hardened helpers for local Hydra runtime cleanup (`uninstall.rs`).

use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::security::is_reparse_or_symlink;
use crate::uninstall::{
    outcome, LocalUninstallResult, UninstallBinaryTarget, UninstallDataDirSummary, UninstallRoots,
};

const MANAGED_BIN_NAMES_UNIX: &[&str] = &["hydra", "agent-server", "hub"];
const MANAGED_BIN_NAMES_WINDOWS: &[&str] = &["hydra.exe", "agent-server.exe", "hub.exe"];
const NOTABLE_DATA_ENTRIES: &[&str] = &[
    "config.yaml",
    "machine.key",
    "state.db",
    "coworkers",
    "bots",
    "known_peers.json",
    "companion.json",
    "desktop",
];
const MAX_SYMLINK_WALK_DEPTH: usize = 64;

fn managed_bin_names(platform: &str) -> &'static [&'static str] {
    if platform == "windows" {
        MANAGED_BIN_NAMES_WINDOWS
    } else {
        MANAGED_BIN_NAMES_UNIX
    }
}

pub(super) fn scan_cli_binaries(roots: &UninstallRoots) -> Vec<UninstallBinaryTarget> {
    let mut out = Vec::new();
    let names = managed_bin_names(&roots.platform);
    let hydra_bin_dir = roots.hydra_dir.join("bin");

    if ensure_dir_within_home_no_symlinks(&hydra_bin_dir, &roots.home_dir).is_ok() {
        for &name in names {
            let candidate = hydra_bin_dir.join(name);
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                let is_sym = is_reparse_or_symlink(&meta);
                if meta.is_file()
                    || (is_sym
                        && is_managed_hydra_symlink(&candidate, &roots.hydra_dir, &roots.home_dir))
                {
                    out.push(UninstallBinaryTarget {
                        name: name.to_string(),
                        path: candidate.to_string_lossy().into_owned(),
                        source: "hydra_bin".to_string(),
                        is_symlink: is_sym,
                    });
                }
            }
        }
    }

    // In ~/.local/bin, ONLY include symlinks whose resolved target is strictly Hydra-managed.
    if ensure_dir_within_home_no_symlinks(&roots.local_bin_dir, &roots.home_dir).is_ok() {
        for &name in names {
            let candidate = roots.local_bin_dir.join(name);
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if is_reparse_or_symlink(&meta)
                    && is_managed_hydra_symlink(&candidate, &roots.hydra_dir, &roots.home_dir)
                {
                    out.push(UninstallBinaryTarget {
                        name: name.to_string(),
                        path: candidate.to_string_lossy().into_owned(),
                        source: "local_bin_symlink".to_string(),
                        is_symlink: true,
                    });
                }
            }
        }
    }
    out
}

pub(super) fn scan_data_dir(hydra_dir: &Path) -> UninstallDataDirSummary {
    let mut summary = UninstallDataDirSummary {
        path: hydra_dir.to_string_lossy().into_owned(),
        exists: false,
        item_count: 0,
        preserved_by_default: true,
        notable_entries: Vec::new(),
    };
    let Ok(meta) = fs::symlink_metadata(hydra_dir) else {
        return summary;
    };
    summary.exists = true;
    if is_reparse_or_symlink(&meta) || !meta.is_dir() {
        return summary;
    }
    if let Ok(entries) = fs::read_dir(hydra_dir) {
        let mut names = Vec::new();
        for entry in entries.flatten() {
            summary.item_count += 1;
            let fname = entry.file_name().to_string_lossy().into_owned();
            if NOTABLE_DATA_ENTRIES.contains(&fname.as_str()) {
                names.push(fname);
            }
        }
        names.sort();
        summary.notable_entries = names;
    }
    summary
}

pub(super) fn cleanup_cli_binaries(roots: &UninstallRoots, result: &mut LocalUninstallResult) {
    let names = managed_bin_names(&roots.platform);

    // 1. Clean managed symlinks in ~/.local/bin BEFORE removing ~/.hydra/bin/* so relative
    //    or canonical symlink targets still resolve cleanly during verification.
    if fs::symlink_metadata(&roots.local_bin_dir).is_ok() {
        match ensure_dir_within_home_no_symlinks(&roots.local_bin_dir, &roots.home_dir) {
            Err(e) => result
                .errors
                .push(outcome("binary", roots.local_bin_dir.to_string_lossy(), e)),
            Ok(_) => {
                for &name in names {
                    let target = roots.local_bin_dir.join(name);
                    let Ok(meta) = fs::symlink_metadata(&target) else {
                        continue;
                    };
                    if !is_reparse_or_symlink(&meta) {
                        result.preserved.push(outcome(
                            "binary",
                            target.to_string_lossy(),
                            "Preserved non-symlink binary in ~/.local/bin (not guaranteed Hydra-managed)",
                        ));
                        continue;
                    }
                    if !is_managed_hydra_symlink(&target, &roots.hydra_dir, &roots.home_dir) {
                        result.preserved.push(outcome(
                            "binary",
                            target.to_string_lossy(),
                            "Preserved symlink pointing outside Hydra-managed paths",
                        ));
                        continue;
                    }
                    match unlink_managed_symlink(&target, &roots.local_bin_dir, &roots.home_dir) {
                        Ok(()) => result.removed.push(outcome(
                            "binary",
                            target.to_string_lossy(),
                            "Removed Hydra-managed CLI symlink",
                        )),
                        Err(e) => result
                            .errors
                            .push(outcome("binary", target.to_string_lossy(), e)),
                    }
                }
            }
        }
    }

    // 2. Clean allowlisted managed binaries under ~/.hydra/bin.
    let hydra_bin_dir = roots.hydra_dir.join("bin");
    if let Ok(hydra_meta) = fs::symlink_metadata(&roots.hydra_dir) {
        if is_reparse_or_symlink(&hydra_meta) {
            result.errors.push(outcome(
                "binary",
                roots.hydra_dir.to_string_lossy(),
                "Refusing to traverse symlinked ~/.hydra directory",
            ));
        } else if fs::symlink_metadata(&hydra_bin_dir).is_ok() {
            match ensure_dir_within_home_no_symlinks(&hydra_bin_dir, &roots.home_dir) {
                Err(e) => result
                    .errors
                    .push(outcome("binary", hydra_bin_dir.to_string_lossy(), e)),
                Ok(_) => {
                    for &name in names {
                        let target = hydra_bin_dir.join(name);
                        if fs::symlink_metadata(&target).is_err() {
                            continue;
                        }
                        match remove_managed_hydra_bin_entry(
                            &target,
                            &hydra_bin_dir,
                            &roots.hydra_dir,
                            &roots.home_dir,
                        ) {
                            Ok(detail) => result.removed.push(outcome(
                                "binary",
                                target.to_string_lossy(),
                                detail,
                            )),
                            Err(e) => result.errors.push(outcome(
                                "binary",
                                target.to_string_lossy(),
                                e,
                            )),
                        }
                    }
                }
            }
        }
    }
}

pub(super) fn cleanup_data_dir(roots: &UninstallRoots, result: &mut LocalUninstallResult) {
    let target = &roots.hydra_dir;
    if fs::symlink_metadata(target).is_err() {
        result.skipped.push(outcome(
            "data_dir",
            target.to_string_lossy(),
            "Directory does not exist",
        ));
        return;
    }
    match safe_purge_hydra_data_dir(&roots.home_dir, target) {
        Ok(()) => result.removed.push(outcome(
            "data_dir",
            target.to_string_lossy(),
            "Permanently removed Hydra data directory",
        )),
        Err(e) => result
            .errors
            .push(outcome("data_dir", target.to_string_lossy(), e)),
    }
}

pub(super) fn is_real_non_symlink_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| !is_reparse_or_symlink(&m) && m.is_dir())
        .unwrap_or(false)
}

fn has_parent_dir_component(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn is_forbidden_purge_path(path: &Path) -> bool {
    if path.parent().is_none() {
        return true;
    }
    let norm = path.to_string_lossy();
    let trimmed = norm.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return true;
    }
    matches!(
        trimmed,
        "/" | "/bin"
            | "/sbin"
            | "/usr"
            | "/usr/bin"
            | "/usr/local"
            | "/usr/local/bin"
            | "/opt"
            | "/opt/homebrew"
            | "/opt/homebrew/bin"
            | "/etc"
            | "/var"
            | "/tmp"
            | "/private"
            | "/private/tmp"
            | "/System"
            | "/Applications"
            | "/Users"
            | "/home"
    ) || trimmed.eq_ignore_ascii_case("c:")
        || trimmed.eq_ignore_ascii_case("c:\\windows")
        || trimmed.eq_ignore_ascii_case("c:\\users")
}

/// Strictly verifies that `target_dir` resides lexically under `home_dir`, has ZERO
/// symlink or NTFS reparse point components along every intermediate directory from
/// `home_dir` down to `target_dir` (inclusive), and canonically resolves strictly inside
/// canonical `home_dir`.
pub(super) fn ensure_no_symlink_components_under(
    home_dir: &Path,
    target_dir: &Path,
) -> Result<PathBuf, String> {
    if has_parent_dir_component(target_dir) || is_forbidden_purge_path(target_dir) {
        return Err(format!("Refusing unsafe path '{}'", target_dir.display()));
    }
    let canon_home = fs::canonicalize(home_dir)
        .map_err(|e| format!("Canonicalize home directory '{}': {e}", home_dir.display()))?;
    let (base, rel) = if let Ok(r) = target_dir.strip_prefix(home_dir) {
        (home_dir, r)
    } else if let Ok(r) = target_dir.strip_prefix(&canon_home) {
        (canon_home.as_path(), r)
    } else {
        return Err(format!(
            "Refusing path '{}' outside home directory '{}'",
            target_dir.display(),
            home_dir.display()
        ));
    };
    if rel.as_os_str().is_empty() {
        return Err(format!(
            "Refusing home directory itself '{}'",
            target_dir.display()
        ));
    }

    let mut cursor = base.to_path_buf();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => cursor.push(seg),
            Component::CurDir => continue,
            _ => {
                return Err(format!(
                    "Refusing unsafe path component in '{}'",
                    target_dir.display()
                ));
            }
        }
        let cm = fs::symlink_metadata(&cursor)
            .map_err(|e| format!("Inspect path component '{}': {e}", cursor.display()))?;
        if is_reparse_or_symlink(&cm) {
            return Err(format!(
                "Refusing path '{}' across symlink/reparse component '{}'",
                target_dir.display(),
                cursor.display()
            ));
        }
    }

    let canon_target = fs::canonicalize(target_dir)
        .map_err(|e| format!("Canonicalize '{}': {e}", target_dir.display()))?;
    if canon_target == canon_home
        || !canon_target.starts_with(&canon_home)
        || is_forbidden_purge_path(&canon_target)
    {
        return Err(format!(
            "Refusing canonical path '{}' outside user HOME",
            canon_target.display()
        ));
    }
    Ok(canon_target)
}

fn ensure_dir_within_home_no_symlinks(dir: &Path, home_dir: &Path) -> Result<PathBuf, String> {
    let canon_dir = ensure_no_symlink_components_under(home_dir, dir)?;
    let meta = fs::symlink_metadata(dir)
        .map_err(|e| format!("Inspect directory '{}': {e}", dir.display()))?;
    if is_reparse_or_symlink(&meta) || !meta.is_dir() {
        return Err(format!(
            "Refusing symlink or non-directory '{}'",
            dir.display()
        ));
    }
    Ok(canon_dir)
}

pub(super) fn remove_allowlisted_regular_file(
    target: &Path,
    expected_dir: &Path,
    home_dir: &Path,
) -> Result<(), String> {
    let canon_dir = ensure_dir_within_home_no_symlinks(expected_dir, home_dir)?;
    let meta = fs::symlink_metadata(target)
        .map_err(|e| format!("Inspect '{}': {e}", target.display()))?;
    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "Refusing to remove symlink or reparse point '{}'",
            target.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!("Refusing non-regular file '{}'", target.display()));
    }
    let parent = target
        .parent()
        .ok_or_else(|| "Target missing parent directory".to_string())?;
    let canon_parent = fs::canonicalize(parent)
        .map_err(|e| format!("Canonicalize parent '{}': {e}", parent.display()))?;
    if canon_parent != canon_dir {
        return Err(format!(
            "Refusing file '{}' outside expected directory",
            target.display()
        ));
    }
    fs::remove_file(target).map_err(|e| format!("Remove '{}': {e}", target.display()))
}

fn remove_managed_hydra_bin_entry(
    target: &Path,
    hydra_bin_dir: &Path,
    hydra_dir: &Path,
    home_dir: &Path,
) -> Result<String, String> {
    let _ = ensure_dir_within_home_no_symlinks(hydra_bin_dir, home_dir)?;
    let meta = fs::symlink_metadata(target)
        .map_err(|e| format!("Inspect '{}': {e}", target.display()))?;
    if is_reparse_or_symlink(&meta) {
        if !is_managed_hydra_symlink(target, hydra_dir, home_dir) {
            return Err(format!(
                "Refusing symlink '{}' pointing outside Hydra-managed directories",
                target.display()
            ));
        }
        unlink_managed_symlink(target, hydra_bin_dir, home_dir)?;
        return Ok("Removed Hydra-managed binary symlink".to_string());
    }
    remove_allowlisted_regular_file(target, hydra_bin_dir, home_dir)?;
    Ok("Removed managed Hydra binary".to_string())
}

fn unlink_managed_symlink(
    target: &Path,
    expected_dir: &Path,
    home_dir: &Path,
) -> Result<(), String> {
    let canon_dir = ensure_dir_within_home_no_symlinks(expected_dir, home_dir)?;
    let meta = fs::symlink_metadata(target)
        .map_err(|e| format!("Inspect symlink '{}': {e}", target.display()))?;
    if !is_reparse_or_symlink(&meta) {
        return Err(format!("Path '{}' is not a symlink", target.display()));
    }
    let parent = target
        .parent()
        .ok_or_else(|| "Symlink missing parent directory".to_string())?;
    let canon_parent = fs::canonicalize(parent)
        .map_err(|e| format!("Canonicalize parent '{}': {e}", parent.display()))?;
    if canon_parent != canon_dir {
        return Err(format!(
            "Refusing symlink '{}' outside expected directory",
            target.display()
        ));
    }
    fs::remove_file(target).map_err(|e| format!("Unlink '{}': {e}", target.display()))
}

/// Pure lexical normalization for absolute paths (used when `fs::canonicalize` fails on a
/// dangling symlink). Folds `.` and `..`; fails closed (`None`) if the path is not absolute
/// or if any `..` would climb past the root.
fn lexical_normalize_abs_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => stack.push(comp),
            Component::CurDir => {}
            Component::ParentDir => match stack.last() {
                Some(Component::Normal(_)) => {
                    stack.pop();
                }
                _ => return None,
            },
        }
    }
    let mut out = PathBuf::new();
    for comp in stack {
        out.push(comp.as_os_str());
    }
    if has_parent_dir_component(&out) || out.as_os_str().is_empty() {
        return None;
    }
    Some(out)
}

fn allowed_app_bundle_prefixes(home_dir: &Path) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = vec![
        PathBuf::from("/Applications/Hydra.app"),
        PathBuf::from("/Applications/Hydra Companion.app"),
        home_dir.join("Applications/Hydra.app"),
        home_dir.join("Applications/Hydra Companion.app"),
    ];
    if let Ok(canon_home) = fs::canonicalize(home_dir) {
        roots.push(canon_home.join("Applications/Hydra.app"));
        roots.push(canon_home.join("Applications/Hydra Companion.app"));
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(bundle) = exe.ancestors().find(|a| {
            matches!(
                a.file_name().and_then(|n| n.to_str()),
                Some("Hydra.app" | "Hydra Companion.app")
            )
        }) {
            roots.push(bundle.to_path_buf());
            if let Ok(canon_bundle) = fs::canonicalize(bundle) {
                roots.push(canon_bundle);
            }
        }
    }

    let mut prefixes = Vec::new();
    for bundle in roots {
        for sub in ["Contents/MacOS", "Contents/Resources"] {
            let p = bundle.join(sub);
            if let Some(norm) = lexical_normalize_abs_path(&p) {
                prefixes.push(norm);
            }
        }
    }
    prefixes
}

/// Returns true ONLY when `link_path` is a symlink whose resolved (canonical or strictly
/// lexically normalized) target resides inside a real non-symlink `<hydra_dir>` or an
/// exact installed Hydra desktop app bundle prefix (`/Applications`, `$HOME/Applications`,
/// or the currently running `.app` bundle).
pub(super) fn is_managed_hydra_symlink(
    link_path: &Path,
    hydra_dir: &Path,
    home_dir: &Path,
) -> bool {
    let Ok(raw_target) = fs::read_link(link_path) else {
        return false;
    };
    let resolved = if raw_target.is_absolute() {
        raw_target
    } else {
        let Some(parent) = link_path.parent() else {
            return false;
        };
        parent.join(raw_target)
    };
    let target_check = match fs::canonicalize(&resolved) {
        Ok(canon) => canon,
        Err(_) => match lexical_normalize_abs_path(&resolved) {
            Some(norm) => norm,
            None => return false,
        },
    };
    if is_real_non_symlink_dir(hydra_dir) {
        if let Ok(canon_hydra) = fs::canonicalize(hydra_dir) {
            if target_check.starts_with(&canon_hydra) && target_check != canon_hydra {
                return true;
            }
        }
        if let Some(norm_hydra) = lexical_normalize_abs_path(hydra_dir) {
            if target_check.starts_with(&norm_hydra) && target_check != norm_hydra {
                return true;
            }
        }
    }
    allowed_app_bundle_prefixes(home_dir)
        .iter()
        .any(|prefix| target_check.starts_with(prefix) && target_check != *prefix)
}

pub(super) fn safe_purge_hydra_data_dir(home_dir: &Path, hydra_dir: &Path) -> Result<(), String> {
    if hydra_dir.file_name().and_then(|n| n.to_str()) != Some(".hydra") {
        return Err(format!(
            "Refusing to purge '{}': directory basename must be '.hydra'",
            hydra_dir.display()
        ));
    }
    let canon_hydra = ensure_no_symlink_components_under(home_dir, hydra_dir)?;
    let meta = fs::symlink_metadata(hydra_dir)
        .map_err(|e| format!("Inspect '{}': {e}", hydra_dir.display()))?;
    if !meta.is_dir() {
        return Err(format!(
            "Refusing to purge non-directory '{}'",
            hydra_dir.display()
        ));
    }
    unlink_nested_symlinks_only(&canon_hydra, 0)?;
    fs::remove_dir_all(&canon_hydra)
        .map_err(|e| format!("Remove Hydra data directory '{}': {e}", canon_hydra.display()))
}

fn unlink_nested_symlinks_only(dir: &Path, depth: usize) -> Result<(), String> {
    if depth > MAX_SYMLINK_WALK_DEPTH {
        return Err(format!(
            "Refusing excessively nested directory tree under '{}'",
            dir.display()
        ));
    }
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Read directory '{}': {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Read entry under '{}': {e}", dir.display()))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("Inspect '{}': {e}", path.display()))?;
        if is_reparse_or_symlink(&meta) {
            if fs::remove_file(&path).is_err() {
                fs::remove_dir(&path)
                    .map_err(|e| format!("Unlink symlink/reparse '{}': {e}", path.display()))?;
            }
        } else if meta.is_dir() {
            unlink_nested_symlinks_only(&path, depth + 1)?;
        }
    }
    Ok(())
}
