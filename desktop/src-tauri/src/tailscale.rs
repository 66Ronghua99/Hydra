use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::security::{
    is_loopback_host, is_sandboxed_service_env, sanitized_command, validate_loopback_http_target,
    validate_tailscale_guide_url,
};
use crate::system::find_tailscale_binary;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DisableTailscaleServeResult {
    pub disabled: bool,
    pub already_absent: bool,
    pub https_port: u16,
    pub removed_target: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TailscalePeer {
    pub id: String,
    pub host_name: String,
    pub dns_name: String,
    pub tailscale_ips: Vec<String>,
    pub os: String,
    pub online: bool,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TailscaleStatus {
    pub installed: bool,
    pub binary_path: String,
    pub backend_state: String,
    pub running: bool,
    pub logged_in: bool,
    pub magic_dns_enabled: bool,
    pub magic_dns_suffix: String,
    pub https_enabled: bool,
    pub self_node: Option<TailscalePeer>,
    pub peers: Vec<TailscalePeer>,
    pub funnel_enabled: bool,
    pub serve_targets: BTreeMap<String, String>,
    #[serde(default)]
    pub serve_auth_url: Option<String>,
    pub error: Option<String>,
}

/// Extracts a validated Tailscale Serve web authorization URL (`https://login.tailscale.com/f/serve?...`)
/// from `tailscale serve` CLI output when Serve has not yet been enabled on the tailnet.
pub fn extract_tailscale_serve_auth_url(output: &str) -> Option<String> {
    for tok in output.split_whitespace() {
        let cleaned = tok.trim_matches(|c: char| matches!(c, '\'' | '"' | '(' | ')' | '.' | ',' | ';'));
        if cleaned.starts_with("https://login.tailscale.com/f/serve") {
            if let Ok(valid) = validate_tailscale_guide_url(cleaned) {
                return Some(valid);
            }
        }
    }
    None
}

/// Builds a sanitized `Command` for invoking the Tailscale CLI with
/// `TAILSCALE_BE_CLI=1` so macOS Finder-launched bundles invoking
/// `/Applications/Tailscale.app/Contents/MacOS/Tailscale` run in CLI mode
/// instead of attempting to launch a duplicate GUI instance.
fn tailscale_command(bin: &Path) -> Command {
    let mut cmd = sanitized_command(bin);
    cmd.env("TAILSCALE_BE_CLI", "1");
    cmd
}

pub fn query_tailscale_status() -> TailscaleStatus {
    let bin = match find_tailscale_binary() {
        Some(b) => b,
        None => {
            return TailscaleStatus {
                installed: false,
                error: Some("Tailscale CLI not found".to_string()),
                ..Default::default()
            };
        }
    };

    let mut status = TailscaleStatus {
        installed: true,
        binary_path: bin.to_string_lossy().into_owned(),
        ..Default::default()
    };

    let output = match tailscale_command(&bin).args(["status", "--json"]).output() {
        Ok(o) => o,
        Err(e) => {
            status.error = Some(format!("Failed to execute tailscale status: {e}"));
            return status;
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        status.error = Some(if stderr.is_empty() {
            format!("tailscale status exited with {}", output.status)
        } else {
            stderr
        });
        return status;
    }

    match parse_status_json(&output.stdout) {
        Ok(parsed) => {
            status.backend_state = parsed.backend_state;
            status.running = parsed.running;
            status.logged_in = parsed.logged_in;
            status.magic_dns_enabled = parsed.magic_dns_enabled;
            status.magic_dns_suffix = parsed.magic_dns_suffix;
            status.https_enabled = parsed.https_enabled;
            status.self_node = parsed.self_node;
            status.peers = parsed.peers;
        }
        Err(e) => {
            status.error = Some(e);
            return status;
        }
    }

    if status.running && status.logged_in {
        if let Ok(serve_out) = tailscale_command(&bin)
            .args(["serve", "status", "--json"])
            .output()
        {
            if serve_out.status.success() {
                if let Ok((funnel, targets)) = parse_serve_status_json(&serve_out.stdout) {
                    status.funnel_enabled = funnel;
                    status.serve_targets = targets;
                }
            }
        }
    }

    status
}

/// Configures `tailscale serve --bg --https=<port> <loopback_target>` strictly without Funnel.
/// Guarded by `is_sandboxed_service_env()` (`[LM-TS-2]`) so sandbox/test runs can NEVER mutate
/// live host Tailscale Serve configuration.
pub fn configure_tailscale_serve_https(
    https_port: u16,
    local_target: &str,
) -> Result<TailscaleStatus, String> {
    if is_sandboxed_service_env() {
        return Err(
            "Live Tailscale Serve configuration is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1 or sandboxed HOME)"
                .to_string(),
        );
    }
    if https_port == 0 {
        return Err("HTTPS port must be between 1 and 65535".to_string());
    }
    let clean_target = validate_loopback_http_target(local_target)?;
    let bin: PathBuf = find_tailscale_binary()
        .ok_or_else(|| "Tailscale CLI not found; install Tailscale first".to_string())?;

    let https_flag = format!("--https={https_port}");
    let out = tailscale_command(&bin)
        .args(["serve", "--bg", &https_flag, &clean_target])
        .output()
        .map_err(|e| format!("Failed to invoke tailscale serve: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let combined = format!("{stderr}\n{stdout}");
        if let Some(auth_url) = extract_tailscale_serve_auth_url(&combined) {
            let mut status = query_tailscale_status();
            status.serve_auth_url = Some(auth_url);
            return Ok(status);
        }
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("tailscale serve exited with {}", out.status)
        });
    }

    let updated = query_tailscale_status();
    if updated.funnel_enabled {
        return Err(
            "SECURITY ERROR: Tailscale Funnel is enabled on this node; run `tailscale funnel off`"
                .to_string(),
        );
    }
    Ok(updated)
}

/// Checks whether a Tailscale Serve `Proxy` target string points strictly to the expected
/// Hydra loopback HTTP upstream (`127.0.0.1`, `localhost`, or `[::1]` on `expected_local_port`).
pub fn is_expected_hydra_loopback_target(proxy_target: &str, expected_local_port: u16) -> bool {
    if expected_local_port == 0 {
        return false;
    }
    let Ok(parsed) = Url::parse(proxy_target.trim()) else {
        return false;
    };
    if parsed.scheme() != "http"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    is_loopback_host(host) && parsed.port() == Some(expected_local_port)
}

/// Finds the root (`/`) Tailscale Serve mapping for `<self_dns_name>:<https_port>/`.
pub fn find_serve_target_for_port(
    targets: &BTreeMap<String, String>,
    self_dns_name: &str,
    https_port: u16,
) -> Option<(String, String)> {
    let norm_dns = self_dns_name.trim().trim_end_matches('.').to_ascii_lowercase();
    let expected_key = format!("{norm_dns}:{https_port}/");
    let expected_port_only = format!(":{https_port}/");

    for (k, v) in targets {
        let k_lower = k.trim().to_ascii_lowercase();
        let norm_key = if let Some((host_port, mount)) = k_lower.split_once('/') {
            let norm_hp = if let Some((h, p)) = host_port.rsplit_once(':') {
                format!("{}:{p}", h.trim_end_matches('.'))
            } else {
                host_port.to_string()
            };
            format!("{norm_hp}/{mount}")
        } else {
            k_lower
        };
        if (!norm_dns.is_empty() && norm_key == expected_key) || norm_key == expected_port_only {
            return Some((k.clone(), v.clone()));
        }
    }
    None
}

/// Precisely disables ONLY the Hydra `--https=<https_port>` Tailscale Serve root mapping (`[LM-TS-1]`, `[LM-TS-2]`):
/// 1. Enforces `is_sandboxed_service_env()` fail-closed guard on entry.
/// 2. Inspects `tailscale serve status --json` and verifies `<self_dns_name>:<https_port>/` points
///    strictly to Hydra's expected loopback target (idempotent no-op if absent; refuses to touch
///    mappings pointing to other services).
/// 3. Executes ONLY `tailscale serve --https=<https_port> off` (static argv, zero shell, NEVER resets other routes).
/// 4. Post-verifies `<self_dns_name>:<https_port>/` is gone; fails closed with manual recovery hint if still present.
pub fn disable_tailscale_serve_https(
    https_port: u16,
    expected_local_port: u16,
) -> Result<DisableTailscaleServeResult, String> {
    if is_sandboxed_service_env() {
        return Err(
            "Live Tailscale Serve deactivation is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1 or sandboxed HOME)"
                .to_string(),
        );
    }
    let bin = find_tailscale_binary();
    disable_tailscale_serve_https_with_bin(bin.as_deref(), https_port, expected_local_port)
}

pub(crate) fn disable_tailscale_serve_https_with_bin(
    tailscale_bin: Option<&Path>,
    https_port: u16,
    expected_local_port: u16,
) -> Result<DisableTailscaleServeResult, String> {
    if https_port == 0 {
        return Err("HTTPS port must be between 1 and 65535".to_string());
    }
    if expected_local_port == 0 {
        return Err("Expected local Hub port must be between 1 and 65535".to_string());
    }
    let Some(bin) = tailscale_bin else {
        return Ok(DisableTailscaleServeResult {
            disabled: false,
            already_absent: true,
            https_port,
            removed_target: None,
            detail: "Tailscale CLI not installed; no Tailscale Serve route to disable".to_string(),
        });
    };

    // Step 2a: Read-only status probe to determine self DNS name & running state.
    let status_out = tailscale_command(bin)
        .args(["status", "--json"])
        .output()
        .map_err(|e| format!("Failed to execute tailscale status: {e}"))?;
    if !status_out.status.success() {
        return Ok(DisableTailscaleServeResult {
            disabled: false,
            already_absent: true,
            https_port,
            removed_target: None,
            detail: "Tailscale daemon is not running; no active Tailscale Serve route to disable"
                .to_string(),
        });
    }
    let ts_status = parse_status_json(&status_out.stdout)?;
    if !ts_status.running || !ts_status.logged_in {
        return Ok(DisableTailscaleServeResult {
            disabled: false,
            already_absent: true,
            https_port,
            removed_target: None,
            detail: "Tailscale is not logged in/running; no active Tailscale Serve route to disable"
                .to_string(),
        });
    }
    let self_dns = ts_status
        .self_node
        .as_ref()
        .map(|n| n.dns_name.as_str())
        .unwrap_or("");

    // Step 2b: Read-only `tailscale serve status --json` inspection & ownership match.
    let serve_out = tailscale_command(bin)
        .args(["serve", "status", "--json"])
        .output()
        .map_err(|e| format!("Failed to inspect tailscale serve status: {e}"))?;
    if !serve_out.status.success() {
        let stderr = String::from_utf8_lossy(&serve_out.stderr).trim().to_string();
        return Err(format!(
            "Failed to inspect Tailscale Serve status before disabling --https={https_port}: {stderr}. Run manually: tailscale serve --https={https_port} off"
        ));
    }
    let (_, targets) = parse_serve_status_json(&serve_out.stdout)?;
    let Some((route_key, proxy_target)) =
        find_serve_target_for_port(&targets, self_dns, https_port)
    else {
        return Ok(DisableTailscaleServeResult {
            disabled: false,
            already_absent: true,
            https_port,
            removed_target: None,
            detail: format!("No Tailscale Serve mapping active on --https={https_port}"),
        });
    };

    if !is_expected_hydra_loopback_target(&proxy_target, expected_local_port) {
        return Err(format!(
            "Refusing to disable Tailscale Serve route '{route_key}': upstream '{proxy_target}' does not match expected Hydra loopback port {expected_local_port}"
        ));
    }

    // Step 3: Precise single-port deactivation ONLY (`--https=<port> off`).
    let https_flag = format!("--https={https_port}");
    let off_out = tailscale_command(bin)
        .args(["serve", &https_flag, "off"])
        .output()
        .map_err(|e| {
            format!(
                "Failed to invoke `tailscale serve --https={https_port} off`: {e}. Run manually: tailscale serve --https={https_port} off"
            )
        })?;
    if !off_out.status.success() {
        let stderr = String::from_utf8_lossy(&off_out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&off_out.stdout).trim().to_string();
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!(
            "Failed to disable Tailscale Serve mapping on --https={https_port} ({msg}). Run manually: tailscale serve --https={https_port} off"
        ));
    }

    // Step 4: Post-verification that the mapping is actually gone (Fail-Closed).
    let verify_out = tailscale_command(bin)
        .args(["serve", "status", "--json"])
        .output()
        .map_err(|e| {
            format!(
                "Failed to verify Tailscale Serve deactivation: {e}. Run manually: tailscale serve --https={https_port} off"
            )
        })?;
    if !verify_out.status.success() {
        return Err(format!(
            "Could not verify Tailscale Serve mapping removal on --https={https_port}. Run manually: tailscale serve --https={https_port} off"
        ));
    }
    let (_, after_targets) = parse_serve_status_json(&verify_out.stdout)?;
    if find_serve_target_for_port(&after_targets, self_dns, https_port).is_some() {
        return Err(format!(
            "Tailscale Serve mapping '{route_key}' is still active after deactivation; aborting mode switch. Run manually: tailscale serve --https={https_port} off"
        ));
    }

    Ok(DisableTailscaleServeResult {
        disabled: true,
        already_absent: false,
        https_port,
        removed_target: Some(proxy_target),
        detail: format!("Disabled Tailscale Serve mapping on --https={https_port}"),
    })
}

pub fn parse_status_json(raw: &[u8]) -> Result<TailscaleStatus, String> {
    let doc: Value = serde_json::from_slice(raw)
        .map_err(|e| format!("Parse tailscale status JSON: {e}"))?;

    let backend_state = doc
        .get("BackendState")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let running = backend_state.eq_ignore_ascii_case("Running");

    let mut suffix = doc
        .get("MagicDNSSuffix")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_end_matches('.')
        .to_string();
    let mut magic_enabled = !suffix.is_empty();

    if let Some(ct) = doc.get("CurrentTailnet").and_then(Value::as_object) {
        if let Some(enabled) = ct.get("MagicDNSEnabled").and_then(Value::as_bool) {
            magic_enabled = enabled;
        }
        if let Some(s) = ct.get("MagicDNSSuffix").and_then(Value::as_str) {
            let trimmed = s.trim().trim_end_matches('.');
            if !trimmed.is_empty() {
                suffix = trimmed.to_string();
            }
        }
    }

    let cert_domains_count = doc
        .get("CertDomains")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .count()
        })
        .unwrap_or(0);

    let self_node = doc.get("Self").and_then(parse_peer);
    let logged_in = running
        && self_node
            .as_ref()
            .map(|n| !n.dns_name.is_empty() || !n.tailscale_ips.is_empty())
            .unwrap_or(false);

    let mut peers = Vec::new();
    if let Some(peer_map) = doc.get("Peer").and_then(Value::as_object) {
        for peer_val in peer_map.values() {
            if let Some(p) = parse_peer(peer_val) {
                peers.push(p);
            }
        }
    }
    peers.sort_by(|a, b| {
        a.dns_name
            .cmp(&b.dns_name)
            .then_with(|| a.host_name.cmp(&b.host_name))
            .then_with(|| a.id.cmp(&b.id))
    });

    Ok(TailscaleStatus {
        installed: true,
        backend_state,
        running,
        logged_in,
        magic_dns_enabled: magic_enabled,
        magic_dns_suffix: suffix,
        https_enabled: cert_domains_count > 0,
        self_node,
        peers,
        ..Default::default()
    })
}

