use std::collections::BTreeMap;

use reqwest::blocking::Client;
use serde::Deserialize;
use url::Url;

use crate::security::has_control_chars;

use super::http::{
    apply_mirror_url, fetch_bounded_text, MAX_DESKTOP_BUILDS_BYTES, MAX_METADATA_BYTES,
};
use super::InstallerRuntimeConfig;

pub const DEFAULT_GITHUB_REPO: &str = "66Ronghua99/Hydra";

/// Strictly parses a SHA-256 `checksums.txt` / `hydra-desktop-checksums.txt`.
/// Every accepted hash must be exactly 64 lowercase hex characters; filenames must be flat safe basenames.
pub fn parse_checksums_file(raw: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else { continue };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            continue;
        }
        let name = name_raw.trim_start_matches('*').trim_start_matches("./");
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.contains("..")
            || has_control_chars(name)
        {
            continue;
        }
        map.insert(name.to_string(), hash.to_string());
    }
    map
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw.trim().trim_start_matches('v');
    let main = cleaned.split(['-', '+']).next()?;
    let mut parts = main.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => {
            let c = current.trim().trim_start_matches('v');
            let l = latest.trim().trim_start_matches('v');
            !l.is_empty() && l != c
        }
    }
}

pub(super) fn normalize_channel(raw: Option<&str>) -> Result<String, String> {
    let ch = raw.unwrap_or("auto").trim().to_ascii_lowercase();
    if ch.is_empty() {
        return Ok("auto".to_string());
    }
    if !matches!(ch.as_str(), "auto" | "release" | "dev") {
        return Err(format!(
            "Invalid channel '{ch}' (expected auto, release, or dev)"
        ));
    }
    Ok(ch)
}

#[derive(Deserialize)]
struct GitHubReleaseMeta {
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    target_commitish: String,
}

