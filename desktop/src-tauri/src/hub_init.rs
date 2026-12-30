//! Zero-terminal graphical Hub initialization (Plan A, strictly satisfying `#1053 [H-INIT-1..6]`).
//!
//! Contract (frozen with Go `cmd/hub` PR-2):
//! - Command: `<bundled hydra-hub> init --db <validated_db_path> --stdin-json`
//! - stdin JSON (`<= 8 KiB`, EOF immediately after write):
//!   `{"password":"...","vault_passphrase":"..."}`
//! - stdout JSON (exit 0 only, NEVER written to any log file):
//!   `{"totp_secret":"...","otpauth_uri":"otpauth://totp/...","owner_fingerprint":"ed25519:...","recovery_codes":["..."]}`

use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::config::ensure_private_config_dir;
use crate::process_manager::{resolve_bundled_sidecar, ManagedRole};
use crate::security::{
    assert_not_reparse_or_symlink, hydra_home_dir, is_reparse_or_symlink, sanitized_command,
    ZeroizeSecretGuard,
};

use crate::win_api::{validate_windows_local_abs_path, validate_windows_path_segment};

pub const MIN_SECRET_BYTES: usize = 8;
pub const MAX_SECRET_BYTES: usize = 1024;
pub const MAX_STDIN_JSON_BYTES: usize = 8 * 1024;
pub const MAX_STDOUT_JSON_BYTES: usize = 64 * 1024;
pub const MAX_STDERR_BYTES: usize = 8 * 1024;
pub const HUB_INIT_TIMEOUT_SECS: u64 = 30;

static HUB_INIT_LOCK: Mutex<()> = Mutex::new(());

/// RAII byte-buffer zeroizer ensuring sensitive stdout/stderr pipes are wiped even on timeout/error.
struct ZeroizeBytesGuard(Vec<u8>);

impl Drop for ZeroizeBytesGuard {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

/// Public IPC request for Plan A Hub initialization (`[H-INIT-2]`):
/// intentionally omits any `db_path` field so WebView callers can NEVER steer `ensure_private_config_dir`
/// or Protected DACL writes onto arbitrary host directories.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HubInitRequest {
    pub password: String,
    pub vault_passphrase: String,
}

/// Returned ONCE to the main window modal; NEVER cached or persisted in Rust.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HubInitResponse {
    pub totp_secret: String,
    pub otpauth_uri: String,
    pub owner_fingerprint: String,
    pub recovery_codes: Vec<String>,
}

/// Validates password and vault passphrase strictly per `[H-INIT-5]`:
/// byte length `8..=1024`, non-whitespace, zero NUL bytes.
pub fn validate_hub_init_credentials(
    password: &str,
    vault_passphrase: &str,
) -> Result<(), String> {
    for (label, val) in [
        ("Owner password", password),
        ("Vault passphrase", vault_passphrase),
    ] {
        let len = val.len();
        if !(MIN_SECRET_BYTES..=MAX_SECRET_BYTES).contains(&len) {
            return Err(format!(
                "{label} must be between {MIN_SECRET_BYTES} and {MAX_SECRET_BYTES} bytes"
            ));
        }
        if val.trim().is_empty() {
            return Err(format!("{label} must not be blank whitespace"));
        }
        if val.bytes().any(|b| b == 0) {
            return Err(format!("{label} must not contain NUL bytes"));
        }
    }
    Ok(())
}

