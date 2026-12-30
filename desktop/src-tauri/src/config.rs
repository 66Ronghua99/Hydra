use std::fs;
use std::path::Path;

use crate::security::is_reparse_or_symlink;

/// Ensures the directory exists as a non-symlink/non-reparse directory with private permissions
/// (`0700` on Unix, Protected DACL on Windows).
pub fn ensure_private_config_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing symlink or reparse config directory '{}'",
                dir.display()
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "Config directory '{}' is not a directory",
                dir.display()
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = meta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                    .map_err(|e| format!("Failed to tighten config dir permissions to 0700: {e}"))?;
            }
        }
        #[cfg(windows)]
        {
            crate::win_api::apply_protected_dacl(dir, true)?;
        }
        return Ok(());
    }

    fs::create_dir_all(dir).map_err(|e| format!("Create config dir '{}': {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Chmod config dir '{}' to 0700: {e}", dir.display()))?;
    }
    #[cfg(windows)]
    {
        crate::win_api::apply_protected_dacl(dir, true)?;
    }
    Ok(())
}

pub(crate) fn rename_with_windows_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut last_err = None;
        for attempt in 0..3 {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && attempt < 2 => {
                    last_err = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(30));
                }
                Err(e) => return Err(e),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "rename retry exhausted",
            )
        }))
    }
    #[cfg(not(windows))]
    {
        fs::rename(src, dst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn test_ensure_private_config_dir_enforces_mode_and_rejects_symlinks() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("hydra-cfgdir-{}-{stamp}", std::process::id()));
        let target = root.join("private");
        ensure_private_config_dir(&target).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);

            let link = root.join("link");
            symlink(&target, &link).unwrap();
            assert!(ensure_private_config_dir(&link).is_err());
        }

        let _ = fs::remove_dir_all(&root);
    }
}
