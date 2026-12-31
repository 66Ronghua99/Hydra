use super::archive::{
    create_private_staging_dir, create_private_staging_dir_with_seq,
    extract_verified_macos_app_bundle, extract_verified_macos_app_bundle_with_limit,
};
use super::http::{build_secure_http_client, fetch_bounded_text, hex_encode, redact_err};
use super::*;

use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use tar::EntryType;

fn sha256_bytes(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex_encode(&h.finalize())
}

type MockRouteMap = BTreeMap<String, (u16, Vec<(String, String)>, Vec<u8>)>;

fn build_tar_gz(entries: &[(&str, EntryType, &[u8], Option<&str>)]) -> Vec<u8> {
    let mut buf = Vec::new();
    {
        let gz = GzEncoder::new(&mut buf, Compression::default());
        let mut builder = tar::Builder::new(gz);
        for (name, etype, body, link) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(*etype);
            header.set_mode(0o755);
            header.set_size(if *etype == EntryType::Regular {
                body.len() as u64
            } else {
                0
            });
            if let Some(target) = link {
                header.set_link_name(target).unwrap();
            }
            // Write raw path directly via header bytes so tests can inject `..` or `-foo`!
            let name_bytes = name.as_bytes();
            let hdr_bytes = header.as_gnu_mut().unwrap();
            hdr_bytes.name[..name_bytes.len()].copy_from_slice(name_bytes);
            header.set_cksum();
            if *etype == EntryType::Regular {
                builder.append(&header, *body).unwrap();
            } else {
                builder.append(&header, std::io::empty()).unwrap();
            }
        }
        let gz = builder.into_inner().unwrap();
        gz.finish().unwrap();
    }
    buf
}

fn spawn_mock_http_server(routes: MockRouteMap) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let routes = Arc::new(routes);
    let handle = thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let routes = Arc::clone(&routes);
            thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).is_err() {
                    return;
                }
                // Drain headers
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                }
                let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                let mut writer = stream;
                if let Some((status, headers, body)) = routes.get(path) {
                    let mut head = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                        body.len()
                    );
                    for (k, v) in headers {
                        head.push_str(&format!("{k}: {v}\r\n"));
                    }
                    head.push_str("\r\n");
                    let _ = writer.write_all(head.as_bytes());
                    let _ = writer.write_all(body);
                } else {
                    let _ = writer.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            });
        }
    });
    (format!("http://{addr}"), handle)
}

#[test]
fn test_redirect_policy_blocks_downgrade_and_unlisted_host_and_proxy_redacts() {
    let https_next = Url::parse("https://objects.githubusercontent.com/file.tar.gz").unwrap();
    assert!(validate_redirect_target("https", &https_next, None, false).is_ok());

    let http_downgrade = Url::parse("http://objects.githubusercontent.com/file.tar.gz").unwrap();
    assert!(validate_redirect_target("https", &http_downgrade, None, false).is_err());
    assert!(validate_redirect_target("https", &http_downgrade, None, true).is_err());

    let evil_host = Url::parse("https://evil.example.com/file.tar.gz").unwrap();
    assert!(validate_redirect_target("https", &evil_host, None, false).is_err());

    let ssrf_redirect = Url::parse("https://169.254.169.254/latest").unwrap();
    assert!(
        validate_redirect_target("https", &ssrf_redirect, Some("169.254.169.254"), false).is_err()
    );

    let leaked = redact_err(
        "connect via http://bob:topsecret@proxy.internal:3128 failed".to_string(),
        Some("http://bob:topsecret@proxy.internal:3128"),
    );
    assert!(!leaked.contains("topsecret"));
    assert!(!leaked.contains("bob"));
    assert!(leaked.contains("proxy.internal:3128"));

    // Production-mode installer rejects private/metadata SSRF mirror URLs before dialing.
    let prod_rt = InstallerRuntimeConfig {
        allow_test_http_local: false,
        target_os: "darwin".to_string(),
        target_arch: "arm64".to_string(),
        current_version: "0.1.0".to_string(),
        downloads_dir: env::temp_dir().join("hydra-never-used-dl"),
        ..Default::default()
    };
    for bad_mirror in [
        "https://127.0.0.1:8443",
        "https://169.254.169.254",
        "https://10.0.0.5",
        "https://[::1]:8443",
        "http://mirror.example.com",
    ] {
        let err = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                mirror_url: Some(bad_mirror.to_string()),
                proxy_url: None,
            },
            &prod_rt,
        )
        .unwrap_err();
        assert!(
            err.contains("mirror_url"),
            "expected mirror_url rejection for {bad_mirror}, got: {err}"
        );
    }

    // Live HTTP client rejects redirect to non-allowlisted external host.
    let mut redir_routes: MockRouteMap = BTreeMap::new();
    redir_routes.insert(
        "/checksums.txt".to_string(),
        (
            302,
            vec![(
                "Location".to_string(),
                "http://evil.example.com/checksums.txt".to_string(),
            )],
            Vec::new(),
        ),
    );
    let (redir_url, _srv) = spawn_mock_http_server(redir_routes);
    let client =
        build_secure_http_client(Some("127.0.0.1".to_string()), None, None, true).unwrap();
    let redir_err = fetch_bounded_text(
        &client,
        &format!("{redir_url}/checksums.txt"),
        MAX_METADATA_BYTES,
        None,
    )
    .unwrap_err();
    assert!(
        redir_err.contains("non-allowlisted") || redir_err.contains("redirect"),
        "expected redirect block, got: {redir_err}"
    );
}

