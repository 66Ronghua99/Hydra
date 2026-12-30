fn main() {
    println!("cargo:rerun-if-env-changed=HYDRA_DESKTOP_VERSION");
    println!("cargo:rerun-if-env-changed=HYDRA_DESKTOP_COMMIT");

    let pkg_version = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.0".to_string());
    let desktop_version = std::env::var("HYDRA_DESKTOP_VERSION")
        .ok()
        .map(|s| s.trim().trim_start_matches('v').to_string())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+' | b'_'))
        })
        .unwrap_or(pkg_version);

    let desktop_commit = std::env::var("HYDRA_DESKTOP_COMMIT")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| {
            (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
        })
        .unwrap_or_default();

    println!("cargo:rustc-env=HYDRA_DESKTOP_VERSION={desktop_version}");
    println!("cargo:rustc-env=HYDRA_DESKTOP_COMMIT={desktop_commit}");

    tauri_build::build();
}
