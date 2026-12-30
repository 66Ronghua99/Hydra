use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Condvar, Mutex};
use std::thread;
use std::time::Duration;

use crate::installer::UpdateCheckResult;

use super::token_file::CONTROL_TMP_SEQ;
use super::*;

struct MockBackend {
    platform: String,
    apply_gate: Option<Arc<(Mutex<bool>, Condvar)>>,
    apply_started: Option<Arc<Barrier>>,
    post_hook_fired: Arc<AtomicBool>,
}

impl MockBackend {
    fn simple() -> Self {
        Self {
            platform: "darwin".to_string(),
            apply_gate: None,
            apply_started: None,
            post_hook_fired: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl DesktopControlBackend for MockBackend {
    fn check_update(&self, channel: &str) -> Result<DesktopAppUpdateStatus, String> {
        Ok(build_desktop_app_update_status(
            UpdateCheckResult {
                current_version: "0.1.0".to_string(),
                latest_version: if channel == "dev" {
                    "dev-20261230-abc1234".to_string()
                } else {
                    "v0.2.0".to_string()
                },
                release_tag: if channel == "dev" {
                    "dev-latest".to_string()
                } else {
                    "v0.2.0".to_string()
                },
                channel: channel.to_string(),
                update_available: true,
                asset_name: "hydra-darwin-arm64.app.tar.gz".to_string(),
                expected_sha256: "a".repeat(64),
                release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0"
                    .to_string(),
                strategy: if self.platform == "windows" {
                    "windows_nsis_installer".to_string()
                } else {
                    "macos_self_replace".to_string()
                },
                app_bundle_path: Some("/Applications/Hydra.app".to_string()),
                app_bundle_writable: true,
            },
            &self.platform,
            "arm64",
            "1111222",
        ))
    }

    fn apply_update(&self, channel: &str) -> Result<DesktopAppUpdateApplyOutcome, String> {
        if let Some(ref barrier) = self.apply_started {
            barrier.wait();
        }
        if let Some(ref gate) = self.apply_gate {
            let (lock, cvar) = &**gate;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = cvar.wait(open).unwrap();
            }
        }
        let fired = Arc::clone(&self.post_hook_fired);
        Ok(DesktopAppUpdateApplyOutcome {
            response: DesktopAppUpdateApplyResult {
                strategy: "macos_self_replace".to_string(),
                release_tag: if channel == "dev" {
                    "dev-latest".to_string()
                } else {
                    "v0.2.0".to_string()
                },
                asset_name: "hydra-darwin-arm64.app.tar.gz".to_string(),
                sha256: "b".repeat(64),
                target_path: "/Applications/Hydra.app".to_string(),
                restarted: true,
                install_command: None,
                message: "Updated Hydra.".to_string(),
            },
            post_response: Some(Box::new(move || {
                fired.store(true, Ordering::SeqCst);
            })),
        })
    }
}

fn send_raw_http(addr: &str, raw_req: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).expect("connect desktop control");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream.write_all(raw_req.as_bytes()).unwrap();
    stream.flush().unwrap();
    let mut resp = String::new();
    stream.read_to_string(&mut resp).unwrap();
    let (head, body) = resp.split_once("\r\n\r\n").expect("valid HTTP response");
    let status = head
        .lines()
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse::<u16>()
        .unwrap();
    (status, body.to_string())
}

fn make_temp_dir(prefix: &str) -> PathBuf {
    let seq = CONTROL_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn test_desktop_control_auth_host_origin_and_status_apply_lifecycle() {
    let dir = make_temp_dir("hydra-dc-auth");
    let control_file = dir.join(DESKTOP_CONTROL_FILE_NAME);
    let backend = Arc::new(MockBackend::simple());
    let post_fired = Arc::clone(&backend.post_hook_fired);

    let srv = DesktopControlServer::start(control_file.clone(), backend)
        .expect("start desktop control server");
    let addr = srv.addr();
    let token = srv.token().to_string();
    assert_eq!(token.len(), 64);

    // Control file exists with 0600 perms on Unix and matching addr/token.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&control_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // 1. Missing Authorization -> 401
    let (st, _) = send_raw_http(
        &addr,
        &format!("GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
    );
    assert_eq!(st, 401);

    // 2. Wrong bearer token -> 401
    let (st, _) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\n\r\n",
            "0".repeat(64)
        ),
    );
    assert_eq!(st, 401);

    // 3. DNS rebinding Host mismatch -> 403
    let (st, _) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status HTTP/1.1\r\nHost: evil.example:1234\r\nAuthorization: Bearer {token}\r\n\r\n"
        ),
    );
    assert_eq!(st, 403);

    // 4. Browser Origin / Sec-Fetch-Site headers -> 403
    let (st, _) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://127.0.0.1:18443\r\nAuthorization: Bearer {token}\r\n\r\n"
        ),
    );
    assert_eq!(st, 403);
    let (st, _) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\nSec-Fetch-Site: same-origin\r\nAuthorization: Bearer {token}\r\n\r\n"
        ),
    );
    assert_eq!(st, 403);

    // 5. Invalid channel -> 400
    let (st, body) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status?channel=nightly HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n\r\n"
        ),
    );
    assert_eq!(st, 400);
    assert!(body.contains("ERR_INVALID_CHANNEL"));

    // 6. Valid status check -> 200 with session_survival_mode & can_auto_restart
    let (st, body) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status?channel=dev HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n\r\n"
        ),
    );
    assert_eq!(st, 200);
    let parsed: DesktopAppUpdateStatus = serde_json::from_str(&body).unwrap();
    assert!(parsed.available);
    assert_eq!(parsed.channel, "dev");
    assert_eq!(parsed.latest_version, "dev-20261230-abc1234");
    assert!(parsed.can_auto_restart);
    assert_eq!(parsed.session_survival_mode, "broker_detached");

    // 7. Valid POST apply -> 200 and post-response hook executes
    let req_body = r#"{"channel":"release"}"#;
    let (st, body) = send_raw_http(
        &addr,
        &format!(
            "POST /desktop-update/apply HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{req_body}",
            req_body.len()
        ),
    );
    assert_eq!(st, 200);
    let applied: DesktopAppUpdateApplyResult = serde_json::from_str(&body).unwrap();
    assert!(applied.restarted);
    assert_eq!(applied.release_tag, "v0.2.0");

    let wait_start = std::time::Instant::now();
    while !post_fired.load(Ordering::SeqCst) && wait_start.elapsed() < Duration::from_secs(2) {
        thread::sleep(Duration::from_millis(10));
    }
    assert!(post_fired.load(Ordering::SeqCst));

    // 8. Shutdown removes owned desktop-control.json cleanly
    srv.shutdown();
    assert!(!control_file.exists());
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_desktop_control_rejects_concurrent_apply_and_preserves_newer_file_on_shutdown() {
    let dir = make_temp_dir("hydra-dc-conc");
    let control_file = dir.join(DESKTOP_CONTROL_FILE_NAME);
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let barrier = Arc::new(Barrier::new(2));
    let backend = Arc::new(MockBackend {
        platform: "windows".to_string(),
        apply_gate: Some(Arc::clone(&gate)),
        apply_started: Some(Arc::clone(&barrier)),
        post_hook_fired: Arc::new(AtomicBool::new(false)),
    });

    let srv = DesktopControlServer::start(control_file.clone(), backend).unwrap();
    let addr = srv.addr();
    let token = srv.token().to_string();

    // Check Windows session_survival_mode = local_restart
    let (st, body) = send_raw_http(
        &addr,
        &format!(
            "GET /desktop-update/status?channel=release HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n\r\n"
        ),
    );
    assert_eq!(st, 200);
    let parsed: DesktopAppUpdateStatus = serde_json::from_str(&body).unwrap();
    assert_eq!(parsed.session_survival_mode, "local_restart");

    // Start first apply and hold at gate
    let addr1 = addr.clone();
    let tok1 = token.clone();
    let t1 = thread::spawn(move || {
        send_raw_http(
            &addr1,
            &format!(
                "POST /desktop-update/apply HTTP/1.1\r\nHost: {addr1}\r\nAuthorization: Bearer {tok1}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        )
    });
    barrier.wait();

    // Second concurrent apply must fail fast with 409 ERR_UPDATE_IN_PROGRESS
    let (st2, body2) = send_raw_http(
        &addr,
        &format!(
            "POST /desktop-update/apply HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Length: 2\r\n\r\n{{}}"
        ),
    );
    assert_eq!(st2, 409);
    assert!(body2.contains("ERR_UPDATE_IN_PROGRESS"));

    // Release first apply
    {
        let (lock, cvar) = &*gate;
        let mut open = lock.lock().unwrap();
        *open = true;
        cvar.notify_all();
    }
    let (st1, _) = t1.join().unwrap();
    assert_eq!(st1, 200);

    // Simulate a newer instance overwriting desktop-control.json: old srv.shutdown() MUST NOT delete it!
    let newer_payload = r#"{"addr":"127.0.0.1:59999","token":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}"#;
    fs::write(&control_file, newer_payload).unwrap();
    srv.shutdown();
    assert!(
        control_file.exists(),
        "newer desktop-control.json must not be deleted by older instance"
    );
    assert_eq!(fs::read_to_string(&control_file).unwrap(), newer_payload);

    let _ = fs::remove_dir_all(&dir);
}