#[test]
fn test_companion_update_macos_self_replace_dmg_fallback_and_linux_deb() {
    let app_tar = build_tar_gz(&[
        ("Hydra.app", EntryType::Directory, b"", None),
        ("Hydra.app/Contents", EntryType::Directory, b"", None),
        ("Hydra.app/Contents/MacOS", EntryType::Directory, b"", None),
        (
            "Hydra.app/Contents/MacOS/hydra-desktop",
            EntryType::Regular,
            b"new-binary-v0.2.0",
            None,
        ),
    ]);
    let dmg_bytes = b"fake-udzo-dmg-payload-v0.2.0".to_vec();
    let deb_bytes = b"fake-debian-pkg-v0.2.0".to_vec();

    let checksums = format!(
        "{}  hydra-darwin-arm64.app.tar.gz\n{}  hydra-darwin-arm64.dmg\n{}  hydra-linux-amd64.deb\n",
        sha256_bytes(&app_tar),
        sha256_bytes(&dmg_bytes),
        sha256_bytes(&deb_bytes)
    );
    let mut routes = BTreeMap::new();
    routes.insert(
        "/hydra-desktop-checksums.txt".to_string(),
        (200, vec![], checksums.into_bytes()),
    );
    routes.insert(
        "/hydra-darwin-arm64.app.tar.gz".to_string(),
        (200, vec![], app_tar),
    );
    routes.insert(
        "/hydra-darwin-arm64.dmg".to_string(),
        (200, vec![], dmg_bytes),
    );
    routes.insert(
        "/hydra-linux-amd64.deb".to_string(),
        (200, vec![], deb_bytes),
    );
    let (base_url, _srv) = spawn_mock_http_server(routes);

    let stage = create_private_staging_dir("hydra-comp-upd-test").unwrap();

    // 1. macOS writable .app -> self-replace atomically, restarted == false in test mode.
    let apps_dir = stage.join("Applications");
    let existing_app = apps_dir.join("Hydra.app");
    fs::create_dir_all(existing_app.join("Contents/MacOS")).unwrap();
    fs::write(
        existing_app.join("Contents/MacOS/hydra-desktop"),
        b"old-binary-v0.1.0",
    )
    .unwrap();

    let rt_mac_writable = InstallerRuntimeConfig {
        release_base_override: Some(base_url.clone()),
        allow_test_http_local: true,
        target_os: "darwin".to_string(),
        target_arch: "arm64".to_string(),
        current_version: "0.1.0".to_string(),
        downloads_dir: stage.join("Downloads"),
        current_app_bundle: Some((existing_app.clone(), true)),
        ..Default::default()
    };

    let check = check_companion_update_with_runtime(
        InstallNetworkOptions::default(),
        &rt_mac_writable,
    )
    .unwrap();
    assert!(check.update_available);
    assert_eq!(check.strategy, "macos_self_replace");

    let applied = apply_companion_update_with_runtime(
        InstallNetworkOptions::default(),
        &rt_mac_writable,
    )
    .unwrap();
    assert_eq!(applied.strategy, "macos_self_replace");
    assert!(!applied.restarted);
    assert_eq!(
        fs::read(existing_app.join("Contents/MacOS/hydra-desktop")).unwrap(),
        b"new-binary-v0.2.0"
    );

    // 2. macOS non-writable .app (e.g. running from DMG) -> downloads verified DMG to ~/Downloads.
    let rt_mac_ro = InstallerRuntimeConfig {
        current_app_bundle: Some((existing_app, false)),
        ..rt_mac_writable.clone()
    };
    let dmg_res =
        apply_companion_update_with_runtime(InstallNetworkOptions::default(), &rt_mac_ro).unwrap();
    assert_eq!(dmg_res.strategy, "macos_dmg_download");
    assert!(Path::new(&dmg_res.target_path).is_file());

    // 3. Linux -> downloads verified .deb and returns POSIX-quoted `sudo dpkg -i '...'` (zero auto-sudo).
    let rt_linux = InstallerRuntimeConfig {
        target_os: "linux".to_string(),
        target_arch: "amd64".to_string(),
        current_app_bundle: None,
        ..rt_mac_writable
    };
    let deb_res =
        apply_companion_update_with_runtime(InstallNetworkOptions::default(), &rt_linux).unwrap();
    assert_eq!(deb_res.strategy, "linux_deb_download");
    assert!(Path::new(&deb_res.target_path).is_file());
    let cmd = deb_res.install_command.unwrap();
    assert!(cmd.starts_with("sudo dpkg -i '"));

    // 4. Reject macOS app tar containing escaping symlink.
    let evil_app_tar = build_tar_gz(&[
        ("Hydra.app", EntryType::Directory, b"", None),
        (
            "Hydra.app/Contents/escape",
            EntryType::Symlink,
            b"",
            Some("../../../etc/passwd"),
        ),
    ]);
    let evil_path = stage.join("evil-app.tar.gz");
    fs::write(&evil_path, &evil_app_tar).unwrap();
    let ex = stage.join("evil-ex");
    fs::create_dir_all(&ex).unwrap();
    assert!(extract_verified_macos_app_bundle(&evil_path, &ex).is_err());

    // 5. Must Fix 1 (Unix POSIX symlink verification): Reject chained relative symlink escapes
    //    AND verify legitimate internal relative symlink inside macOS bundle succeeds.
    #[cfg(unix)]
    {
        for chained_entries in [
            vec![
                ("Hydra.app", EntryType::Directory, b"".as_slice(), None),
                ("Hydra.app/Contents", EntryType::Directory, b"".as_slice(), None),
                (
                    "Hydra.app/Contents/MacOS",
                    EntryType::Directory,
                    b"".as_slice(),
                    None,
                ),
                (
                    "Hydra.app/Contents/MacOS/hydra-desktop",
                    EntryType::Regular,
                    b"bin".as_slice(),
                    None,
                ),
                ("Hydra.app/A", EntryType::Directory, b"".as_slice(), None),
                ("Hydra.app/A/B", EntryType::Symlink, b"".as_slice(), Some("../..")),
                (
                    "Hydra.app/A/B/escape",
                    EntryType::Symlink,
                    b"".as_slice(),
                    Some("../.."),
                ),
                (
                    "Hydra.app/A/B/escape/pwned",
                    EntryType::Regular,
                    b"pwned".as_slice(),
                    None,
                ),
            ],
            vec![
                ("Hydra.app", EntryType::Directory, b"".as_slice(), None),
                ("Hydra.app/Contents", EntryType::Directory, b"".as_slice(), None),
                (
                    "Hydra.app/Contents/MacOS",
                    EntryType::Directory,
                    b"".as_slice(),
                    None,
                ),
                (
                    "Hydra.app/Contents/MacOS/hydra-desktop",
                    EntryType::Regular,
                    b"bin".as_slice(),
                    None,
                ),
                ("Hydra.app/A", EntryType::Directory, b"".as_slice(), None),
                ("Hydra.app/A/B", EntryType::Directory, b"".as_slice(), None),
                ("Hydra.app/A/B/C", EntryType::Symlink, b"".as_slice(), Some("../..")),
                (
                    "Hydra.app/A/B/C/escape",
                    EntryType::Symlink,
                    b"".as_slice(),
                    Some("../.."),
                ),
                (
                    "Hydra.app/A/B/C/escape/pwned",
                    EntryType::Regular,
                    b"pwned".as_slice(),
                    None,
                ),
            ],
        ] {
            let chained_tar = build_tar_gz(&chained_entries);
            let chained_outer = stage.join(format!("chained-outer-{}", sha256_bytes(&chained_tar)));
            let chained_ex = chained_outer.join("extract");
            fs::create_dir_all(&chained_ex).unwrap();
            let chained_path =
                stage.join(format!("chained-{}.tar.gz", sha256_bytes(&chained_tar)));
            fs::write(&chained_path, &chained_tar).unwrap();
            assert!(
                extract_verified_macos_app_bundle(&chained_path, &chained_ex).is_err(),
                "chained relative symlink escape must be rejected"
            );
            assert!(
                !chained_outer.join("pwned").exists() && !stage.join("pwned").exists(),
                "zero files may be written outside extract_dir"
            );
        }

        // Legitimate internal relative symlink inside macOS bundle must still succeed.
        let valid_sym_tar = build_tar_gz(&[
            ("Hydra.app", EntryType::Directory, b"", None),
            ("Hydra.app/Contents", EntryType::Directory, b"", None),
            ("Hydra.app/Contents/MacOS", EntryType::Directory, b"", None),
            (
                "Hydra.app/Contents/MacOS/hydra-desktop",
                EntryType::Regular,
                b"bin",
                None,
            ),
            ("Hydra.app/Contents/Resources", EntryType::Directory, b"", None),
            (
                "Hydra.app/Contents/Resources/v1",
                EntryType::Regular,
                b"ok",
                None,
            ),
            (
                "Hydra.app/Contents/Resources/current",
                EntryType::Symlink,
                b"",
                Some("v1"),
            ),
        ]);
        let valid_sym_path = stage.join("valid-sym.tar.gz");
        fs::write(&valid_sym_path, &valid_sym_tar).unwrap();
        let valid_sym_ex = stage.join("valid-sym-ex");
        fs::create_dir_all(&valid_sym_ex).unwrap();
        assert!(extract_verified_macos_app_bundle(&valid_sym_path, &valid_sym_ex).is_ok());
    }

    // 6. Enforce cumulative uncompressed byte limit (gzip bomb mitigation).
    let big_payload = vec![b'A'; 4096];
    let app_bomb = build_tar_gz(&[
        ("Hydra.app", EntryType::Directory, b"", None),
        ("Hydra.app/Contents", EntryType::Directory, b"", None),
        ("Hydra.app/Contents/MacOS", EntryType::Directory, b"", None),
        (
            "Hydra.app/Contents/MacOS/hydra-desktop",
            EntryType::Regular,
            &big_payload,
            None,
        ),
    ]);
    let app_bomb_path = stage.join("app-bomb.tar.gz");
    fs::write(&app_bomb_path, &app_bomb).unwrap();
    let app_bomb_ex = stage.join("app-bomb-ex");
    fs::create_dir_all(&app_bomb_ex).unwrap();
    let app_bomb_err =
        extract_verified_macos_app_bundle_with_limit(&app_bomb_path, &app_bomb_ex, 1024)
            .unwrap_err();
    assert!(app_bomb_err.contains("uncompressed size exceeded"));

    let _ = fs::remove_dir_all(&stage);
}

