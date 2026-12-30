use std::collections::HashSet;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use tar::{Archive, EntryType};

use crate::security::{has_control_chars, is_reparse_or_symlink};

pub const MAX_UNCOMPRESSED_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB

static STAGING_DIR_SEQ: AtomicU64 = AtomicU64::new(0);
const MAX_STAGING_DIR_ATTEMPTS: usize = 64;

fn create_exclusive_private_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        fs::DirBuilder::new().mode(0o700).create(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(dir)
    }
}

pub(super) fn create_private_staging_dir_with_seq(
    base: &Path,
    prefix: &str,
    stamp_override: Option<u128>,
    seq_counter: &AtomicU64,
) -> Result<PathBuf, String> {
    fs::create_dir_all(base)
        .map_err(|e| format!("Create staging parent dir '{}': {e}", base.display()))?;
    let pid = std::process::id();
    for _ in 0..MAX_STAGING_DIR_ATTEMPTS {
        let seq = seq_counter.fetch_add(1, Ordering::Relaxed);
        let stamp = stamp_override.unwrap_or_else(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        });
        let dir = base.join(format!("{prefix}-{pid}-{stamp}-{seq}"));
        match create_exclusive_private_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Create staging dir '{}': {e}", dir.display())),
        }
    }
    Err(format!(
        "Create staging dir under '{}': exhausted {MAX_STAGING_DIR_ATTEMPTS} unique candidates",
        base.display()
    ))
}

pub(super) fn create_private_staging_dir(prefix: &str) -> Result<PathBuf, String> {
    create_private_staging_dir_with_seq(&env::temp_dir(), prefix, None, &STAGING_DIR_SEQ)
}

fn copy_bounded_entry<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    total_written: &mut u64,
    max_uncompressed_bytes: u64,
    entry_label: &str,
) -> Result<(), String> {
    let remaining = max_uncompressed_bytes.saturating_sub(*total_written);
    let mut limited = reader.take(remaining.saturating_add(1));
    let copied = std::io::copy(&mut limited, writer)
        .map_err(|e| format!("Extract '{entry_label}': {e}"))?;
    if copied > remaining {
        return Err(format!(
            "Archive uncompressed size exceeded safety limit ({max_uncompressed_bytes} bytes) while extracting '{entry_label}'"
        ));
    }
    *total_written = total_written.saturating_add(copied);
    Ok(())
}

/// Verifies that no existing path component from `base_dir` down to `target_path` (inclusive of
/// existing prefixes) is a symlink. Prevents symlink traversal during archive extraction.
fn assert_no_symlink_components_under(base_dir: &Path, rel_path: &Path) -> Result<(), String> {
    let mut cur = base_dir.to_path_buf();
    for comp in rel_path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => {
                cur.push(seg);
                if let Ok(meta) = fs::symlink_metadata(&cur) {
                    if meta.file_type().is_symlink() {
                        return Err(format!(
                            "Refusing extraction across symlink component '{}'",
                            cur.display()
                        ));
                    }
                }
            }
            _ => {
                return Err(format!(
                    "Refusing invalid path component in '{}'",
                    rel_path.display()
                ));
            }
        }
    }
    Ok(())
}

pub(super) fn atomic_install_file(
    src: &Path,
    dest_dir: &Path,
    name: &str,
    #[allow(unused_variables)] mode: u32,
) -> Result<PathBuf, String> {
    if let Ok(meta) = fs::symlink_metadata(dest_dir) {
        if is_reparse_or_symlink(&meta) || !meta.is_dir() {
            return Err(format!(
                "Refusing invalid or symlink install directory '{}'",
                dest_dir.display()
            ));
        }
    } else {
        fs::create_dir_all(dest_dir)
            .map_err(|e| format!("Create install directory '{}': {e}", dest_dir.display()))?;
    }

    let final_path = dest_dir.join(name);
    if let Ok(meta) = fs::symlink_metadata(&final_path) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing to overwrite symlink destination '{}'",
                final_path.display()
            ));
        }
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = dest_dir.join(format!(".{name}.tmp.{}.{stamp}", std::process::id()));

    let mut reader = File::open(src)
        .map_err(|e| format!("Open staged file '{}': {e}", src.display()))?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let mut writer = opts
        .open(&tmp_path)
        .map_err(|e| format!("Create temp target '{}': {e}", tmp_path.display()))?;
    if let Err(e) = std::io::copy(&mut reader, &mut writer).and_then(|_| writer.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Copy to '{}': {e}", tmp_path.display()));
    }
    drop(writer);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));
    }

    if let Ok(meta) = fs::symlink_metadata(&final_path) {
        if is_reparse_or_symlink(&meta) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to overwrite symlink or reparse destination '{}'",
                final_path.display()
            ));
        }
    }

    crate::config::rename_with_windows_retry(&tmp_path, &final_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically install '{}': {e}", final_path.display())
    })?;
    Ok(final_path)
}