/// Validates `db_path` for fresh Hub initialization (`[H-INIT-2]`, `[W-FS-1]`, `[W-FS-3]`):
/// refuses symlinks, NTFS Reparse Points (including SQLite `-wal`/`-shm`/`-journal` sidecars),
/// UNC/device paths, ADS `:`, reserved Windows device names, trailing dots/spaces, `..`, and
/// any already-initialized DB.
pub fn validate_fresh_hub_db_path(
    hydra_dir: &Path,
    custom: Option<&str>,
) -> Result<PathBuf, String> {
    ensure_private_config_dir(hydra_dir)?;

    let db_path = match custom.filter(|s| !s.trim().is_empty()) {
        Some(raw) => {
            if raw.bytes().any(|b| b < 0x20 || b == 0x7f) || raw.starts_with('-') {
                return Err("Invalid characters in db_path".to_string());
            }
            let clean = raw;
            if clean.starts_with("\\\\")
                || clean.starts_with("//")
                || clean.starts_with("\\/")
                || clean.starts_with("/\\")
                || clean.starts_with("\\??\\")
                || clean.starts_with("/??/")
            {
                return Err("Refusing UNC or device namespace db_path".to_string());
            }
            let bytes = clean.as_bytes();
            let looks_like_win_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
            if cfg!(windows) || looks_like_win_drive {
                let norm = validate_windows_local_abs_path(clean)?;
                PathBuf::from(norm)
            } else {
                let p = PathBuf::from(clean);
                if !p.is_absolute() {
                    return Err("db_path must be an absolute path".to_string());
                }
                if p.components().any(|c| matches!(c, Component::ParentDir)) {
                    return Err("db_path must not contain '..' path traversal".to_string());
                }
                for seg in clean.split(['/', '\\']).filter(|s| !s.is_empty()) {
                    validate_windows_path_segment(seg)?;
                }
                p
            }
        }
        None => hydra_dir.join("hub.db"),
    };

    if let Some(parent) = db_path.parent() {
        ensure_private_config_dir(parent)?;
    }

    if let Ok(meta) = fs::symlink_metadata(&db_path) {
        if is_reparse_or_symlink(&meta) {
            return Err("Refusing symlink or reparse Hub database path".to_string());
        }
        if meta.is_dir() {
            return Err("Hub database path must not be a directory".to_string());
        }
        if meta.len() > 0 {
            return Err(
                "Hub database is already initialized; refusing to overwrite existing owner credentials"
                    .to_string(),
            );
        }
    }

    // Reject pre-planted SQLite WAL/SHM/journal symlinks or NTFS reparse points (`[W-FS-3]`).
    let base_os = db_path.to_string_lossy();
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = PathBuf::from(format!("{base_os}{suffix}"));
        if let Ok(meta) = fs::symlink_metadata(&sidecar) {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "Refusing symlink or reparse SQLite sidecar '{}'",
                    sidecar.display()
                ));
            }
        }
    }

    Ok(db_path)
}

#[derive(Serialize)]
struct StdinInitPayload<'a> {
    password: &'a str,
    vault_passphrase: &'a str,
}