#[test]
fn test_windows_nsis_update_check_apply_and_sha256_mismatch_fail_closed() {
    let fake_setup = b"MZ-fake-hydra-windows-nsis-installer-payload";
    let sha = sha256_bytes(fake_setup);
    let checksums = format!("{sha}  hydra-windows-amd64-setup.exe\n");

    let mut routes = BTreeMap::new();
    routes.insert(
        "/hydra-desktop-checksums.txt".to_string(),
        (200, vec![], checksums.into_bytes()),
    );
    routes.insert(
        "/hydra-windows-amd64-setup.exe".to_string(),
        (200, vec![], fake_setup.to_vec()),
    );
    let (base_url, _srv) = spawn_mock_http_server(routes);
    let stage = create_private_staging_dir("hydra-win-upd").unwrap();
    let downloads = stage.join("Downloads");

    let rt = InstallerRuntimeConfig {
        release_base_override: Some(base_url),
        allow_test_http_local: true,
        target_os: "windows".to_string(),
        target_arch: "amd64".to_string(),
        current_version: "0.1.0".to_string(),
        downloads_dir: downloads.clone(),
        ..Default::default()
    };

    let check = check_companion_update_with_runtime(InstallNetworkOptions::default(), &rt).unwrap();
    assert_eq!(check.strategy, "windows_nsis_installer");
    assert_eq!(check.asset_name, "hydra-windows-amd64-setup.exe");
    assert!(check.update_available);

    let applied =
        apply_companion_update_with_runtime(InstallNetworkOptions::default(), &rt).unwrap();
    assert_eq!(applied.strategy, "windows_nsis_installer");
    assert_eq!(applied.sha256, sha);
    assert!(downloads.join("hydra-windows-amd64-setup.exe").is_file());

    // Corrupted SHA-256 must fail closed and NOT overwrite target.
    let mut bad_routes = BTreeMap::new();
    bad_routes.insert(
        "/hydra-desktop-checksums.txt".to_string(),
        (
            200,
            vec![],
            format!("{}  hydra-windows-amd64-setup.exe\n", "0".repeat(64)).into_bytes(),
        ),
    );
    bad_routes.insert(
        "/hydra-windows-amd64-setup.exe".to_string(),
        (200, vec![], b"tampered".to_vec()),
    );
    let (bad_url, _srv2) = spawn_mock_http_server(bad_routes);
    let bad_rt = InstallerRuntimeConfig {
        release_base_override: Some(bad_url),
        ..rt
    };
    assert!(
        apply_companion_update_with_runtime(InstallNetworkOptions::default(), &bad_rt)
            .unwrap_err()
            .contains("SHA-256 checksum mismatch")
    );

    let _ = fs::remove_dir_all(&stage);
}