/// Verifies after symlink creation that a symlink (even if chained or dangling) resolves strictly
/// within `canon_bundle_root` and never escapes outside the `.app` bundle.
#[cfg(unix)]
fn verify_symlink_stays_inside_bundle(
    canon_bundle_root: &Path,
    link_path: &Path,
) -> Result<(), String> {
    if let Ok(canon_target) = fs::canonicalize(link_path) {
        if canon_target == canon_bundle_root || canon_target.starts_with(canon_bundle_root) {
            return Ok(());
        }
        return Err(format!(
            "Refusing symlink '{}' resolving outside bundle to '{}'",
            link_path.display(),
            canon_target.display()
        ));
    }

    // Dangling or chained-dangling symlink: follow symlink hops manually (max 16) while
    // resolving every existing prefix via canonicalize and rejecting any escape above bundle root.
    let mut cur = link_path.to_path_buf();
    for _ in 0..16 {
        let meta = match fs::symlink_metadata(&cur) {
            Ok(m) => m,
            Err(_) => {
                // Non-existent final path: verify its deepest existing ancestor stays inside bundle_root
                // and normalize remaining relative components against that ancestor.
                let mut existing = cur.as_path();
                let mut tail_parts = Vec::new();
                while !existing.exists() && fs::symlink_metadata(existing).is_err() {
                    let Some(name) = existing.file_name() else {
                        return Err(format!(
                            "Refusing symlink '{}' escaping bundle root",
                            link_path.display()
                        ));
                    };
                    tail_parts.push(name.to_os_string());
                    let Some(parent) = existing.parent() else {
                        return Err(format!(
                            "Refusing symlink '{}' escaping bundle root",
                            link_path.display()
                        ));
                    };
                    existing = parent;
                }
                let canon_anc = fs::canonicalize(existing).map_err(|e| {
                    format!(
                        "Failed to canonicalize symlink ancestor '{}': {e}",
                        existing.display()
                    )
                })?;
                if canon_anc != canon_bundle_root && !canon_anc.starts_with(canon_bundle_root) {
                    return Err(format!(
                        "Refusing dangling symlink '{}' escaping bundle via '{}'",
                        link_path.display(),
                        canon_anc.display()
                    ));
                }
                let mut resolved = canon_anc;
                for part in tail_parts.into_iter().rev() {
                    resolved.push(part);
                }
                if resolved == canon_bundle_root || resolved.starts_with(canon_bundle_root) {
                    return Ok(());
                }
                return Err(format!(
                    "Refusing symlink '{}' resolving outside bundle",
                    link_path.display()
                ));
            }
        };

        if !meta.file_type().is_symlink() {
            let canon = fs::canonicalize(&cur).map_err(|e| {
                format!("Failed to canonicalize symlink target '{}': {e}", cur.display())
            })?;
            if canon == canon_bundle_root || canon.starts_with(canon_bundle_root) {
                return Ok(());
            }
            return Err(format!(
                "Refusing symlink '{}' resolving outside bundle to '{}'",
                link_path.display(),
                canon.display()
            ));
        }

        let target = fs::read_link(&cur)
            .map_err(|e| format!("Read symlink '{}': {e}", cur.display()))?;
        if target.is_absolute() {
            return Err(format!(
                "Refusing absolute symlink '{}' -> '{}'",
                cur.display(),
                target.display()
            ));
        }
        let parent = cur.parent().ok_or_else(|| "Symlink missing parent".to_string())?;
        let canon_parent = fs::canonicalize(parent).map_err(|e| {
            format!("Canonicalize symlink parent '{}': {e}", parent.display())
        })?;
        if canon_parent != canon_bundle_root && !canon_parent.starts_with(canon_bundle_root) {
            return Err(format!(
                "Refusing symlink with parent outside bundle '{}'",
                canon_parent.display()
            ));
        }
        let mut next_path = canon_parent;
        for comp in target.components() {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => {
                    if !next_path.pop()
                        || (next_path != canon_bundle_root
                            && !next_path.starts_with(canon_bundle_root))
                    {
                        return Err(format!(
                            "Refusing symlink escape '{}' -> '{}'",
                            link_path.display(),
                            target.display()
                        ));
                    }
                }
                Component::Normal(seg) => next_path.push(seg),
                Component::RootDir | Component::Prefix(_) => {
                    return Err(format!(
                        "Refusing absolute symlink '{}' -> '{}'",
                        link_path.display(),
                        target.display()
                    ));
                }
            }
        }
        cur = next_path;
    }

    Err(format!(
        "Refusing excessive or cyclic symlink chain at '{}'",
        link_path.display()
    ))
}