/// Executes `<hub_bin> init --db <db_path> --stdin-json` over a private anonymous stdin pipe,
/// capturing stdout/stderr strictly in RAM (NEVER logged to disk) and zeroizing all secret buffers.
pub fn run_hub_init_with_binary(
    hub_bin: &Path,
    db_path: &Path,
    password: ZeroizeSecretGuard,
    vault_passphrase: ZeroizeSecretGuard,
) -> Result<HubInitResponse, String> {
    validate_hub_init_credentials(password.as_str(), vault_passphrase.as_str())?;

    let payload = ZeroizeSecretGuard(
        serde_json::to_string(&StdinInitPayload {
            password: password.as_str(),
            vault_passphrase: vault_passphrase.as_str(),
        })
        .map_err(|_| "Failed to serialize Hub initialization payload".to_string())?,
    );
    if payload.0.len() > MAX_STDIN_JSON_BYTES {
        return Err("Hub initialization payload exceeds 8 KiB safety cap".to_string());
    }

    // Drop plaintext credentials immediately once serialized into bounded payload guard.
    drop(password);
    drop(vault_passphrase);

    #[cfg(windows)]
    let job = crate::win_api::WinJobObject::new_kill_on_close()
        .map_err(|e| format!("Failed to create Win32 Job Object for Hub initializer: {e}"))?;

    let mut child = sanitized_command(hub_bin)
        .args([
            "init",
            "--db",
            &db_path.to_string_lossy(),
            "--stdin-json",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start Hub initializer: {e}"))?;

    #[cfg(windows)]
    if let Err(e) = job.assign_child(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "Failed to bind Hub initializer to Win32 Job Object: {e}"
        ));
    }

    if let Some(mut stdin) = child.stdin.take() {
        let write_res = stdin
            .write_all(payload.0.as_bytes())
            .and_then(|()| stdin.flush());
        drop(stdin); // Immediately close stdin to send EOF.
        drop(payload); // Immediately zeroize stdin JSON buffer.
        if let Err(e) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Failed to write credentials to Hub initializer pipe: {e}"));
        }
    } else {
        drop(payload);
        let _ = child.kill();
        let _ = child.wait();
        return Err("Hub initializer stdin pipe unavailable".to_string());
    }

    // Drain stdout and stderr concurrently with strict size bounds & RAII zeroize guards.
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || -> Result<ZeroizeBytesGuard, String> {
        let mut buf = ZeroizeBytesGuard(Vec::new());
        if let Some(pipe) = stdout_pipe {
            pipe.take((MAX_STDOUT_JSON_BYTES + 1) as u64)
                .read_to_end(&mut buf.0)
                .map_err(|e| format!("Read Hub initializer stdout: {e}"))?;
            if buf.0.len() > MAX_STDOUT_JSON_BYTES {
                return Err("Hub initializer stdout exceeded 64 KiB safety limit".to_string());
            }
        }
        Ok(buf)
    });

    let err_handle = std::thread::spawn(move || -> ZeroizeBytesGuard {
        let mut buf = ZeroizeBytesGuard(Vec::new());
        if let Some(pipe) = stderr_pipe {
            let _ = pipe
                .take(MAX_STDERR_BYTES as u64)
                .read_to_end(&mut buf.0);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(HUB_INIT_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    // Join reader threads so ZeroizeBytesGuard wipes any partial stdout/stderr buffers.
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err("Hub initialization timed out after 30 seconds".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!("Wait for Hub initializer failed: {e}"));
            }
        }
    };

    let stdout_bytes = out_handle
        .join()
        .map_err(|_| "Hub initializer stdout reader panicked".to_string())??;
    let stderr_bytes = err_handle
        .join()
        .unwrap_or_else(|_| ZeroizeBytesGuard(Vec::new()));

    let stdout_guard = ZeroizeSecretGuard(String::from_utf8_lossy(&stdout_bytes.0).into_owned());
    let stderr_guard = ZeroizeSecretGuard(String::from_utf8_lossy(&stderr_bytes.0).into_owned());
    drop(stdout_bytes);
    drop(stderr_bytes);

    if !status.success() {
        // Never echo passwords or raw stdout on error; return concise UTF-8-safe sanitized stderr summary.
        let err_line = stderr_guard
            .as_str()
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("Hub initialization failed");
        let redacted = crate::enroll_parse::redact_secrets_in_text(err_line, &[]);
        let sanitized: String = if redacted.chars().count() > 240 {
            format!("{}...", redacted.chars().take(240).collect::<String>())
        } else {
            redacted
        };
        return Err(sanitized);
    }

    let parsed: HubInitResponse = serde_json::from_str(stdout_guard.as_str().trim())
        .map_err(|_| "Hub initializer returned malformed JSON output".to_string())?;
    drop(stdout_guard);
    drop(stderr_guard);

    if parsed.totp_secret.trim().is_empty()
        || !parsed.otpauth_uri.trim().starts_with("otpauth://totp/")
        || parsed.owner_fingerprint.trim().is_empty()
        || parsed.recovery_codes.is_empty()
    {
        return Err("Hub initializer returned incomplete initialization data".to_string());
    }

    #[cfg(windows)]
    {
        crate::win_api::apply_protected_dacl(db_path, false)?;
    }

    Ok(parsed)
}