#[test]
fn test_windows_auto_channel_fallback_and_dev_dedup_prevent_infinite_loop() {
    let win_payload = b"MZ-dev-latest-windows-installer";
    let win_sha = sha256_bytes(win_payload);
    let legacy_release_checksums = format!("{}  hydra-darwin-arm64.dmg\n", "a".repeat(64));
    let dev_checksums = format!("{win_sha}  hydra-windows-amd64-setup.exe\n");
    let dev_release_meta = r#"{"tag_name":"dev-latest","name":"Hydra Dev Build (dev-20261224-1108da0)","target_commitish":"dev","html_url":"https://github.com/66Ronghua99/Hydra/releases/tag/dev-latest"}"#;

    let mut routes = BTreeMap::new();
    routes.insert(
        "/release/hydra-desktop-checksums.txt".to_string(),
        (200, vec![], legacy_release_checksums.into_bytes()),
    );
    routes.insert(
        "/dev/hydra-desktop-checksums.txt".to_string(),
        (200, vec![], dev_checksums.into_bytes()),
    );
    routes.insert(
        "/dev/hydra-windows-amd64-setup.exe".to_string(),
        (200, vec![], win_payload.to_vec()),
    );
    routes.insert(
        "/dev/meta.json".to_string(),
        (200, vec![], dev_release_meta.as_bytes().to_vec()),
    );
    let (base_url, _srv) = spawn_mock_http_server(routes);
    let stage = create_private_staging_dir("hydra-auto-fb").unwrap();

    let rt_auto = InstallerRuntimeConfig {
        release_base_override: Some(format!("{base_url}/release")),
        dev_base_override: Some(format!("{base_url}/dev")),
        dev_release_api_override: Some(format!("{base_url}/dev/meta.json")),
        allow_test_http_local: true,
        target_os: "windows".to_string(),
        target_arch: "amd64".to_string(),
        current_version: "0.1.0".to_string(),
        current_commit: "0000000".to_string(),
        downloads_dir: stage.join("Downloads"),
        ..Default::default()
    };

    // 1. BUG-UPD-2: `channel="auto"` smoothly falls back to `dev-latest` when `releases/latest`
    //    predates Windows support and lacks `hydra-windows-amd64-setup.exe`.
    let fb = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("auto".to_string()),
            ..Default::default()
        },
        &rt_auto,
    )
    .unwrap();
    assert_eq!(fb.channel, "dev");
    assert_eq!(fb.release_tag, "dev-latest");
    assert_eq!(fb.expected_sha256, win_sha);
    assert!(fb.update_available);

    // 2. Explicit `channel="release"` MUST still fail closed (no silent downgrade).
    assert!(check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("release".to_string()),
            ..Default::default()
        },
        &rt_auto,
    )
    .is_err());

    // 3. BUG-UPD-1: Matching embedded commit reports `update_available == false` (no infinite loop!).
    let rt_same_commit = InstallerRuntimeConfig {
        current_commit: "1108da0abcdef1234567890".to_string(),
        ..rt_auto.clone()
    };
    let same = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("dev".to_string()),
            ..Default::default()
        },
        &rt_same_commit,
    )
    .unwrap();
    assert!(!same.update_available);

    // 4. MF-1 regression: Download-only `windows_nsis_installer` apply MUST NOT pre-persist
    //    `last_applied_companion_sha256` before NSIS is actually launched (prevents update
    //    lockout if spawn fails).
    let hydra_dir = stage.join("hydra-home");
    fs::create_dir_all(&hydra_dir).unwrap();
    let applied = apply_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("auto".to_string()),
            ..Default::default()
        },
        &rt_auto,
    )
    .unwrap();
    assert_eq!(applied.strategy, "windows_nsis_installer");
    assert!(!applied.restarted);
    let prefs_after_download =
        read_companion_preferences(&companion_prefs_path(&hydra_dir)).unwrap();
    assert_eq!(prefs_after_download.last_applied_companion_sha256, None);
    let recheck_after_download = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("auto".to_string()),
            ..Default::default()
        },
        &InstallerRuntimeConfig {
            last_applied_sha256: prefs_after_download.last_applied_companion_sha256,
            ..rt_auto.clone()
        },
    )
    .unwrap();
    assert!(recheck_after_download.update_available);

    // 5. When running without embedded commit (local dev build) and `last_applied_sha256` WAS
    //    recorded after actual install/launch, deduplication reports up-to-date cleanly.
    let rt_same_sha = InstallerRuntimeConfig {
        current_commit: String::new(),
        last_applied_sha256: Some(win_sha.clone()),
        ..rt_auto
    };
    let same_sha = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("dev".to_string()),
            ..Default::default()
        },
        &rt_same_sha,
    )
    .unwrap();
    assert!(!same_sha.update_available);

    let _ = fs::remove_dir_all(&stage);
}

