//! CSPRNG bearer token generation and atomic `0600` persistence/cleanup for
//! `<hydra_dir>/desktop/desktop-control.json`.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::config::{ensure_private_config_dir, rename_with_windows_retry};
use crate::security::{is_reparse_or_symlink, ZeroizeSecretGuard};
use crate::win_api::open_private_create_new_file;

use super::DESKTOP_CONTROL_FILE_NAME;

const MAX_CONTROL_FILE_BYTES: u64 = 4096;

pub(super) static CONTROL_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Deserialize)]
struct ControlTokenRecord {
    addr: String,
    token: String,
}

pub(super) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

pub(super) fn generate_random_hex_token_32() -> Result<ZeroizeSecretGuard, String> {
    let mut raw = [0u8; 32];
    fill_os_random(&mut raw)?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in &raw {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    for b in &mut raw {
        // SAFETY: volatile zeroization of stack CSPRNG bytes.
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(Ordering::SeqCst);
    Ok(ZeroizeSecretGuard(out))
}

#[cfg(unix)]
fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    let mut f = File::open("/dev/urandom")
        .map_err(|e| format!("Open /dev/urandom for control token: {e}"))?;
    f.read_exact(buf)
        .map_err(|e| format!("Read /dev/urandom for control token: {e}"))
}

#[cfg(windows)]
fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut std::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let len = u32::try_from(buf.len()).map_err(|_| "Random buffer too large".to_string())?;
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(format!("BCryptGenRandom failed with NTSTATUS 0x{status:08x}"));
    }
    Ok(())
}

pub(super) fn write_control_token_file_atomic(
    path: &Path,
    addr: &str,
    token: &str,
) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Control token file '{}' missing parent dir", path.display()))?;
    ensure_private_config_dir(parent)?;
    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err(format!(
                "Refusing to overwrite symlink or non-regular control file '{}'",
                path.display()
            ));
        }
    }

    let rec = ControlTokenRecord {
        addr: addr.to_string(),
        token: token.to_string(),
    };
    let mut payload = serde_json::to_vec(&rec)
        .map_err(|e| format!("Serialize desktop control token file: {e}"))?;
    payload.push(b'\n');

    let seq = CONTROL_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".{DESKTOP_CONTROL_FILE_NAME}.tmp.{}.{seq}",
        std::process::id()
    ));
    let write_res = (|| -> Result<(), String> {
        let mut f = open_private_create_new_file(&tmp_path)
            .map_err(|e| format!("Create temp control file '{}': {e}", tmp_path.display()))?;
        f.write_all(&payload)
            .map_err(|e| format!("Write temp control file: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Sync temp control file: {e}"))?;
        drop(f);
        rename_with_windows_retry(&tmp_path, path)
            .map_err(|e| format!("Atomically install '{}': {e}", path.display()))?;
        Ok(())
    })();

    payload.fill(0);
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

pub(super) fn remove_control_token_file_if_owned(
    path: &Path,
    expected_addr: &str,
    expected_token: &str,
) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if is_reparse_or_symlink(&meta)
        || !meta.is_file()
        || meta.len() == 0
        || meta.len() > MAX_CONTROL_FILE_BYTES
    {
        return;
    }
    let Ok(f) = File::open(path) else {
        return;
    };
    let Ok(open_meta) = f.metadata() else {
        return;
    };
    if !open_meta.is_file() || open_meta.len() == 0 || open_meta.len() > MAX_CONTROL_FILE_BYTES {
        return;
    }
    let mut raw = Vec::new();
    let read_ok = f
        .take(MAX_CONTROL_FILE_BYTES + 1)
        .read_to_end(&mut raw)
        .is_ok()
        && !raw.is_empty()
        && (raw.len() as u64) <= MAX_CONTROL_FILE_BYTES;
    if !read_ok {
        raw.fill(0);
        return;
    }
    let parsed: Result<ControlTokenRecord, _> = serde_json::from_slice(&raw);
    raw.fill(0);
    let Ok(rec) = parsed else {
        return;
    };
    let token_guard = ZeroizeSecretGuard(rec.token);
    if constant_time_eq(rec.addr.trim().as_bytes(), expected_addr.as_bytes())
        && constant_time_eq(
            token_guard.as_str().trim().as_bytes(),
            expected_token.as_bytes(),
        )
    {
        let _ = fs::remove_file(path);
    }
}