/// Resolves a verified local Hydra binary (`hub` or `agent-server`) for security-sensitive
/// local operations (`hub init`, `hub pair-local`, `agent-server enroll`):
/// - Windows: strictly bundled sidecar alongside `current_exe()` (`[W-SIDECAR-1]`).
/// - macOS/Linux: prefers bundled sidecar alongside `current_exe()`, falling back ONLY to a
///   verified non-symlink executable under `<hydra_dir>/bin/{hub,agent-server}`.
///
/// NEVER falls back to arbitrary `PATH` entries (`[LM-BUNDLE-2]`).
pub fn resolve_verified_hydra_binary_in(
    hydra_dir: &Path,
    role: ManagedRole,
    bundled_dir_override: Option<&Path>,
    is_windows: bool,
) -> Result<PathBuf, String> {
    let bundled_res = match bundled_dir_override {
        Some(dir) => crate::process_manager::resolve_bundled_sidecar_in_dir(dir, role, is_windows),
        None => resolve_bundled_sidecar(role),
    };
    if let Ok(path) = bundled_res {
        return Ok(path);
    }

    if is_windows {
        return Err(format!(
            "Bundled sidecar '{}' not found alongside Hydra Companion executable",
            role.sidecar_filename(true)
        ));
    }

    let hydra_meta = assert_not_reparse_or_symlink(hydra_dir)?;
    if !hydra_meta.is_dir() {
        return Err(format!(
            "Hydra directory '{}' is not a regular directory",
            hydra_dir.display()
        ));
    }
    let bin_dir = hydra_dir.join("bin");
    let bin_dir_meta = assert_not_reparse_or_symlink(&bin_dir).map_err(|_| {
        format!(
            "Neither bundled {} nor verified '{}' was found",
            role.sidecar_filename(false),
            bin_dir.display()
        )
    })?;
    if !bin_dir_meta.is_dir() {
        return Err(format!(
            "Hydra bin directory '{}' is not a regular directory",
            bin_dir.display()
        ));
    }
    let bin_name = match role {
        ManagedRole::Hub | ManagedRole::DesktopGateway => "hub",
        ManagedRole::Agent | ManagedRole::DesktopAgent => "agent-server",
    };
    let candidate = bin_dir.join(bin_name);
    let meta = assert_not_reparse_or_symlink(&candidate).map_err(|_| {
        format!(
            "Hydra binary '{bin_name}' not found or invalid in bundled app or '{}'",
            bin_dir.display()
        )
    })?;
    if !meta.is_file() {
        return Err(format!(
            "Hydra binary '{}' is not a regular file",
            candidate.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "Hydra binary '{}' is not executable",
                candidate.display()
            ));
        }
    }
    Ok(candidate)
}

pub fn resolve_verified_hydra_binary(hydra_dir: &Path, role: ManagedRole) -> Result<PathBuf, String> {
    resolve_verified_hydra_binary_in(hydra_dir, role, None, cfg!(windows))
}