/// Two-phase safe extraction for macOS `Hydra.app` tar.gz archives:
/// - Phase 1: Extracts ONLY `Directory` and `Regular` entries (rejecting duplicates, parent symlinks,
///   traversal, and cumulative uncompressed size > 256 MiB); buffers `Symlink` entries.
/// - Phase 2: Creates buffered relative symlinks only under verified non-symlink real parent dirs
///   at unoccupied paths, then physically canonicalizes and verifies EVERY symlink stays strictly
///   inside `canonicalize(extract_dir/Hydra.app)` (blocking chained symlink escapes).
pub fn extract_verified_macos_app_bundle(
    tarball_path: &Path,
    extract_dir: &Path,
) -> Result<PathBuf, String> {
    extract_verified_macos_app_bundle_with_limit(
        tarball_path,
        extract_dir,
        MAX_UNCOMPRESSED_ARCHIVE_BYTES,
    )
}

pub(super) fn extract_verified_macos_app_bundle_with_limit(
    tarball_path: &Path,
    extract_dir: &Path,
    max_uncompressed_bytes: u64,
) -> Result<PathBuf, String> {
    let file = File::open(tarball_path)
        .map_err(|e| format!("Open macOS app tarball '{}': {e}", tarball_path.display()))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);

    let mut found_macos_exec = false;
    let mut total_uncompressed: u64 = 0;
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();
    let mut pending_symlinks: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new(); // (rel_path, dest_path, link_target)

    // Phase 1: directories and regular files only; defer all symlinks.
    for entry_res in archive
        .entries()
        .map_err(|e| format!("Read macOS app archive: {e}"))?
    {
        let mut entry = entry_res.map_err(|e| format!("Inspect macOS app entry: {e}"))?;
        let entry_type = entry.header().entry_type();
        let raw_path = entry
            .path()
            .map_err(|e| format!("Read entry path: {e}"))?
            .into_owned();
        let raw_str = raw_path.to_string_lossy();

        if has_control_chars(&raw_str) || raw_str.starts_with('/') || raw_str.starts_with('-') {
            return Err(format!("Refusing unsafe app archive entry '{raw_str}'"));
        }

        let mut clean_parts: Vec<String> = Vec::new();
        for comp in raw_path.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(seg) => {
                    let s = seg.to_string_lossy();
                    if has_control_chars(&s) || s.contains('\\') {
                        return Err(format!("Refusing invalid path component in '{raw_str}'"));
                    }
                    clean_parts.push(s.into_owned());
                }
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("Refusing traversal path '{raw_str}' in app archive"));
                }
            }
        }

        if clean_parts.is_empty() {
            continue;
        }
        if clean_parts[0] != "Hydra.app" {
            return Err(format!(
                "Refusing archive entry outside 'Hydra.app': '{raw_str}'"
            ));
        }

        let rel_path: PathBuf = clean_parts.iter().collect();
        if !seen_paths.insert(rel_path.clone()) {
            return Err(format!(
                "Refusing duplicate archive entry '{}'",
                rel_path.display()
            ));
        }

        let dest_path = extract_dir.join(&rel_path);

        match entry_type {
            EntryType::Directory => {
                assert_no_symlink_components_under(extract_dir, &rel_path)?;
                fs::create_dir_all(&dest_path)
                    .map_err(|e| format!("Create app dir '{}': {e}", dest_path.display()))?;
            }
            EntryType::Regular => {
                assert_no_symlink_components_under(extract_dir, &rel_path)?;
                if let Some(parent) = dest_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("Create parent dir '{}': {e}", parent.display()))?;
                }
                assert_no_symlink_components_under(extract_dir, &rel_path)?;
                if clean_parts.len() == 4
                    && clean_parts[1] == "Contents"
                    && clean_parts[2] == "MacOS"
                    && !clean_parts[3].is_empty()
                {
                    found_macos_exec = true;
                }
                #[allow(unused_variables)]
                let mode = entry.header().mode().unwrap_or(0o644) & 0o777;
                let mut out_file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&dest_path)
                    .map_err(|e| format!("Create app file '{}': {e}", dest_path.display()))?;
                if let Err(e) = copy_bounded_entry(
                    &mut entry,
                    &mut out_file,
                    &mut total_uncompressed,
                    max_uncompressed_bytes,
                    &raw_str,
                ) {
                    drop(out_file);
                    let _ = fs::remove_file(&dest_path);
                    return Err(e);
                }
                out_file
                    .sync_all()
                    .map_err(|e| format!("Flush app file '{raw_str}': {e}"))?;
                drop(out_file);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&dest_path, fs::Permissions::from_mode(mode))
                        .map_err(|e| format!("Chmod app file '{raw_str}': {e}"))?;
                }
            }
            EntryType::Symlink => {
                let link_target = entry
                    .link_name()
                    .map_err(|e| format!("Read symlink target for '{raw_str}': {e}"))?
                    .ok_or_else(|| format!("Symlink '{raw_str}' missing link target"))?
                    .into_owned();
                let target_str = link_target.to_string_lossy();
                if has_control_chars(&target_str) || link_target.is_absolute() {
                    return Err(format!(
                        "Refusing absolute or malformed symlink target '{target_str}' in app archive"
                    ));
                }
                // Static logical check before deferring.
                let mut depth_stack = clean_parts[..clean_parts.len() - 1].to_vec();
                for comp in link_target.components() {
                    match comp {
                        Component::CurDir => {}
                        Component::ParentDir => {
                            if depth_stack.len() <= 1 {
                                return Err(format!(
                                    "Refusing symlink escape '{raw_str}' -> '{target_str}'"
                                ));
                            }
                            depth_stack.pop();
                        }
                        Component::Normal(seg) => {
                            depth_stack.push(seg.to_string_lossy().into_owned());
                        }
                        Component::RootDir | Component::Prefix(_) => {
                            return Err(format!(
                                "Refusing absolute symlink '{raw_str}' -> '{target_str}'"
                            ));
                        }
                    }
                }
                if depth_stack.first().map(String::as_str) != Some("Hydra.app") {
                    return Err(format!(
                        "Refusing symlink outside app bundle '{raw_str}' -> '{target_str}'"
                    ));
                }
                pending_symlinks.push((rel_path, dest_path, link_target));
            }
            other => {
                return Err(format!(
                    "Refusing forbidden tar entry type {other:?} for '{raw_str}'"
                ));
            }
        }
    }

    if !found_macos_exec {
        return Err(
            "Invalid macOS app archive: missing executable under 'Hydra.app/Contents/MacOS/'"
                .to_string(),
        );
    }

    let bundle_dir = extract_dir.join("Hydra.app");
    let bundle_meta = fs::symlink_metadata(&bundle_dir)
        .map_err(|e| format!("Inspect extracted app bundle: {e}"))?;
    if bundle_meta.file_type().is_symlink() || !bundle_meta.is_dir() {
        return Err("Extracted 'Hydra.app' is not a regular directory".to_string());
    }
    #[cfg(unix)]
    let canon_bundle_root = fs::canonicalize(&bundle_dir)
        .map_err(|e| format!("Canonicalize extracted app bundle: {e}"))?;

    // Phase 2: create symlinks ONLY under verified real (non-symlink) parent directories
    // at non-existent destinations, then physically verify every symlink stays inside bundle.
    for (rel_path, dest_path, _link_target) in &pending_symlinks {
        if let Some(rel_parent) = rel_path.parent() {
            assert_no_symlink_components_under(extract_dir, rel_parent)?;
        }
        if fs::symlink_metadata(dest_path).is_ok() {
            return Err(format!(
                "Refusing to create symlink over existing path '{}'",
                rel_path.display()
            ));
        }
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Create symlink parent '{}': {e}", parent.display()))?;
        }
        if let Some(rel_parent) = rel_path.parent() {
            assert_no_symlink_components_under(extract_dir, rel_parent)?;
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(_link_target, dest_path)
                .map_err(|e| format!("Create symlink '{}': {e}", dest_path.display()))?;
        }
    }

    // Also verify NO Phase-1 regular/dir file collided under any symlink path, and verify every
    // symlink target (including chained symlinks) stays physically inside `canon_bundle_root`.
    #[cfg(unix)]
    for (_, dest_path, _) in &pending_symlinks {
        verify_symlink_stays_inside_bundle(&canon_bundle_root, dest_path)?;
    }

    Ok(bundle_dir)
}
