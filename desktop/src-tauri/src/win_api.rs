//! Windows-native Win32 security and OS integration primitives (`[W-FS-1..3]`, `[W-ACL-1]`,
//! `[W-PROC-1]`, `[W-SIDECAR-1]`, `[W-SBX-1]`).
//!
//! Uses direct FFI bindings to Windows KnownDLLs (`kernel32`, `advapi32`, `shell32`, `ole32`)
//! with Handle-based `SetSecurityInfo` (matching Go `internal/fssec/acl_windows.go`) so ACL
//! updates are immune to symlink/Junction TOCTOU races.

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};

const RESERVED_WINDOWS_DEVICES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Builds a Protected DACL SDDL string granting Full Access (`FA`) strictly to the current
/// user SID and `SYSTEM` (`SY`), with `D:P` disabling inherited permissions (`[W-ACL-1]`).
/// Enforces strict numeric SID syntax: `S-1-<digits>(-<digits>)+`.
pub fn build_protected_dacl_sddl(user_sid: &str, is_dir: bool) -> Result<String, String> {
    let sid = user_sid.trim();
    let parts: Vec<&str> = sid.split('-').collect();
    let valid = parts.len() >= 4
        && parts[0] == "S"
        && parts[1] == "1"
        && parts[2..]
            .iter()
            .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()));
    if !valid {
        return Err(format!("Invalid Windows SID format '{sid}'"));
    }
    if is_dir {
        Ok(format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)"))
    } else {
        Ok(format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)"))
    }
}

/// Validates a Windows path segment against `[W-FS-1]` hazards: control chars, ADS `:`,
/// trailing dots/spaces, and Windows reserved device names (`CON`, `NUL`, `COM1..9`, etc.).
pub fn validate_windows_path_segment(seg: &str) -> Result<(), String> {
    if seg.is_empty() {
        return Ok(());
    }
    if seg == ".." || seg == "." {
        return Err(format!("Refusing traversal segment '{seg}'"));
    }
    if seg.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Path segment contains control characters".to_string());
    }
    if seg.contains(':') {
        return Err(format!("Refusing NTFS ADS colon in segment '{seg}'"));
    }
    if seg.ends_with('.') || seg.ends_with(' ') {
        return Err(format!(
            "Refusing Windows trailing dot/space segment '{seg}'"
        ));
    }
    let stem = seg.split('.').next().unwrap_or(seg).trim_end();
    if RESERVED_WINDOWS_DEVICES
        .iter()
        .any(|d| d.eq_ignore_ascii_case(stem))
    {
        return Err(format!("Refusing Windows reserved device name '{seg}'"));
    }
    Ok(())
}

/// Pure zero-syscall validator for Windows local absolute paths from environment variables
/// (`SystemRoot`, `ProgramFiles`, `PATH`, `LOCALAPPDATA`, etc., `[W-FS-1]`, `[W-PROC-1]`, `[W-TS-1]`):
/// - Strips balanced outer double quotes (`"C:\Program Files\..."`)
/// - Rejects UNC/namespace prefixes (`\\`, `//`, `\/`, `/\`, `\??\`) and control characters
/// - Requires explicit `^[A-Za-z]:[\\/]` local drive root
/// - Rejects `..`, ADS `:`, trailing dots/spaces, and Windows reserved device names
pub fn validate_windows_local_abs_path(raw: &str) -> Result<String, String> {
    let mut s = raw;
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s = &s[1..s.len() - 1];
    }
    if s.trim().is_empty() {
        return Err("Empty Windows path".to_string());
    }
    if s.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Windows path contains control characters".to_string());
    }
    if s.starts_with("\\\\")
        || s.starts_with("//")
        || s.starts_with("\\/")
        || s.starts_with("/\\")
        || s.starts_with("\\??\\")
    {
        return Err(format!("Refusing UNC or NT namespace path '{s}'"));
    }
    let bytes = s.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return Err(format!(
            "Expected local Windows drive path (e.g. C:\\...), got '{s}'"
        ));
    }
    let rest = &s[3..];
    for seg in rest.split(['\\', '/']) {
        if seg.is_empty() {
            continue;
        }
        validate_windows_path_segment(seg)?;
    }
    Ok(s.replace('/', "\\"))
}

