use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::security::{
    sanitized_command, validate_loopback_http_target, validate_tailscale_guide_url,
};
use crate::system::find_tailscale_binary;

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

    let output = match sanitized_command(&bin).args(["status", "--json"]).output() {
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
        if let Ok(serve_out) = sanitized_command(&bin)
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
pub fn configure_tailscale_serve_https(
    https_port: u16,
    local_target: &str,
) -> Result<TailscaleStatus, String> {
    if https_port == 0 {
        return Err("HTTPS port must be between 1 and 65535".to_string());
    }
    let clean_target = validate_loopback_http_target(local_target)?;
    let bin: PathBuf = find_tailscale_binary()
        .ok_or_else(|| "Tailscale CLI not found; install Tailscale first".to_string())?;

    let https_flag = format!("--https={https_port}");
    let out = sanitized_command(&bin)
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
}