fn parse_peer(v: &Value) -> Option<TailscalePeer> {
    let obj = v.as_object()?;
    let get_s = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let get_arr = |k: &str| {
        obj.get(k)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    Some(TailscalePeer {
        id: get_s("ID"),
        host_name: get_s("HostName"),
        dns_name: get_s("DNSName").trim_end_matches('.').to_string(),
        tailscale_ips: get_arr("TailscaleIPs"),
        os: get_s("OS"),
        online: obj.get("Online").and_then(Value::as_bool).unwrap_or(false),
        tags: get_arr("Tags"),
    })
}

pub fn parse_serve_status_json(raw: &[u8]) -> Result<(bool, BTreeMap<String, String>), String> {
    let trimmed = String::from_utf8_lossy(raw);
    let t = trimmed.trim();
    if t.is_empty() || t == "null" {
        return Ok((false, BTreeMap::new()));
    }
    let doc: Value = serde_json::from_str(t)
        .map_err(|e| format!("Parse tailscale serve status JSON: {e}"))?;

    let mut funnel_enabled = false;
    if let Some(af) = doc.get("AllowFunnel").and_then(Value::as_object) {
        for v in af.values() {
            if v.as_bool() == Some(true) {
                funnel_enabled = true;
            }
        }
    }

    let mut targets = BTreeMap::new();
    if let Some(web) = doc.get("Web").and_then(Value::as_object) {
        for (host_port, cfg) in web {
            if let Some(handlers) = cfg.get("Handlers").and_then(Value::as_object) {
                for (mount, handler) in handlers {
                    if let Some(proxy) = handler.get("Proxy").and_then(Value::as_str) {
                        if !proxy.trim().is_empty() {
                            targets.insert(format!("{host_port}{mount}"), proxy.trim().to_string());
                        }
                    }
                }
            }
        }
    }
    Ok((funnel_enabled, targets))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_status_and_serve_json() {
        let status_json = br#"{
            "BackendState": "Running",
            "MagicDNSSuffix": "tail1234.ts.net",
            "CertDomains": ["hydra-mac.tail1234.ts.net"],
            "CurrentTailnet": {"MagicDNSEnabled": true, "MagicDNSSuffix": "tail1234.ts.net"},
            "Self": {
                "ID": "self1",
                "HostName": "hydra-mac",
                "DNSName": "hydra-mac.tail1234.ts.net.",
                "TailscaleIPs": ["100.64.0.1"],
                "OS": "macOS",
                "Online": true
            },
            "Peer": {
                "p1": {
                    "ID": "p1",
                    "HostName": "linux-gpu",
                    "DNSName": "linux-gpu.tail1234.ts.net.",
                    "TailscaleIPs": ["100.64.0.2"],
                    "OS": "linux",
                    "Online": true,
                    "Tags": ["tag:hydra-worker"]
                }
            }
        }"#;
        let parsed = parse_status_json(status_json).unwrap();
        assert!(parsed.running);
        assert!(parsed.logged_in);
        assert!(parsed.magic_dns_enabled);
        assert!(parsed.https_enabled);
        assert_eq!(
            parsed.self_node.as_ref().unwrap().dns_name,
            "hydra-mac.tail1234.ts.net"
        );
        assert_eq!(parsed.peers.len(), 1);
        assert_eq!(parsed.peers[0].host_name, "linux-gpu");

        let serve_json = br#"{
            "AllowFunnel": {"hydra-mac.tail1234.ts.net:443": true},
            "Web": {"hydra-mac.tail1234.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:8080"}}}}
        }"#;
        let (funnel, targets) = parse_serve_status_json(serve_json).unwrap();
        assert!(funnel);
        assert_eq!(
            targets.get("hydra-mac.tail1234.ts.net:443/").map(String::as_str),
            Some("http://127.0.0.1:8080")
        );

        let auth = extract_tailscale_serve_auth_url(
            "Serve is not enabled on your tailnet.\nTo enable, visit:\n  https://login.tailscale.com/f/serve?node=n12345abc\n",
        );
        assert_eq!(
            auth.as_deref(),
            Some("https://login.tailscale.com/f/serve?node=n12345abc")
        );
        assert!(extract_tailscale_serve_auth_url("visit https://evil.com/f/serve?node=1").is_none());
    }

    #[test]
    fn test_tailscale_serve_mutators_fail_closed_in_sandbox_test_mode() {
        let cfg_err = configure_tailscale_serve_https(443, "http://127.0.0.1:8080").unwrap_err();
        assert!(cfg_err.contains("disabled in sandbox/test mode"));

        let dis_err = disable_tailscale_serve_https(443, 8080).unwrap_err();
        assert!(dis_err.contains("disabled in sandbox/test mode"));
    }

    #[test]
    fn test_is_expected_hydra_loopback_target_and_route_matching() {
        assert!(is_expected_hydra_loopback_target("http://127.0.0.1:8080", 8080));
        assert!(is_expected_hydra_loopback_target("http://localhost:8080/", 8080));
        assert!(is_expected_hydra_loopback_target("http://[::1]:8080", 8080));

        assert!(!is_expected_hydra_loopback_target("http://127.0.0.1:9000", 8080));
        assert!(!is_expected_hydra_loopback_target("http://192.168.1.5:8080", 8080));
        assert!(!is_expected_hydra_loopback_target("https://127.0.0.1:8080", 8080));
        assert!(!is_expected_hydra_loopback_target("http://127.0.0.1:8080/api", 8080));
    }

    #[cfg(unix)]
    #[test]
    fn test_disable_tailscale_serve_precise_protocol_refuses_foreign_and_verifies_removal() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("hydra-ts-dis-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let state_file = dir.join("serve-state.json");
        let args_log = dir.join("args.log");
        let mock_ts = dir.join("mock-tailscale");

        let script = format!(
            r#"#!/bin/sh
echo "$@" >> "{args_log}"
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  printf '{{"BackendState":"Running","Self":{{"ID":"s1","HostName":"mac","DNSName":"mac.tail1234.ts.net.","TailscaleIPs":["100.64.0.1"],"OS":"macOS","Online":true}}}}\n'
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then
  cat "{state_file}"
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "--https=443" ] && [ "$3" = "off" ]; then
  if [ -f "{dir}/fail-off" ]; then
    echo "permission denied" >&2
    exit 1
  fi
  if [ ! -f "{dir}/keep-route" ]; then
    printf '{{}}\n' > "{state_file}"
  fi
  exit 0
fi
echo "unexpected args: $@" >&2
exit 2
"#,
            args_log = args_log.display(),
            state_file = state_file.display(),
            dir = dir.display()
        );
        fs::write(&mock_ts, script).unwrap();
        fs::set_permissions(&mock_ts, fs::Permissions::from_mode(0o700)).unwrap();

        // 1. No mapping -> idempotent no-op.
        fs::write(&state_file, "{}\n").unwrap();
        let res = disable_tailscale_serve_https_with_bin(Some(&mock_ts), 443, 8080).unwrap();
        assert!(!res.disabled);
        assert!(res.already_absent);

        // 2. Foreign upstream mapping (non-Hydra port 3000) -> REFUSED!
        fs::write(
            &state_file,
            r#"{"Web":{"mac.tail1234.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3000"}}}}}"#,
        )
        .unwrap();
        let err = disable_tailscale_serve_https_with_bin(Some(&mock_ts), 443, 8080).unwrap_err();
        assert!(err.contains("Refusing to disable"));

        // 3. Matching Hydra upstream -> runs ONLY `serve --https=443 off` and post-verifies removal.
        fs::write(
            &state_file,
            r#"{"Web":{"mac.tail1234.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8080"}}}}}"#,
        )
        .unwrap();
        let res = disable_tailscale_serve_https_with_bin(Some(&mock_ts), 443, 8080).unwrap();
        assert!(res.disabled);
        assert!(!res.already_absent);
        assert_eq!(res.removed_target.as_deref(), Some("http://127.0.0.1:8080"));
        let logged = fs::read_to_string(&args_log).unwrap();
        assert!(logged.contains("serve --https=443 off"));
        assert!(!logged.contains("reset"));

        // 4. Post-verification catches lingering route -> Fail-Closed with manual command hint.
        fs::write(&state_file, r#"{"Web":{"mac.tail1234.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8080"}}}}}"#).unwrap();
        fs::write(dir.join("keep-route"), "1").unwrap();
        let still_err = disable_tailscale_serve_https_with_bin(Some(&mock_ts), 443, 8080).unwrap_err();
        assert!(still_err.contains("tailscale serve --https=443 off"));
        let _ = fs::remove_file(dir.join("keep-route"));

        // 5. Failed off command -> Fail-Closed with manual command hint.
        fs::write(dir.join("fail-off"), "1").unwrap();
        let fail_err = disable_tailscale_serve_https_with_bin(Some(&mock_ts), 443, 8080).unwrap_err();
        assert!(fail_err.contains("tailscale serve --https=443 off"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_tailscale_command_sets_be_cli_env() {
        let cmd = tailscale_command(Path::new("/Applications/Tailscale.app/Contents/MacOS/Tailscale"));
        let envs: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|val| val.to_string_lossy().into_owned())))
            .collect();
        assert!(
            envs.iter().any(|(k, v)| k == "TAILSCALE_BE_CLI" && v.as_deref() == Some("1")),
            "expected TAILSCALE_BE_CLI=1 in tailscale_command env, got {:?}",
            envs
        );
    }
}