/// Hardens the DLL search path on Windows (`[W-SIDECAR-1]`): locks dynamic DLL resolution to
/// `%SystemRoot%\System32` and the application directory (removing CWD from the search order).
/// No-op on non-Windows platforms.
pub fn harden_dll_search_path() {
    #[cfg(windows)]
    unsafe {
        // LOAD_LIBRARY_SEARCH_APPLICATION_DIR (0x200) | LOAD_LIBRARY_SEARCH_SYSTEM32 (0x800)
        const FLAGS: u32 = 0x0000_0200 | 0x0000_0800;
        let _ = ffi::SetDefaultDllDirectories(FLAGS);
    }
}

/// Windows access mask constants for Handle-based `GetFileInformationByHandle` + `SetSecurityInfo`.
#[allow(dead_code)]
const WIN_FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
#[allow(dead_code)]
const WIN_FILE_APPEND_DATA: u32 = 0x0000_0004;
#[allow(dead_code)]
const WIN_FILE_WRITE_ATTRIBUTES: u32 = 0x0000_0100;
#[allow(dead_code)]
const WIN_READ_CONTROL: u32 = 0x0002_0000;
#[allow(dead_code)]
const WIN_WRITE_DAC: u32 = 0x0004_0000;
#[allow(dead_code)]
const WIN_SYNCHRONIZE: u32 = 0x0010_0000;
#[allow(dead_code)]
const WIN_GENERIC_WRITE: u32 = 0x4000_0000;

#[allow(dead_code)]
pub(crate) const WIN_CREATE_NEW_PRIVATE_ACCESS: u32 =
    WIN_GENERIC_WRITE | WIN_FILE_READ_ATTRIBUTES | WIN_READ_CONTROL | WIN_WRITE_DAC;
#[allow(dead_code)]
pub(crate) const WIN_APPEND_PRIVATE_ACCESS: u32 = WIN_FILE_APPEND_DATA
    | WIN_FILE_READ_ATTRIBUTES
    | WIN_FILE_WRITE_ATTRIBUTES
    | WIN_SYNCHRONIZE
    | WIN_READ_CONTROL
    | WIN_WRITE_DAC;
#[allow(dead_code)]
pub(crate) const WIN_ACL_HANDLE_ACCESS: u32 =
    WIN_FILE_READ_ATTRIBUTES | WIN_READ_CONTROL | WIN_WRITE_DAC;

/// Creates a new private file (`create_new(true)`) with `0600` on Unix and
/// `GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC` on Windows so
/// `GetFileInformationByHandle` + `SetSecurityInfo` can tighten the open handle at 0 bytes
/// BEFORE any secret data is written (`[W-ACL-1]`).
pub fn open_private_create_new_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.access_mode(WIN_CREATE_NEW_PRIVATE_ACCESS);
    }
    opts.open(path)
}

/// Opens or creates an append-only private log file with `0600` on Unix and
/// `FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | SYNCHRONIZE | READ_CONTROL | WRITE_DAC`
/// on Windows so `GetFileInformationByHandle` + `SetSecurityInfo` can tighten the handle directly.
pub fn open_private_append_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.access_mode(WIN_APPEND_PRIVATE_ACCESS);
    }
    opts.open(path)
}

/// Applies a Protected DACL (`D:P`, current user SID + `SYSTEM` only) directly to an already-open
/// `File` handle via `GetFileInformationByHandle` + `SetSecurityInfo` (zero path TOCTOU, `[W-ACL-1]`).
/// No-op on non-Windows platforms.
pub fn apply_protected_dacl_to_file(file: &File) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        let handle = file.as_raw_handle();
        verify_handle_attributes(handle, false, "<open-file>")?;
        let sid = current_user_sid_string()?;
        let sddl = build_protected_dacl_sddl(&sid, false)?;
        apply_sddl_to_handle(handle, &sddl)
    }
    #[cfg(not(windows))]
    {
        let _ = file;
        Ok(())
    }
}

