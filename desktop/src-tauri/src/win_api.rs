//! Windows-native Win32 security and OS integration primitives (`[W-FS-3]`, `[W-ACL-1]`,
//! `[W-PROC-1]`, `[W-SIDECAR-1]`, `[W-SBX-1]`).
//!
//! Uses direct FFI bindings to Windows KnownDLLs (`kernel32`, `advapi32`, `shell32`, `ole32`)
//! to avoid crate feature skew while keeping the implementation minimal and auditable.

use std::path::{Path, PathBuf};

/// Builds a Protected DACL SDDL string granting Full Access (`FA`) strictly to the current
/// user SID and `SYSTEM` (`SY`), with `D:P` disabling inherited permissions (`[W-ACL-1]`).
pub fn build_protected_dacl_sddl(user_sid: &str, is_dir: bool) -> Result<String, String> {
    let sid = user_sid.trim();
    if sid.is_empty()
        || !sid.starts_with("S-1-")
        || !sid
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'-' || b == b'S')
    {
        return Err(format!("Invalid Windows SID format '{sid}'"));
    }
    if is_dir {
        Ok(format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)"))
    } else {
        Ok(format!("D:P(A;;FA;;;{sid})(A;;FA;;;SY)"))
    }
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

/// Applies a Protected DACL (`D:P`, current user SID + `SYSTEM` only) to `path` on Windows
/// after verifying `path` is NOT a symlink or NTFS Reparse Point (`[W-ACL-1]`, `[W-FS-3]`).
/// No-op on non-Windows platforms (Unix uses `0700`/`0600`).
pub fn apply_protected_dacl(path: &Path, is_dir: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use crate::security::assert_not_reparse_or_symlink;
        assert_not_reparse_or_symlink(path)?;
        let sid = current_user_sid_string()?;
        let sddl = build_protected_dacl_sddl(&sid, is_dir)?;
        set_named_dacl_from_sddl(path, &sddl)
    }
    #[cfg(not(windows))]
    {
        let _ = (path, is_dir);
        Ok(())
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
        if hr != 0 || raw_ptr.is_null() {
            return None;
        }
        let s = wide_ptr_to_string(raw_ptr);
        ffi::CoTaskMemFree(raw_ptr as *const std::ffi::c_void);
        if s.is_empty() {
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
#[cfg(windows)]
pub fn open_dir_explorer(logs_dir: &Path) -> Result<String, String> {
    use crate::security::{assert_not_reparse_or_symlink, sanitized_command};
    let meta = assert_not_reparse_or_symlink(logs_dir)?;
    if !meta.is_dir() {
        return Err("Logs path is not a regular directory".to_string());
    }

    let sys_root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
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
fn set_named_dacl_from_sddl(path: &Path, sddl: &str) -> Result<(), String> {
    const SDDL_REVISION_1: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

    let sddl_wide = to_wide_nul(sddl);
    let mut path_wide = to_wide_nul(&path.to_string_lossy());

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

        let status = ffi::SetNamedSecurityInfoW(
            path_wide.as_mut_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null_mut(),
        );
        ffi::LocalFree(sd);
        if status != 0 {
            return Err(format!(
                "SetNamedSecurityInfoW('{}') failed with Win32 error {status}",
                path.display()
            ));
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
        pub fn SetNamedSecurityInfoW(
            p_object_name: *mut u16,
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
    fn test_build_protected_dacl_sddl_validates_sid_and_inheritance() {
        let dir_sddl = build_protected_dacl_sddl("S-1-5-21-123456-7890-1001", true).unwrap();
        assert_eq!(
            dir_sddl,
            "D:P(A;OICI;FA;;;S-1-5-21-123456-7890-1001)(A;OICI;FA;;;SY)"
        );

        let file_sddl = build_protected_dacl_sddl("S-1-5-21-123456-7890-1001", false).unwrap();
        assert_eq!(
            file_sddl,
            "D:P(A;;FA;;;S-1-5-21-123456-7890-1001)(A;;FA;;;SY)"
        );

        assert!(build_protected_dacl_sddl("", true).is_err());
        assert!(build_protected_dacl_sddl("WD", true).is_err());
        assert!(build_protected_dacl_sddl("S-1-5-21-1)(A;;FA;;;WD", true).is_err());
    }
}