/// Production entry point guarded by single-instance mutex (`[H-INIT-2]`), fixed `~/.hydra/hub.db`,
/// and verified Hub binary (bundled sidecar first, then verified non-symlink `~/.hydra/bin/hub` on Unix;
/// Windows strictly bundled sidecar only; NEVER arbitrary `PATH`).
pub fn initialize_embedded_hub_once(mut req: HubInitRequest) -> Result<HubInitResponse, String> {
    let pw = ZeroizeSecretGuard(std::mem::take(&mut req.password));
    let vault = ZeroizeSecretGuard(std::mem::take(&mut req.vault_passphrase));

    let _lock = HUB_INIT_LOCK
        .try_lock()
        .map_err(|_| "Hub initialization is already in progress".to_string())?;

    validate_hub_init_credentials(pw.as_str(), vault.as_str())?;
    let hydra_dir = hydra_home_dir()?;
    // Strictly lock production IPC to `<hydra_dir>/hub.db` (NEVER accept arbitrary WebView db_path).
    let db_path = validate_fresh_hub_db_path(&hydra_dir, None)?;
    let hub_bin = resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Hub)?;

    run_hub_init_with_binary(&hub_bin, &db_path, pw, vault)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_validate_hub_init_credentials_boundaries() {
        assert!(validate_hub_init_credentials("12345678", "abcdefgh").is_ok());
        assert!(validate_hub_init_credentials(&"a".repeat(1024), &"b".repeat(1024)).is_ok());

        // Too short (< 8 bytes)
        assert!(validate_hub_init_credentials("1234567", "abcdefgh").is_err());
        assert!(validate_hub_init_credentials("12345678", "1234567").is_err());
        // Too long (> 1024 bytes)
        assert!(validate_hub_init_credentials(&"a".repeat(1025), "abcdefgh").is_err());
        // Blank whitespace
        assert!(validate_hub_init_credentials("        ", "abcdefgh").is_err());
        // NUL byte
        assert!(validate_hub_init_credentials("abcd\0efgh", "abcdefgh").is_err());
    }

    #[test]
    fn test_validate_fresh_hub_db_path_rejects_existing_symlink_and_traversal() {
        let dir = temp_dir("hydra-hub-init-db");
        let hydra_dir = dir.join(".hydra");

        // Fresh default path succeeds.
        let p = validate_fresh_hub_db_path(&hydra_dir, None).unwrap();
        assert_eq!(p, hydra_dir.join("hub.db"));

        // Existing non-empty hub.db MUST fail closed ([H-INIT-2]).
        fs::write(&p, b"sqlite-existing").unwrap();
        assert!(validate_fresh_hub_db_path(&hydra_dir, None)
            .unwrap_err()
            .contains("already initialized"));

        // Traversal, UNC, NTFS ADS, reserved device names, and trailing dots/spaces rejected ([W-FS-1]).
        for bad in [
            "/tmp/a/../hub.db",
            "\\\\server\\share\\hub.db",
            "\\/server\\share\\hub.db",
            "C:\\Users\\alice\\hub.db:evil",
            "C:\\Users\\alice\\CON.db",
            "C:\\Users\\alice\\hub.db.",
            "C:\\Users\\alice\\hub.db ",
        ] {
            assert!(
                validate_fresh_hub_db_path(&hydra_dir, Some(bad)).is_err(),
                "expected rejection for '{bad}'"
            );
        }

        // Public IPC HubInitRequest MUST reject unknown `db_path` field ([H-INIT-2]).
        let injected = r#"{"password":"owner-pass-1234","vault_passphrase":"vault-pass-5678","db_path":"C:\\Windows\\System32\\hub.db"}"#;
        assert!(serde_json::from_str::<HubInitRequest>(injected).is_err());

        // Symlink on hub.db AND pre-planted SQLite `-wal` sidecar symlink rejected ([W-FS-3]).
        #[cfg(unix)]
        {
            let real = dir.join("real.db");
            fs::write(&real, b"").unwrap();
            let sym = hydra_dir.join("sym.db");
            std::os::unix::fs::symlink(&real, &sym).unwrap();
            assert!(
                validate_fresh_hub_db_path(&hydra_dir, Some(&sym.to_string_lossy())).is_err()
            );

            let wal_dir = dir.join("wal-test");
            let fresh_db = wal_dir.join("hub.db");
            fs::create_dir_all(&wal_dir).unwrap();
            let wal_sym = wal_dir.join("hub.db-wal");
            std::os::unix::fs::symlink(&real, &wal_sym).unwrap();
            assert!(validate_fresh_hub_db_path(&wal_dir, None)
                .unwrap_err()
                .contains("SQLite sidecar"));
            assert!(!fresh_db.exists());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_run_hub_init_with_mock_binary_stdin_pipe_and_zero_log_output() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("hydra-hub-init-mock");
        let hydra_dir = dir.join(".hydra");
        fs::create_dir_all(&hydra_dir).unwrap();
        let db_path = hydra_dir.join("hub.db");
        let mock_bin = dir.join("hydra-hub");

        let script = r#"#!/bin/sh
if [ "$1" != "init" ] || [ "$2" != "--db" ] || [ "$4" != "--stdin-json" ]; then
  echo "unexpected args" >&2
  exit 2
fi
STDIN_DATA=$(cat)
case "$STDIN_DATA" in
  *'"password":"owner-pass-1234"'*'"vault_passphrase":"vault-pass-5678"'*)
    printf 'sqlite-init' > "$3"
    printf '{"totp_secret":"JBSWY3DPEHPK3PXP","otpauth_uri":"otpauth://totp/Hydra:owner?secret=JBSWY3DPEHPK3PXP&issuer=Hydra","owner_fingerprint":"ed25519:deadbeef01234567","recovery_codes":["CODE-1111","CODE-2222","CODE-3333","CODE-4444","CODE-5555","CODE-6666","CODE-7777","CODE-8888"]}\n'
    exit 0
    ;;
  *)
    echo "missing stdin credentials" >&2
    exit 1
    ;;