/// Applies a Protected DACL (`D:P`, current user SID + `SYSTEM` only) to `path` on Windows
/// using Handle-based `SetSecurityInfo` after verifying no ancestor or leaf is a symlink or NTFS
/// Reparse Point (`[W-ACL-1]`, `[W-FS-3]`). Skips host `%TEMP%` root directories to avoid mutating
/// shared system temp roots. No-op on non-Windows platforms (Unix uses `0700`/`0600`).
pub fn apply_protected_dacl(path: &Path, is_dir: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        if is_dir && is_windows_temp_root(path) {
            return Ok(());
        }
        let abs = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .map_err(|e| format!("Resolve current dir: {e}"))?
                .join(path)
        };
        let validated = validate_windows_local_abs_path(&abs.to_string_lossy())?;
        let clean = PathBuf::from(&validated);
        reject_existing_ancestor_reparse_points(&clean)?;
        let handle = open_handle_no_reparse(&clean, is_dir)?;
        let res = (|| {
            let sid = current_user_sid_string()?;
            let sddl = build_protected_dacl_sddl(&sid, is_dir)?;
            apply_sddl_to_handle(handle, &sddl)
        })();
        unsafe {
            ffi::CloseHandle(handle);
        }
        res
    }
    #[cfg(not(windows))]
    {
        let _ = (path, is_dir);
        Ok(())
    }
}

/// Sends a graceful `CTRL_BREAK_EVENT` to a Windows sidecar process group (spawned with
/// `CREATE_NEW_PROCESS_GROUP`) so Go's `signal.NotifyContext` can flush SQLite WAL checkpoints
/// before forced termination. Serialized with a process-wide mutex (`[W-SIDECAR-1]`).
#[cfg(windows)]
pub fn graceful_ctrl_break_windows(pid: u32) -> bool {
    use std::sync::Mutex;
    static CONSOLE_LOCK: Mutex<()> = Mutex::new(());
    const CTRL_BREAK_EVENT: u32 = 1;

    let _guard = CONSOLE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        if ffi::AttachConsole(pid) == 0 {
            return false;
        }
        let _ = ffi::SetConsoleCtrlHandler(None, 1);
        let sent = ffi::GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, pid) != 0;
        let _ = ffi::FreeConsole();
        let _ = ffi::SetConsoleCtrlHandler(None, 0);
        sent
    }
}

/// Queries the real Windows user profile directory via `SHGetKnownFolderPath(FOLDERID_Profile)`
/// (cannot be spoofed by mutating `USERPROFILE` / `HOME` environment variables, `[W-SBX-1]`).
#[cfg(windows)]
pub fn resolve_windows_profile_dir() -> Option<PathBuf> {
    // FOLDERID_Profile = {5E6C858F-0E22-4760-9AFE-EA3317B67173}
    const FOLDERID_PROFILE: ffi::GUID = ffi::GUID {
        data1: 0x5E6C_858F,
        data2: 0x0E22,
        data3: 0x4760,
        data4: [0x9A, 0xFE, 0xEA, 0x33, 0x17, 0xB6, 0x71, 0x73],
    };
    unsafe {
        let mut raw_ptr: *mut u16 = std::ptr::null_mut();
        let hr = ffi::SHGetKnownFolderPath(
            &FOLDERID_PROFILE,
            0,
            std::ptr::null_mut(),
            &mut raw_ptr,
        );
        if raw_ptr.is_null() {
            return None;
        }
        let s = if hr == 0 {
            wide_ptr_to_string(raw_ptr)
        } else {
            String::new()
        };
        ffi::CoTaskMemFree(raw_ptr as *const std::ffi::c_void);
        if hr != 0 || s.is_empty() {
            None
        } else {
            Some(PathBuf::from(s))
        }
    }
}

#[cfg(not(windows))]
pub fn resolve_windows_profile_dir() -> Option<PathBuf> {
    None
}