#[test]
fn test_per_platform_desktop_builds_json_ota_verification_and_fallback() {
    let mac_app_sha = sha256_bytes(b"mac-app-tar-gz-v1");
    let mac_dmg_sha = sha256_bytes(b"mac-dmg-v1");
    let linux_sha = sha256_bytes(b"linux-deb-v1");
    let win_sha = sha256_bytes(b"win-nsis-v2");

    let checksums_txt = format!(
        "{mac_app_sha}  hydra-darwin-arm64.app.tar.gz\n\
         {mac_dmg_sha}  hydra-darwin-arm64.dmg\n\
         {linux_sha}  hydra-linux-amd64.deb\n\
         {win_sha}  hydra-windows-amd64-setup.exe\n"
    );

    // Global dev-latest title is at NEW commit `bbbbbbb` (Windows-only update), while
    // darwin-arm64 & linux-amd64 remained at `aaaaaaa`.
    let global_dev_meta = r#"{"tag_name":"dev-latest","name":"Hydra Dev Build (dev-20261224-bbbbbbb)","target_commitish":"bbbbbbb1234567890","html_url":"https://github.com/66Ronghua99/Hydra/releases/tag/dev-latest"}"#;

    let valid_builds_json = format!(
        r#"{{
  "schema_version": 1,
  "platforms": {{
    "darwin-arm64": {{
      "version": "dev-20261223-aaaaaaa",
      "commit": "aaaaaaa",
      "sha256": "{mac_app_sha}",
      "asset": "hydra-darwin-arm64.app.tar.gz",
      "assets": {{
        "hydra-darwin-arm64.app.tar.gz": "{mac_app_sha}",
        "hydra-darwin-arm64.dmg": "{mac_dmg_sha}"
      }},
      "built_at": "2026-12-23T10:00:00Z"
    }},
    "linux-amd64": {{
      "version": "dev-20261223-aaaaaaa",
      "commit": "aaaaaaa",
      "sha256": "{linux_sha}",
      "asset": "hydra-linux-amd64.deb",
      "assets": {{
        "hydra-linux-amd64.deb": "{linux_sha}"
      }},
      "built_at": "2026-12-23T10:00:00Z"
    }},
    "windows-amd64": {{
      "version": "dev-20261224-bbbbbbb",
      "commit": "bbbbbbb",
      "sha256": "{win_sha}",
      "asset": "hydra-windows-amd64-setup.exe",
      "assets": {{
        "hydra-windows-amd64-setup.exe": "{win_sha}"
      }},
      "built_at": "2026-12-24T11:00:00Z"
    }}
  }}
}}"#
    );

    // Tampered/drifted desktop-builds.json where darwin-arm64 claims a mismatched sha256.
    let tampered_builds_json = format!(
        r#"{{
  "schema_version": 1,
  "platforms": {{
    "darwin-arm64": {{
      "version": "dev-20261223-aaaaaaa",
      "commit": "aaaaaaa",
      "sha256": "{}",
      "asset": "hydra-darwin-arm64.app.tar.gz",
      "built_at": "2026-12-23T10:00:00Z"
    }}
  }}
}}"#,
        "f".repeat(64)
    );

    let mut routes = BTreeMap::new();
    for prefix in ["/valid", "/tampered", "/missing"] {
        routes.insert(
            format!("{prefix}/hydra-desktop-checksums.txt"),
            (200, vec![], checksums_txt.as_bytes().to_vec()),
        );
    }
    routes.insert(
        "/valid/desktop-builds.json".to_string(),
        (200, vec![], valid_builds_json.into_bytes()),
    );
    routes.insert(
        "/tampered/desktop-builds.json".to_string(),
        (200, vec![], tampered_builds_json.into_bytes()),
    );
    // `/missing/desktop-builds.json` intentionally absent -> 404
    routes.insert(
        "/dev-meta.json".to_string(),
        (200, vec![], global_dev_meta.as_bytes().to_vec()),
    );
    let (base_url, _srv) = spawn_mock_http_server(routes);
    let stage = create_private_staging_dir("hydra-per-plat-ota").unwrap();

    // 1. Global dev-latest moved to `bbbbbbb`, but darwin-arm64 (both self-replace & dmg)
    //    remained at `aaaaaaa` -> zero false update prompts and accurate per-platform version!
    let rt_mac_dmg = InstallerRuntimeConfig {
        dev_base_override: Some(format!("{base_url}/valid")),
        dev_release_api_override: Some(format!("{base_url}/dev-meta.json")),
        allow_test_http_local: true,
        target_os: "darwin".to_string(),
        target_arch: "arm64".to_string(),
        current_version: "dev-20261223-aaaaaaa".to_string(),
        current_commit: "aaaaaaa".to_string(),
        downloads_dir: stage.join("Downloads"),
        ..Default::default()
    };
    let mac_dmg = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("dev".to_string()),
            ..Default::default()
        },
        &rt_mac_dmg,
    )
    .unwrap();
    assert!(!mac_dmg.update_available);
    assert_eq!(mac_dmg.latest_version, "dev-20261223-aaaaaaa");
    assert_eq!(mac_dmg.expected_sha256, mac_dmg_sha);

    // 2. Windows moved to `bbbbbbb` while user is on `aaaaaaa` -> update_available == true!
    let rt_win = InstallerRuntimeConfig {
        target_os: "windows".to_string(),
        target_arch: "amd64".to_string(),
        ..rt_mac_dmg.clone()
    };
    let win_upd = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("dev".to_string()),
            ..Default::default()
        },
        &rt_win,
    )
    .unwrap();
    assert!(win_upd.update_available);
    assert_eq!(win_upd.latest_version, "dev-20261224-bbbbbbb");
    assert_eq!(win_upd.expected_sha256, win_sha);

    // 3. Tampered/drifted sha256 in desktop-builds.json -> entry MUST be rejected/ignored
    //    (falls back to hydra-desktop-checksums.txt + global release metadata, never trusts
    //    unverified JSON).
    let rt_tampered = InstallerRuntimeConfig {
        dev_base_override: Some(format!("{base_url}/tampered")),
        current_app_bundle: Some((stage.join("Hydra.app"), true)),
        ..rt_mac_dmg.clone()
    };
    let tampered = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("dev".to_string()),
            ..Default::default()
        },
        &rt_tampered,
    )
    .unwrap();
    assert_eq!(tampered.expected_sha256, mac_app_sha);
    assert_eq!(tampered.latest_version, "dev-latest");
    assert!(tampered.update_available);

    // 4. Missing (404) desktop-builds.json -> backward-compatible fallback to existing logic.
    let rt_missing = InstallerRuntimeConfig {
        dev_base_override: Some(format!("{base_url}/missing")),
        ..rt_mac_dmg
    };
    let missing = check_companion_update_with_runtime(
        InstallNetworkOptions {
            channel: Some("dev".to_string()),
            ..Default::default()
        },
        &rt_missing,
    )
    .unwrap();
    assert_eq!(missing.expected_sha256, mac_dmg_sha);
    assert_eq!(missing.latest_version, "dev-latest");
    assert!(missing.update_available);

    let _ = fs::remove_dir_all(&stage);
}