esac
"#;
        fs::write(&mock_bin, script).unwrap();
        fs::set_permissions(&mock_bin, fs::Permissions::from_mode(0o700)).unwrap();

        let resp = run_hub_init_with_binary(
            &mock_bin,
            &db_path,
            ZeroizeSecretGuard("owner-pass-1234".to_string()),
            ZeroizeSecretGuard("vault-pass-5678".to_string()),
        )
        .unwrap();

        assert_eq!(resp.totp_secret, "JBSWY3DPEHPK3PXP");
        assert!(resp.otpauth_uri.starts_with("otpauth://totp/"));
        assert_eq!(resp.owner_fingerprint, "ed25519:deadbeef01234567");
        assert_eq!(resp.recovery_codes.len(), 8);
        assert!(!hydra_dir.join("logs/hub.log").exists());

        // Second attempt on now-initialized DB fails closed!
        assert!(validate_fresh_hub_db_path(&hydra_dir, None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_resolve_verified_hydra_binary_prefers_bundled_then_private_bin_rejects_symlinks() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("hydra-bin-resolve");
        let bundled_dir = dir.join("bundled");
        let hydra_dir = dir.join(".hydra");
        let hydra_bin_dir = hydra_dir.join("bin");
        fs::create_dir_all(&bundled_dir).unwrap();
        fs::create_dir_all(&hydra_bin_dir).unwrap();

        let staged_hub = hydra_bin_dir.join("hub");
        fs::write(&staged_hub, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&staged_hub, fs::Permissions::from_mode(0o755)).unwrap();

        // Without bundled sidecar, Unix falls back to verified ~/.hydra/bin/hub.
        let resolved = resolve_verified_hydra_binary_in(
            &hydra_dir,
            ManagedRole::Hub,
            Some(&bundled_dir),
            false,
        )
        .unwrap();
        assert_eq!(resolved, staged_hub);

        // Windows NEVER falls back to ~/.hydra/bin/hub.
        assert!(resolve_verified_hydra_binary_in(
            &hydra_dir,
            ManagedRole::Hub,
            Some(&bundled_dir),
            true,
        )
        .is_err());

        // When bundled sidecar exists and is executable, it takes priority over ~/.hydra/bin/hub.
        let bundled_hub = bundled_dir.join("hydra-hub");
        fs::write(&bundled_hub, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&bundled_hub, fs::Permissions::from_mode(0o755)).unwrap();
        let resolved_bundled = resolve_verified_hydra_binary_in(
            &hydra_dir,
            ManagedRole::Hub,
            Some(&bundled_dir),
            false,
        )
        .unwrap();
        assert_eq!(resolved_bundled, bundled_hub);

        // Symlinked ~/.hydra/bin/hub MUST be rejected.
        let _ = fs::remove_file(&bundled_hub);
        let _ = fs::remove_file(&staged_hub);
        let real = dir.join("evil-hub");
        fs::write(&real, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&real, &staged_hub).unwrap();
        assert!(resolve_verified_hydra_binary_in(
            &hydra_dir,
            ManagedRole::Hub,
            Some(&bundled_dir),
            false,
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