/// Detects whether this Windows machine has an internal battery via `GetSystemPowerStatus`.
#[cfg(windows)]
pub fn detect_windows_laptop() -> (bool, String) {
    let mut status = ffi::SYSTEM_POWER_STATUS::default();
    let ok = unsafe { ffi::GetSystemPowerStatus(&mut status) };
    if ok == 0 {
        return (false, String::new());
    }
    // BatteryFlag: 128 = No system battery, 255 = Unknown status.
    if status.battery_flag != 255 && (status.battery_flag & 128) == 0 {
        return (true, "Windows Battery".to_string());
    }
    (false, String::new())
}

#[cfg(not(windows))]
pub fn detect_windows_laptop() -> (bool, String) {
    (false, String::new())
}

/// Opens a pre-validated HTTPS / loopback URL in the Windows default browser via `ShellExecuteW`
/// (NEVER invokes `cmd.exe /c start`, `[W-PROC-1]`).
#[cfg(windows)]
pub fn open_url_shell_execute(validated_url: &str) -> Result<(), String> {
    let op = to_wide_nul("open");
    let target = to_wide_nul(validated_url);
    const SW_SHOWNORMAL: i32 = 1;
    let res = unsafe {
        ffi::ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if res <= 32 {
        return Err(format!("ShellExecuteW failed with code {res}"));
    }
    Ok(())
}

/// Opens a verified non-reparse directory in Windows Explorer directly (zero `cmd.exe`, `[W-PROC-1]`).
/// Validates `SystemRoot`/`WINDIR` with zero-syscall local path check BEFORE any filesystem probe (`[W-FS-1]`).
#[cfg(windows)]
pub fn open_dir_explorer(logs_dir: &Path) -> Result<String, String> {
    use crate::security::{assert_not_reparse_or_symlink, sanitized_command};
    let meta = assert_not_reparse_or_symlink(logs_dir)?;
    if !meta.is_dir() {
        return Err("Logs path is not a regular directory".to_string());
    }

    let sys_root = match std::env::var("SystemRoot").or_else(|_| std::env::var("WINDIR")) {
        Ok(raw) if !raw.trim().is_empty() => PathBuf::from(validate_windows_local_abs_path(&raw)?),
        _ => PathBuf::from(r"C:\Windows"),
    };
    let explorer = sys_root.join("explorer.exe");
    let exp_meta = assert_not_reparse_or_symlink(&explorer)?;
    if !exp_meta.is_file() {
        return Err(format!(
            "Invalid explorer executable '{}'",
            explorer.display()
        ));
    }

    let _ = sanitized_command(&explorer)
        .arg(logs_dir)
        .spawn()
        .map_err(|e| format!("Failed to launch explorer.exe: {e}"))?;
    Ok(logs_dir.to_string_lossy().into_owned())
}

/// RAII wrapper around a Win32 Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
/// Guarantees that all assigned sidecar child processes (and their sub-trees) are terminated
/// atomically by the Windows kernel if Hydra exits or crashes (`[W-SIDECAR-1]`).
#[cfg(windows)]
pub struct WinJobObject {
    handle: *mut std::ffi::c_void,
}

#[cfg(windows)]
unsafe impl Send for WinJobObject {}
#[cfg(windows)]
unsafe impl Sync for WinJobObject {}

#[cfg(windows)]
impl WinJobObject {
    pub fn new_kill_on_close() -> Result<Self, String> {
        const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
        const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

        let handle = unsafe { ffi::CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(format!(
                "CreateJobObjectW failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let mut info = ffi::JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        let ok = unsafe {
            ffi::SetInformationJobObject(
                handle,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                &info as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<ffi::JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                ffi::CloseHandle(handle);
            }
            return Err(format!("SetInformationJobObject failed: {err}"));
        }

        Ok(Self { handle })
    }

    pub fn assign_child(&self, child: &std::process::Child) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        let proc_handle = child.as_raw_handle();
        let ok = unsafe { ffi::AssignProcessToJobObject(self.handle, proc_handle) };
        if ok == 0 {
            return Err(format!(
                "AssignProcessToJobObject failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for WinJobObject {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                ffi::CloseHandle(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
fn is_windows_temp_root(path: &Path) -> bool {
    let norm = |s: &str| {
        s.trim()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    };
    let target = norm(&path.to_string_lossy());
    if target.is_empty() {
        return false;
    }
    let candidates = [
        std::env::temp_dir().to_string_lossy().into_owned(),
        std::env::var("TEMP").unwrap_or_default(),
        std::env::var("TMP").unwrap_or_default(),
    ];
    candidates.iter().any(|c| {
        let nc = norm(c);
        !nc.is_empty() && target == nc
    })
}

#[cfg(windows)]
fn reject_existing_ancestor_reparse_points(clean: &Path) -> Result<(), String> {
    use crate::security::is_reparse_or_symlink;
    let s = clean.to_string_lossy();
    let bytes = s.as_bytes();
    if bytes.len() < 3 || bytes[1] != b':' {
        return Err(format!("Non-local Windows path '{}'", clean.display()));
    }
    let mut cur = PathBuf::from(&s[..3]);
    for seg in s[3..].split('\\').filter(|part| !part.is_empty()) {
        cur.push(seg);
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "Refusing symlink or reparse point in path '{}'",
                    cur.display()
                ));
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn open_handle_no_reparse(path: &Path, expect_dir: bool) -> Result<*mut std::ffi::c_void, String> {
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    let invalid_handle = (-1isize) as *mut std::ffi::c_void;

    let wide = to_wide_nul(&path.to_string_lossy());
    let handle = unsafe {
        ffi::CreateFileW(
            wide.as_ptr(),
            WIN_ACL_HANDLE_ACCESS,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if handle.is_null() || handle == invalid_handle {
        return Err(format!(
            "CreateFileW('{}') for ACL failed: {}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    if let Err(e) = verify_handle_attributes(handle, expect_dir, &path.to_string_lossy()) {
        unsafe {
            ffi::CloseHandle(handle);
        }
        return Err(e);
    }
    Ok(handle)
}

#[cfg(windows)]
fn verify_handle_attributes(
    handle: *mut std::ffi::c_void,
    expect_dir: bool,
    label: &str,
) -> Result<(), String> {
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

    let mut info = ffi::BY_HANDLE_FILE_INFORMATION::default();
    let ok = unsafe { ffi::GetFileInformationByHandle(handle, &mut info) };
    if ok == 0 {
        return Err(format!(
            "GetFileInformationByHandle('{label}') failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    if (info.dw_file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(format!(
            "Refusing to apply ACL to reparse point or symlink '{label}'"
        ));
    }
    let actual_dir = (info.dw_file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if expect_dir && !actual_dir {
        return Err(format!("Path '{label}' is not a directory"));
    }
    if !expect_dir && actual_dir {
        return Err(format!("Refusing to restrict directory '{label}' as regular file"));
    }
    Ok(())
}

#[cfg(windows)]
fn to_wide_nul(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
unsafe fn wide_ptr_to_string(ptr: *const u16) -> String {
    let mut len = 0usize;
    while *ptr.add(len) != 0 {
        len += 1;
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    String::from_utf16_lossy(slice)
}

#[cfg(windows)]
fn current_user_sid_string() -> Result<String, String> {
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER_CLASS: u32 = 1;

    unsafe {
        let mut token: *mut std::ffi::c_void = std::ptr::null_mut();
        if ffi::OpenProcessToken(ffi::GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(format!(
                "OpenProcessToken failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let mut needed: u32 = 0;
        let _ = ffi::GetTokenInformation(
            token,
            TOKEN_USER_CLASS,
            std::ptr::null_mut(),
            0,
            &mut needed,
        );
        if needed == 0 {
            let err = std::io::Error::last_os_error();
            ffi::CloseHandle(token);
            return Err(format!("GetTokenInformation size query failed: {err}"));
        }

        let mut buf = vec![0u8; needed as usize];
        let ok = ffi::GetTokenInformation(
            token,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr() as *mut std::ffi::c_void,
            needed,
            &mut needed,
        );
        ffi::CloseHandle(token);
        if ok == 0 {
            return Err(format!(
                "GetTokenInformation failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        // First field of TOKEN_USER is SID_AND_ATTRIBUTES { Sid: *mut c_void, Attributes: u32 }.
        if buf.len() < std::mem::size_of::<*mut std::ffi::c_void>() {
            return Err("GetTokenInformation returned truncated TOKEN_USER buffer".to_string());
        }
        let sid_ptr =
            std::ptr::read_unaligned(buf.as_ptr() as *const *mut std::ffi::c_void);
        if sid_ptr.is_null() {
            return Err("GetTokenInformation returned null user SID".to_string());
        }

        let mut str_sid: *mut u16 = std::ptr::null_mut();
        if ffi::ConvertSidToStringSidW(sid_ptr, &mut str_sid) == 0 || str_sid.is_null() {
            return Err(format!(
                "ConvertSidToStringSidW failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let sid_string = wide_ptr_to_string(str_sid);
        ffi::LocalFree(str_sid as *mut std::ffi::c_void);
        Ok(sid_string)
    }
}

#[cfg(windows)]
fn apply_sddl_to_handle(handle: *mut std::ffi::c_void, sddl: &str) -> Result<(), String> {
    const SDDL_REVISION_1: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

    let sddl_wide = to_wide_nul(sddl);

    unsafe {
        let mut sd: *mut std::ffi::c_void = std::ptr::null_mut();
        if ffi::ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        ) == 0
            || sd.is_null()
        {
            return Err(format!(
                "ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let mut dacl_present: i32 = 0;
        let mut dacl_defaulted: i32 = 0;
        let mut dacl: *mut std::ffi::c_void = std::ptr::null_mut();
        let got_dacl = ffi::GetSecurityDescriptorDacl(
            sd,
            &mut dacl_present,
            &mut dacl,
            &mut dacl_defaulted,
        );
        if got_dacl == 0 || dacl_present == 0 || dacl.is_null() {
            ffi::LocalFree(sd);
            return Err("Failed to extract DACL from SDDL security descriptor".to_string());
        }

        let status = ffi::SetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null_mut(),
        );
        ffi::LocalFree(sd);
        if status != 0 {
            return Err(format!("SetSecurityInfo failed with Win32 error {status}"));
        }
    }
    Ok(())
}

#[cfg(windows)]
#[allow(non_camel_case_types, clippy::upper_case_acronyms)]
mod ffi {
    use std::ffi::c_void;

    #[repr(C)]
    pub struct GUID {
        pub data1: u32,
        pub data2: u16,
        pub data3: u16,
        pub data4: [u8; 8],
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct FILETIME {
        pub dw_low_date_time: u32,
        pub dw_high_date_time: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct BY_HANDLE_FILE_INFORMATION {
        pub dw_file_attributes: u32,
        pub ft_creation_time: FILETIME,
        pub ft_last_access_time: FILETIME,
        pub ft_last_write_time: FILETIME,
        pub dw_volume_serial_number: u32,
        pub n_file_size_high: u32,
        pub n_file_size_low: u32,
        pub n_number_of_links: u32,
        pub n_file_index_high: u32,
        pub n_file_index_low: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct SYSTEM_POWER_STATUS {
        pub ac_line_status: u8,
        pub battery_flag: u8,
        pub battery_life_percent: u8,
        pub system_status_flag: u8,
        pub battery_life_time: u32,
        pub battery_full_life_time: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct IO_COUNTERS {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        pub basic_limit_information: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        pub io_info: IO_COUNTERS,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn SetDefaultDllDirectories(directory_flags: u32) -> i32;
        pub fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: *mut c_void,
        ) -> *mut c_void;
        pub fn GetFileInformationByHandle(
            h_file: *mut c_void,
            lp_file_information: *mut BY_HANDLE_FILE_INFORMATION,
        ) -> i32;
        pub fn CreateJobObjectW(
            lp_job_attributes: *const c_void,
            lp_name: *const u16,
        ) -> *mut c_void;
        pub fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        pub fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        pub fn CloseHandle(h_object: *mut c_void) -> i32;
        pub fn GetSystemPowerStatus(lp_system_power_status: *mut SYSTEM_POWER_STATUS) -> i32;
        pub fn GetCurrentProcess() -> *mut c_void;
        pub fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        pub fn AttachConsole(dw_process_id: u32) -> i32;
        pub fn FreeConsole() -> i32;
        pub fn SetConsoleCtrlHandler(
            handler_routine: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
        pub fn GenerateConsoleCtrlEvent(dw_ctrl_event: u32, dw_process_group_id: u32) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        pub fn OpenProcessToken(
            process_handle: *mut c_void,
            desired_access: u32,
            token_handle: *mut *mut c_void,
        ) -> i32;
        pub fn GetTokenInformation(
            token_handle: *mut c_void,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        pub fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
        pub fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
        pub fn GetSecurityDescriptorDacl(
            p_security_descriptor: *mut c_void,
            lpb_dacl_present: *mut i32,
            p_dacl: *mut *mut c_void,
            lpb_dacl_defaulted: *mut i32,
        ) -> i32;
        pub fn SetSecurityInfo(
            handle: *mut c_void,
            object_type: u32,
            security_info: u32,
            psid_owner: *mut c_void,
            psid_group: *mut c_void,
            p_dacl: *mut c_void,
            p_sacl: *mut c_void,
        ) -> u32;
    }

    #[link(name = "shell32")]
    extern "system" {
        pub fn SHGetKnownFolderPath(
            rfid: *const GUID,
            dw_flags: u32,
            h_token: *mut c_void,
            ppsz_path: *mut *mut u16,
        ) -> i32;
        pub fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    #[link(name = "ole32")]
    extern "system" {
        pub fn CoTaskMemFree(pv: *const c_void);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_protected_dacl_sddl_validates_strict_numeric_sid() {
        let dir_sddl = build_protected_dacl_sddl("S-1-5-21-123456-7890-1001", true).unwrap();
        assert_eq!(
            dir_sddl,
            "D:P(A;OICI;FA;;;S-1-5-21-123456-7890-1001)(A;OICI;FA;;;SY)"
        );

        let file_sddl = build_protected_dacl_sddl("S-1-5-18", false).unwrap();
        assert_eq!(file_sddl, "D:P(A;;FA;;;S-1-5-18)(A;;FA;;;SY)");

        for bad in [
            "",
            "WD",
            "S-1-SSS---",
            "S-1-5",
            "S-1-5-",
            "S-1--5-18",
            "S-2-5-18",
            "S-1-5-21-1)(A;;FA;;;WD",
        ] {
            assert!(
                build_protected_dacl_sddl(bad, true).is_err(),
                "expected invalid SID rejection for '{bad}'"
            );
        }
    }

    #[test]
    fn test_validate_windows_local_abs_path_rejects_unc_ads_reserved_and_accepts_quoted() {
        assert_eq!(
            validate_windows_local_abs_path(r#""C:\Program Files\Tailscale""#).unwrap(),
            r"C:\Program Files\Tailscale"
        );
        assert_eq!(
            validate_windows_local_abs_path("D:/Users/alice/.hydra").unwrap(),
            r"D:\Users\alice\.hydra"
        );
        for bad in [
            "",
            r"\\attacker\share\bin",
            "//attacker/share/bin",
            r"\/attacker\share",
            r"/\attacker/share",
            r"\??\C:\Windows",
            r"C:",
            r"\Windows",
            r"C:\Users\alice\file.txt:stream",
            r"C:\Users\alice\CON.txt",
            r"C:\Users\alice\NUL",
            r"C:\Users\alice\bad.",
            r"C:\Users\alice\bad ",
            r"C:\Users\..\Windows",
            "C:\\Windows\nEvil",
        ] {
            assert!(
                validate_windows_local_abs_path(bad).is_err(),
                "expected rejection for '{bad}'"
            );
        }
    }

    #[test]
    fn test_windows_acl_access_masks_include_file_read_attributes() {
        // GetFileInformationByHandle requires FILE_READ_ATTRIBUTES (0x80) in addition to WRITE_DAC/READ_CONTROL.
        let required = WIN_FILE_READ_ATTRIBUTES | WIN_READ_CONTROL | WIN_WRITE_DAC;
        for mask in [
            WIN_CREATE_NEW_PRIVATE_ACCESS,
            WIN_APPEND_PRIVATE_ACCESS,
            WIN_ACL_HANDLE_ACCESS,
        ] {
            assert_eq!(mask & required, required);
        }
    }
}