#[test]
fn test_macos_relaunch_script_syntax_and_invariants() {
    // Must use positional args strictly ($1, $2), never pass `-n` to `open`,
    // and include clean exit wait + SIGTERM fallback before launching single instance.
    assert!(MACOS_RELAUNCH_SCRIPT.contains("pid=\"$1\""));
    assert!(MACOS_RELAUNCH_SCRIPT.contains("app=\"$2\""));
    assert!(MACOS_RELAUNCH_SCRIPT.contains("exec /usr/bin/open \"$app\""));
    assert!(!MACOS_RELAUNCH_SCRIPT.contains("open -n"));
    assert!(!MACOS_RELAUNCH_SCRIPT.contains(" -n "));
    assert!(MACOS_RELAUNCH_SCRIPT.contains("/bin/kill -0 \"$pid\""));
    assert!(MACOS_RELAUNCH_SCRIPT.contains("/bin/kill -TERM \"$pid\""));

    #[cfg(unix)]
    {
        use std::process::Stdio;
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-n")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn /bin/sh -n");
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(MACOS_RELAUNCH_SCRIPT.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "MACOS_RELAUNCH_SCRIPT failed /bin/sh -n: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        // Verify POSIX positional argument binding with `hydra-relaunch` as $0.
        let check = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg("printf '%s|%s' \"$1\" \"$2\"")
            .arg("hydra-relaunch")
            .arg("4242")
            .arg("/Applications/Hydra.app")
            .output()
            .expect("spawn /bin/sh positional check");
        assert!(check.status.success());
        assert_eq!(
            String::from_utf8_lossy(&check.stdout),
            "4242|/Applications/Hydra.app"
        );
    }
}