fn is_hex_commit(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Extracts the git commit hex prefix from a `dev-latest` GitHub Release metadata object
/// (e.g. title `Hydra Dev Build (dev-20261224-1108da0)` or a commit-SHA `target_commitish`).
pub fn extract_dev_commit_from_release_meta(name: &str, target_commitish: &str) -> Option<String> {
    if let Some(pos) = name.find("dev-") {
        let rest = &name[pos..];
        let token: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        let parts: Vec<&str> = token.split('-').collect();
        if parts.len() >= 3 {
            let cand = parts[2].to_ascii_lowercase();
            if is_hex_commit(&cand) {
                return Some(cand);
            }
        }
    }
    let commitish = target_commitish.trim().to_ascii_lowercase();
    if is_hex_commit(&commitish) {
        return Some(commitish);
    }
    None
}

pub fn commits_match(a: &str, b: &str) -> bool {
    let ca = a.trim().to_ascii_lowercase();
    let cb = b.trim().to_ascii_lowercase();
    is_hex_commit(&ca) && is_hex_commit(&cb) && (ca.starts_with(&cb) || cb.starts_with(&ca))
}

pub(super) fn fetch_dev_latest_commit(
    client: &Client,
    proxy_url: Option<&str>,
    rt: &InstallerRuntimeConfig,
) -> Option<String> {
    let api_url = if let Some(ref override_api) = rt.dev_release_api_override {
        override_api.clone()
    } else if rt.release_base_override.is_some() {
        return None;
    } else {
        format!("https://api.github.com/repos/{DEFAULT_GITHUB_REPO}/releases/tags/dev-latest")
    };
    let body = fetch_bounded_text(client, &api_url, MAX_METADATA_BYTES, proxy_url).ok()?;
    let meta: GitHubReleaseMeta = serde_json::from_str(&body).ok()?;
    extract_dev_commit_from_release_meta(&meta.name, &meta.target_commitish)
}

pub(super) fn resolve_release_endpoint(
    client: &Client,
    channel: &str,
    mirror_base: Option<&Url>,
    proxy_url: Option<&str>,
    rt: &InstallerRuntimeConfig,
) -> Result<(String, String, String, String), String> {
    // Returns (resolved_channel, tag_name, download_base_url, release_html_url)
    if channel == "dev" {
        if let Some(dev_override) = &rt.dev_base_override {
            let base = dev_override.trim_end_matches('/').to_string();
            return Ok(("dev".to_string(), "dev-latest".to_string(), base.clone(), base));
        }
    }
    if let Some(override_base) = &rt.release_base_override {
        let base = override_base.trim_end_matches('/').to_string();
        let tag = if channel == "dev" {
            "dev-latest".to_string()
        } else if let Some(api_url) = &rt.latest_api_override {
            let body = fetch_bounded_text(client, api_url, MAX_METADATA_BYTES, proxy_url)?;
            let meta: GitHubReleaseMeta =
                serde_json::from_str(&body).map_err(|e| format!("Parse release JSON: {e}"))?;
            meta.tag_name.trim().to_string()
        } else {
            "v0.2.0".to_string()
        };
        return Ok((
            if channel == "dev" {
                "dev".to_string()
            } else {
                "release".to_string()
            },
            tag,
            base.clone(),
            base,
        ));
    }

    if channel == "dev" {
        let base = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/dev-latest");
        let html = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/dev-latest");
        return Ok(("dev".to_string(), "dev-latest".to_string(), base, html));
    }

    let api_url = format!("https://api.github.com/repos/{DEFAULT_GITHUB_REPO}/releases/latest");
    match fetch_bounded_text(client, &api_url, MAX_METADATA_BYTES, proxy_url) {
        Ok(body) => {
            let meta: GitHubReleaseMeta =
                serde_json::from_str(&body).map_err(|e| format!("Parse GitHub release JSON: {e}"))?;
            let tag = meta.tag_name.trim().to_string();
            if tag.is_empty() || has_control_chars(&tag) || tag.contains('/') || tag.contains("..") {
                return Err(format!("Invalid release tag '{tag}' from GitHub API"));
            }
            let base = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/{tag}");
            let html = if meta
                .html_url
                .trim()
                .starts_with(&format!("https://github.com/{DEFAULT_GITHUB_REPO}/"))
            {
                meta.html_url.trim().to_string()
            } else {
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/{tag}")
            };
            Ok(("release".to_string(), tag, base, html))
        }
        Err(err) if channel == "auto" => {
            let _ = mirror_base;
            let _ = err;
            let base =
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/dev-latest");
            let html = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/dev-latest");
            Ok(("dev".to_string(), "dev-latest".to_string(), base, html))
        }
        Err(err) => Err(err),
    }
}

#[derive(Debug, Clone, Deserialize)]
struct DesktopBuildsManifest {
    schema_version: u32,
    #[serde(default)]
    platforms: BTreeMap<String, DesktopBuildEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub(super) struct DesktopBuildEntry {
    #[serde(default)]
    pub(super) version: String,
    #[serde(default)]
    pub(super) commit: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    asset: String,
    #[serde(default)]
    assets: BTreeMap<String, String>,
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_version_label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+' | b'_'))
}

/// Fetches optional `desktop-builds.json` via the existing secure HTTP client (`<= 64 KiB`) and
/// cryptographically cross-verifies the entry for `platform_key` against the already-fetched
/// `hydra-desktop-checksums.txt` map and `expected_sha` for `asset_name`.
///
/// Any missing file (404), parse failure, schema mismatch, invalid field, or SHA-256 mismatch
/// returns `None` (fail-closed: `desktop-builds.json` can NEVER bypass or downgrade
/// `hydra-desktop-checksums.txt`).
pub(super) fn fetch_verified_desktop_build_entry(
    client: &Client,
    download_base: &str,
    mirror_url: Option<&Url>,
    proxy_url: Option<&str>,
    platform_key: &str,
    asset_name: &str,
    checksums: &BTreeMap<String, String>,
) -> Option<DesktopBuildEntry> {
    let expected_sha = checksums.get(asset_name)?.as_str();
    let manifest_url = apply_mirror_url(
        &format!("{download_base}/desktop-builds.json"),
        mirror_url,
    );
    let raw = fetch_bounded_text(client, &manifest_url, MAX_DESKTOP_BUILDS_BYTES, proxy_url).ok()?;
    let manifest: DesktopBuildsManifest = serde_json::from_str(&raw).ok()?;
    if manifest.schema_version != 1 {
        return None;
    }
    let entry = manifest.platforms.get(platform_key)?.clone();

    // Validate entry fields strictly before trusting any metadata.
    let entry_sha = entry.sha256.trim().to_ascii_lowercase();
    let entry_asset = entry.asset.trim();
    if !is_valid_sha256_hex(&entry_sha)
        || entry_asset.is_empty()
        || has_control_chars(entry_asset)
        || entry_asset.contains('/')
        || entry_asset.contains('\\')
    {
        return None;
    }
    // Primary asset hash in desktop-builds.json MUST match hydra-desktop-checksums.txt.
    if checksums.get(entry_asset).map(String::as_str) != Some(entry_sha.as_str()) {
        return None;
    }
    // Active asset hash MUST also match (directly when asset_name == entry.asset, or via the
    // platform's verified `assets` map e.g. macOS `.dmg` fallback alongside `.app.tar.gz`).
    if asset_name == entry_asset {
        if entry_sha != expected_sha {
            return None;
        }
    } else {
        let mapped_sha = entry.assets.get(asset_name)?.trim().to_ascii_lowercase();
        if !is_valid_sha256_hex(&mapped_sha) || mapped_sha != expected_sha {
            return None;
        }
    }
    let clean_commit = entry.commit.trim().to_ascii_lowercase();
    if !clean_commit.is_empty() && !is_hex_commit(&clean_commit) {
        return None;
    }
    let clean_version = entry.version.trim().to_string();
    if !clean_version.is_empty() && !is_safe_version_label(&clean_version) {
        return None;
    }

    Some(DesktopBuildEntry {
        version: clean_version,
        commit: clean_commit,
        sha256: entry_sha,
        asset: entry_asset.to_string(),
        assets: entry.assets,
    })
}