#[test]
fn test_macos_relaunch_input_guards_and_sandbox_rejection() {
    let stage = create_private_staging_dir("hydra-macos-relaunch-guard").unwrap();
    let real_app = stage.join("Hydra.app");
    fs::create_dir_all(real_app.join("Contents/MacOS")).unwrap();

    // 1. Valid non-symlink .app directory passes when NOT sandboxed.
    assert!(validate_macos_relaunch_inputs_with_sandbox(&real_app, 12345, false).is_ok());

    // 2. Sandboxed environment strictly refuses relaunch (P0 live-host safety).
    let sbx_err = validate_macos_relaunch_inputs_with_sandbox(&real_app, 12345, true)
        .expect_err("expected sandbox rejection");
    assert!(sbx_err.contains("sandbox"));

    // 3. `old_pid == 0` rejected.
    let pid_err = validate_macos_relaunch_inputs_with_sandbox(&real_app, 0, false)
        .expect_err("expected pid=0 rejection");
    assert!(pid_err.contains("old_pid"));

    // 4. Relative path rejected.
    assert!(validate_macos_relaunch_inputs_with_sandbox(Path::new("Hydra.app"), 12345, false)
        .is_err());

    // 5. Non-.app directory rejected.
    let not_app = stage.join("Hydra");
    fs::create_dir_all(&not_app).unwrap();
    assert!(validate_macos_relaunch_inputs_with_sandbox(&not_app, 12345, false).is_err());

    // 6. Regular file ending in .app (not a directory) rejected.
    let file_app = stage.join("Fake.app");
    fs::write(&file_app, b"not-a-dir").unwrap();
    assert!(validate_macos_relaunch_inputs_with_sandbox(&file_app, 12345, false).is_err());

    // 7. Symlinked .app bundle rejected.
    #[cfg(unix)]
    {
        let sym_app = stage.join("Symlink.app");
        std::os::unix::fs::symlink(&real_app, &sym_app).unwrap();
        let sym_err = validate_macos_relaunch_inputs_with_sandbox(&sym_app, 12345, false)
            .expect_err("expected symlink .app rejection");
        assert!(sym_err.contains("symlink") || sym_err.contains("Refusing"));
    }

    // 8. Live `spawn_macos_relaunch_after_exit` MUST fail closed in test/sandbox env
    //    (tests run under HYDRA_NO_SERVICE_CTL=1 or temporary HOME).
    #[cfg(target_os = "macos")]
    {
        if crate::security::is_sandboxed_service_env() {
            assert!(spawn_macos_relaunch_after_exit(&real_app, std::process::id()).is_err());
        }
    }

    let _ = fs::remove_dir_all(&stage);
}

#[test]
fn test_create_private_staging_dir_concurrent_uniqueness() {
    use std::sync::{Arc, Barrier};

    let threads = 8usize;
    let per_thread = 16usize;
    let barrier = Arc::new(Barrier::new(threads));

    let mut handles = Vec::with_capacity(threads);
    for tid in 0..threads {
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            let mut created = Vec::with_capacity(per_thread);
            for iter in 0..per_thread {
                let dir = create_private_staging_dir("hydra-stage-conc")
                    .expect("create exclusive staging dir");
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
                    assert_eq!(mode, 0o700, "staging dir must be 0700");
                }
                let marker = dir.join("marker.txt");
                let payload = format!("t{tid}-i{iter}");
                fs::write(&marker, &payload).expect("write marker file");
                created.push((dir, marker, payload));
            }
            created
        }));
    }

    let mut seen = HashSet::new();
    let mut all_entries = Vec::with_capacity(threads * per_thread);
    for handle in handles {
        let entries = handle.join().expect("worker thread panicked");
        for entry in entries {
            assert!(
                seen.insert(entry.0.clone()),
                "duplicate staging dir returned: {}",
                entry.0.display()
            );
            all_entries.push(entry);
        }
    }
    assert_eq!(seen.len(), threads * per_thread);

    // Verify every marker survived intact with zero cross-thread overwrite/deletion.
    for (dir, marker, expected) in all_entries {
        let actual = fs::read_to_string(&marker).expect("read back marker");
        assert_eq!(actual, expected);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[test]
fn test_create_private_staging_dir_retries_on_already_exists_without_reuse() {
    let parent = create_private_staging_dir("hydra-stage-retry-parent").unwrap();
    let pid = std::process::id();
    let fixed_stamp: u128 = 42;
    let local_seq = AtomicU64::new(0);

    // Pre-occupy seq=0 (directory with sentinel) and seq=1 (regular file) so
    // exclusive creation MUST hit AlreadyExists twice and advance to seq=2.
    let occupied_dir = parent.join(format!("hydra-collide-{pid}-{fixed_stamp}-0"));
    fs::create_dir(&occupied_dir).unwrap();
    fs::write(occupied_dir.join("sentinel.txt"), b"do-not-touch").unwrap();

    let occupied_file = parent.join(format!("hydra-collide-{pid}-{fixed_stamp}-1"));
    fs::write(&occupied_file, b"pre-existing-file").unwrap();

    let created = create_private_staging_dir_with_seq(
        &parent,
        "hydra-collide",
        Some(fixed_stamp),
        &local_seq,
    )
    .expect("should skip pre-existing candidates and create exclusive dir");

    let expected = parent.join(format!("hydra-collide-{pid}-{fixed_stamp}-2"));
    assert_eq!(created, expected);
    assert!(created.is_dir());
    assert!(
        fs::read_dir(&created).unwrap().next().is_none(),
        "freshly created staging dir must be empty"
    );
    assert_eq!(local_seq.load(Ordering::Relaxed), 3);

    // Pre-existing directory and file remain completely untouched.
    assert_eq!(
        fs::read(occupied_dir.join("sentinel.txt")).unwrap(),
        b"do-not-touch"
    );
    assert_eq!(fs::read(&occupied_file).unwrap(), b"pre-existing-file");

    let _ = fs::remove_dir_all(&parent);
}
