use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::security::{
    has_control_chars, validate_allowed_root_syntax, validate_cli_arg, validate_pinned_hub_origin,
    validate_proxy_url, zeroize_string,
};

pub const MAX_ENROLL_PASTE_BYTES: usize = 16 * 1024;

pub const ALLOWED_HUB_TRANSPORTS: &[&str] = &["direct", "proxy", "tailscale_uds"];

/// Sanitized, IPC-safe preview returned to the WebView.
/// NEVER echoes the raw pairing token back to callers or logs.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ParsedEnrollCommand {
    pub recognized: bool,
    pub hub_url: String,
    pub is_non_tailscale_warning: bool,
    pub owner_pubkey: String,
    pub has_pairing_token: bool,
    pub token_preview: String,
    pub sanitized_command: String,
    pub machine_name: Option<String>,
    pub allowed_roots: Vec<String>,
    pub hub_transport: Option<String>,
    pub hub_proxy: Option<String>,
    pub tailscale_socket: Option<String>,
    pub missing_fields: Vec<String>,
    pub warnings: Vec<String>,
}

/// Internal parsed result holding the sensitive pairing token strictly in Rust RAM,
/// automatically zeroized on Drop.
#[derive(Debug, Default)]
pub struct ParsedEnrollCommandInternal {
    pub preview: ParsedEnrollCommand,
    pub pairing_token: String,
}

impl Drop for ParsedEnrollCommandInternal {
    fn drop(&mut self) {
        zeroize_string(&mut self.pairing_token);
    }
}

/// Redacts a pairing token for UI display and paste-box masking (shoulder-surf defense).
pub fn redact_pairing_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    for prefix in ["actrl_pair_", "hydra_pair_"] {
        if trimmed.starts_with(prefix) {
            return format!("{prefix}••••••••");
        }
    }
    if trimmed.len() > 6 {
        let prefix: String = trimmed.chars().take(4).collect();
        format!("{prefix}••••••••")
    } else {
        "••••••••".to_string()
    }
}

/// Unwraps POSIX (`\` + newline), Windows CMD (`^` + newline), and PowerShell (`` ` `` + newline)
/// line continuations without ever invoking any shell.
fn unwrap_line_continuations(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let chars: Vec<char> = normalized.chars().collect();
    let mut out = String::with_capacity(normalized.len());
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if matches!(ch, '\\' | '^' | '`') {
            let mut j = i + 1;
            while j < chars.len() && matches!(chars[j], ' ' | '\t') {
                j += 1;
            }
            if j < chars.len() && chars[j] == '\n' {
                out.push(' ');
                i = j + 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Token {
    value: String,
    was_quoted: bool,
}

/// Pure zero-shell state-machine tokenizer.
/// - Handles single quotes (verbatim, POSIX `'\''` concatenation) and double quotes (`\"`).
/// - Preserves Windows backslashes in unquoted paths like `C:\Users\alice\code` (only treats
///   `\` outside quotes as escape before whitespace or quote).
/// - Rejects unclosed quotes and unquoted shell chaining metacharacters (`;`, `|`, `&`, `$(`, `` ` ``).
fn tokenize_command(input: &str) -> Result<Vec<Token>, String> {
    let mut tokens: Vec<Token> = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut cur_quoted = false;
    let mut quote: Option<char> = None;

    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        match quote {
            Some('\'') => {
                if ch == '\'' {
                    quote = None;
                } else {
                    cur.push(ch);
                }
                i += 1;
            }
            Some('"') => {
                if ch == '"' {
                    quote = None;
                    i += 1;
                } else if ch == '\\' && i + 1 < chars.len() && matches!(chars[i + 1], '"' | '\\') {
                    cur.push(chars[i + 1]);
                    i += 2;
                } else {
                    cur.push(ch);
                    i += 1;
                }
            }
            None => {
                if ch.is_whitespace() {
                    if in_token {
                        tokens.push(Token {
                            value: std::mem::take(&mut cur),
                            was_quoted: cur_quoted,
                        });
                        in_token = false;
                        cur_quoted = false;
                    }
                    i += 1;
                } else if ch == '\'' || ch == '"' {
                    quote = Some(ch);
                    in_token = true;
                    cur_quoted = true;
                    i += 1;
                } else if ch == '\\'
                    && i + 1 < chars.len()
                    && (chars[i + 1].is_whitespace() || matches!(chars[i + 1], '\'' | '"'))
                {
                    in_token = true;
                    cur.push(chars[i + 1]);
                    i += 2;
                } else if matches!(ch, ';' | '|' | '&' | '`')
                    || (ch == '$' && i + 1 < chars.len() && chars[i + 1] == '(')
                {
                    return Err(format!(
                        "Refusing pasted command containing unquoted shell operator '{ch}'"
                    ));
                } else {
                    in_token = true;
                    cur.push(ch);
                    i += 1;
                }
            }
            _ => unreachable!(),
        }
    }

    if let Some(q) = quote {
        return Err(format!("Unclosed {q} quote in pasted command"));
    }
    if in_token {
        tokens.push(Token {
            value: cur,
            was_quoted: cur_quoted,
        });
    }

    Ok(tokens)
}

fn is_known_binary_token(tok: &str) -> bool {
    let normalized = tok.trim().replace('\\', "/");
    let base = normalized
        .rsplit('/')
        .next()
        .unwrap_or(&normalized)
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "agent-server"
            | "agent-server.exe"
            | "hydra-agent-server"
            | "hydra-agent-server.exe"
            | "hydra-agent"
            | "hydra-agent.exe"
            | "hydra"
            | "hydra.exe"
    )
}

fn select_command_line(unwrapped: &str) -> String {
    let lines: Vec<&str> = unwrapped
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() <= 1 {
        return strip_shell_prompt_prefix(lines.first().copied().unwrap_or(""));
    }

    // Prefer the line that explicitly looks like an enroll/setup command with `--hub`,
    // and join any immediately following `--flag` continuation lines cleanly.
    if let Some(start_idx) = lines
        .iter()
        .position(|l| l.contains("--hub") || l.contains("agent-server") || l.contains("hydra-agent"))
    {
        let mut collected = vec![strip_shell_prompt_prefix(lines[start_idx])];
        for line in &lines[start_idx + 1..] {
            let next = strip_shell_prompt_prefix(line);
            if next.starts_with("--") {
                collected.push(next);
            } else {
                break;
            }
        }
        return collected.join(" ");
    }

    // Fallback: join remaining lines cleanly.
    lines
        .into_iter()
        .map(strip_shell_prompt_prefix)
        .collect::<Vec<_>>()
        .join(" ")
}

fn strip_shell_prompt_prefix(line: &str) -> String {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("$ ") {
        return rest.trim().to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("# ") {
        return rest.trim().to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("> ") {
        return rest.trim().to_string();
    }
    // PowerShell prompt like `PS C:\Users\alice> agent-server enroll ...`
    if trimmed.starts_with("PS ") {
        if let Some(idx) = trimmed.find("> ") {
            return trimmed[idx + 2..].trim().to_string();
        }
    }
    trimmed.to_string()
}

/// Strictly parses a pasted Hydra Hub enrollment command without any shell execution (`[W-ENROLL-1]`).
/// Validates Hub URL (rejects non-loopback `http://` & embedded credentials), allowlisted flags,
/// workspace roots syntax, and optional proxy URL; masks any token in `sanitized_command`.
pub fn parse_enroll_command_internal(raw: &str) -> Result<ParsedEnrollCommandInternal, String> {
    if raw.len() > MAX_ENROLL_PASTE_BYTES {
        return Err(format!(
            "Pasted command exceeds {} byte safety limit",
            MAX_ENROLL_PASTE_BYTES
        ));
    }
    if raw.bytes().any(|b| b == 0 || (b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t'))) {
        return Err("Pasted command contains forbidden control characters".to_string());
    }

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Paste an enrollment command from your Hydra Hub first".to_string());
    }

    let unwrapped = unwrap_line_continuations(trimmed);
    let candidate_line = select_command_line(&unwrapped);
    let tokens = tokenize_command(&candidate_line)?;
    if tokens.is_empty() {
        return Err("No enrollment parameters found in pasted text".to_string());
    }

    let mut idx = 0;
    let mut saw_command_prefix = false;
    if is_known_binary_token(&tokens[idx].value) {
        saw_command_prefix = true;
        idx += 1;
        if idx < tokens.len()
            && matches!(tokens[idx].value.as_str(), "enroll" | "setup")
            && !tokens[idx].was_quoted
        {
            idx += 1;
        }
    } else if tokens[idx].value == "enroll" && !tokens[idx].was_quoted {
        saw_command_prefix = true;
        idx += 1;
    }

    let mut hub_raw = String::new();
    let mut owner_fp_raw = String::new();
    let mut token_raw = String::new();
    let mut machine_name: Option<String> = None;
    let mut allowed_roots: Vec<String> = Vec::new();
    let mut hub_transport: Option<String> = None;
    let mut hub_proxy: Option<String> = None;
    let mut tailscale_socket: Option<String> = None;
    let mut warnings: Vec<String> = Vec::new();
    let mut recognized_flag_count = 0usize;

    while idx < tokens.len() {
        let tok = &tokens[idx].value;
        if !tok.starts_with("--") {
            return Err(format!(
                "Unexpected argument '{}' in pasted enrollment command",
                tok
            ));
        }

        let (flag_name, inline_val) = match tok.split_once('=') {
            Some((f, v)) => (f, Some(v.to_string())),
            None => (tok.as_str(), None),
        };

        // Boolean flags allowed from Hub rootless wizard commands.
        if flag_name == "--rootless" {
            if inline_val.is_some() {
                return Err("--rootless does not accept a value".to_string());
            }
            recognized_flag_count += 1;
            idx += 1;
            continue;
        }

        let take_value = |inline: Option<String>,
                          tokens: &[Token],
                          i: &mut usize,
                          flag: &str|
         -> Result<String, String> {
            if let Some(v) = inline {
                *i += 1;
                Ok(v)
            } else if *i + 1 < tokens.len() {
                let v = tokens[*i + 1].value.clone();
                *i += 2;
                Ok(v)
            } else {
                Err(format!("Flag {flag} is missing its value"))
            }
        };

        match flag_name {
            "--hub" => {
                hub_raw = take_value(inline_val, &tokens, &mut idx, "--hub")?;
                recognized_flag_count += 1;
            }
            "--owner-pubkey" => {
                owner_fp_raw = take_value(inline_val, &tokens, &mut idx, "--owner-pubkey")?;
                recognized_flag_count += 1;
            }
            "--token" => {
                token_raw = take_value(inline_val, &tokens, &mut idx, "--token")?;
                recognized_flag_count += 1;
            }
            "--name" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--name")?;
                machine_name = Some(validate_cli_arg("machine_name", &val)?);
                recognized_flag_count += 1;
            }
            "--allowed-roots" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--allowed-roots")?;
                for part in val.split(',') {
                    let clean = part.trim();
                    if clean.is_empty() {
                        continue;
                    }
                    validate_allowed_root_syntax(clean)?;
                    if !allowed_roots.iter().any(|r| r == clean) {
                        allowed_roots.push(clean.to_string());
                    }
                }
                recognized_flag_count += 1;
            }
            "--hub-transport" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--hub-transport")?;
                let norm = validate_cli_arg("hub_transport", &val)?.to_ascii_lowercase();
                if !ALLOWED_HUB_TRANSPORTS.contains(&norm.as_str()) {
                    return Err(format!(
                        "Unsupported --hub-transport '{norm}' (expected direct, proxy, or tailscale_uds)"
                    ));
                }
                if cfg!(windows) && norm == "tailscale_uds" {
                    return Err(
                        "tailscale_uds transport is only supported on rootless Linux; use direct Tailscale on Windows"
                            .to_string(),
                    );
                }
                hub_transport = Some(norm);
                recognized_flag_count += 1;
            }
            "--hub-proxy" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--hub-proxy")?;
                hub_proxy = Some(validate_proxy_url(&val)?);
                recognized_flag_count += 1;
            }
            "--tailscale-socket" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--tailscale-socket")?;
                let clean = validate_cli_arg("tailscale_socket", &val)?;
                if has_control_chars(&clean) {
                    return Err("tailscale_socket contains control characters".to_string());
                }
                tailscale_socket = Some(clean);
                recognized_flag_count += 1;
            }
            "--token-file" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--token-file")?;
                if val.trim() != "-" {
                    warnings.push(
                        "Ignored --token-file path; paste the one-time pairing token directly into the app"
                            .to_string(),
                    );
                }
                recognized_flag_count += 1;
            }
            "--role" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--role")?;
                if val.trim() != "worker" {
                    return Err(format!("Unsupported --role '{val}' (expected worker)"));
                }
                recognized_flag_count += 1;
            }
            "--config-dir" | "--tailscale-bin" => {
                let _ = take_value(inline_val, &tokens, &mut idx, flag_name)?;
                warnings.push(format!(
                    "Ignored {flag_name} for desktop security; managed automatically by Hydra"
                ));
            }
            other => {
                return Err(format!("Unsupported flag '{other}' in enrollment command"));
            }
        }
    }

    if !saw_command_prefix && recognized_flag_count == 0 {
        return Err("Unrecognized enrollment command format".to_string());
    }

    let mut missing_fields = Vec::new();
    let (hub_url, is_non_tailscale_warning) = if hub_raw.trim().is_empty() {
        missing_fields.push("hub_url".to_string());
        (String::new(), false)
    } else {
        validate_pinned_hub_origin(&hub_raw)?
    };

    let owner_pubkey = if owner_fp_raw.trim().is_empty() {
        missing_fields.push("owner_pubkey".to_string());
        String::new()
    } else {
        validate_cli_arg("owner_pubkey", &owner_fp_raw)?
    };

    let pairing_token = if token_raw.trim().is_empty() {
        missing_fields.push("pairing_token".to_string());
        String::new()
    } else {
        validate_cli_arg("pairing_token", &token_raw)?
    };

    // Zeroize temporary raw copy immediately.
    zeroize_string(&mut token_raw);

    let has_pairing_token = !pairing_token.is_empty();
    let token_preview = if has_pairing_token {
        redact_pairing_token(&pairing_token)
    } else {
        String::new()
    };

    let sanitized_command = if has_pairing_token {
        trimmed.replace(&pairing_token, &token_preview)
    } else {
        trimmed.to_string()
    };

    // Also normalize allowed_roots check if any non-empty root looks invalid.
    for root in &allowed_roots {
        if Path::new(root).as_os_str().is_empty() {
            return Err("Empty workspace root in --allowed-roots".to_string());
        }
    }

    Ok(ParsedEnrollCommandInternal {
        preview: ParsedEnrollCommand {
            recognized: recognized_flag_count > 0,
            hub_url,
            is_non_tailscale_warning,
            owner_pubkey,
            has_pairing_token,
            token_preview,
            sanitized_command,
            machine_name,
            allowed_roots,
            hub_transport,
            hub_proxy,
            tailscale_socket,
            missing_fields,
            warnings,
        },
        pairing_token,
    })
}

/// IPC-facing parser returning only the sanitized preview (zero raw token returned).
pub fn parse_enroll_command_preview(raw: &str) -> Result<ParsedEnrollCommand, String> {
    let parsed = parse_enroll_command_internal(raw)?;
    Ok(parsed.preview.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_standard_hub_copy_command_and_redact_token() {
        let cmd = "agent-server enroll --hub https://hydra-mac.tail1234.ts.net --token actrl_pair_0123456789abcdef0123456789abcdef --owner-pubkey ed25519:deadbeef01234567";
        let res = parse_enroll_command_internal(cmd).unwrap();
        assert!(res.preview.recognized);
        assert_eq!(res.preview.hub_url, "https://hydra-mac.tail1234.ts.net");
        assert!(!res.preview.is_non_tailscale_warning);
        assert_eq!(res.preview.owner_pubkey, "ed25519:deadbeef01234567");
        assert!(res.preview.has_pairing_token);
        assert_eq!(res.preview.token_preview, "actrl_pair_••••••••");
        assert_eq!(
            res.pairing_token,
            "actrl_pair_0123456789abcdef0123456789abcdef"
        );
        assert!(!res.preview.sanitized_command.contains("0123456789abcdef"));
        assert!(res.preview.sanitized_command.contains("actrl_pair_••••••••"));
        assert!(res.preview.missing_fields.is_empty());
    }

    #[test]
    fn test_parse_windows_exe_continuations_quotes_and_optional_flags() {
        let cmd = "PS C:\\Users\\alice> hydra-agent-server.exe enroll `\n  --hub='https://hub.example.com:8443/app' ^\n  --token=actrl_pair_secret999 \\\n  --owner-pubkey \"SHA256:abcdef123456\" --name My-Win-PC --allowed-roots \"C:\\Users\\alice\\code,D:\\work\" --hub-transport proxy --hub-proxy http://127.0.0.1:7890";
        let res = parse_enroll_command_internal(cmd).unwrap();
        assert_eq!(res.preview.hub_url, "https://hub.example.com:8443");
        assert!(res.preview.is_non_tailscale_warning);
        assert_eq!(res.preview.owner_pubkey, "SHA256:abcdef123456");
        assert_eq!(res.preview.machine_name.as_deref(), Some("My-Win-PC"));
        assert_eq!(
            res.preview.allowed_roots,
            vec!["C:\\Users\\alice\\code", "D:\\work"]
        );
        assert_eq!(res.preview.hub_transport.as_deref(), Some("proxy"));
        assert_eq!(
            res.preview.hub_proxy.as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert!(!res.preview.sanitized_command.contains("secret999"));

        // Also support multi-line wrapped commands without explicit continuation characters.
        let wrapped = "Owner key fingerprint: ed25519:abc\n$ agent-server enroll --hub https://hub.tail1234.ts.net\n  --token actrl_pair_wrap123\n  --owner-pubkey ed25519:abc";
        let wres = parse_enroll_command_internal(wrapped).unwrap();
        assert_eq!(wres.preview.hub_url, "https://hub.tail1234.ts.net");
        assert_eq!(wres.preview.owner_pubkey, "ed25519:abc");
        assert!(wres.preview.has_pairing_token);
        assert!(!wres.preview.sanitized_command.contains("wrap123"));
    }

    #[test]
    fn test_parse_rootless_command_flags_missing_token() {
        let cmd = "agent-server enroll --hub 'https://mac.tail1234.ts.net' --owner-pubkey 'ed25519:abcd1234' --hub-transport tailscale_uds --tailscale-socket \"/home/alice/.hydra/ts/tailscaled.sock\" --token-file -";
        let res = parse_enroll_command_internal(cmd).unwrap();
        assert_eq!(res.preview.hub_url, "https://mac.tail1234.ts.net");
        assert_eq!(res.preview.owner_pubkey, "ed25519:abcd1234");
        assert!(!res.preview.has_pairing_token);
        assert_eq!(res.preview.missing_fields, vec!["pairing_token"]);
        assert_eq!(res.preview.hub_transport.as_deref(), Some("tailscale_uds"));
    }

    #[test]
    fn test_rejects_security_violations_non_loopback_http_creds_shell_ops_and_bad_roots() {
        // Non-loopback HTTP must be rejected ([W-ENROLL-1]).
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub http://100.64.0.1:8080 --token actrl_pair_123 --owner-pubkey ed25519:abc"
        )
        .is_err());

        // Loopback HTTP is allowed.
        let local = parse_enroll_command_internal(
            "agent-server enroll --hub http://127.0.0.1:8080 --token actrl_pair_123 --owner-pubkey ed25519:abc",
        )
        .unwrap();
        assert_eq!(local.preview.hub_url, "http://127.0.0.1:8080");

        // Embedded credentials in Hub URL must be rejected.
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://user:pass@hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc"
        )
        .is_err());

        // Shell chaining metacharacters outside quotes must be rejected.
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123; rm -rf /"
        )
        .is_err());
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://hub.tail1234.ts.net --token $(whoami)"
        )
        .is_err());

        // Drive root / Unix root / UNC root in --allowed-roots must be rejected.
        for bad_root in ["/", "C:\\", "C:", "C:rel", "\\\\attacker\\share", "C:\\work:ads"] {
            let cmd = format!(
                "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc --allowed-roots \"{bad_root}\""
            );
            assert!(
                parse_enroll_command_internal(&cmd).is_err(),
                "expected bad root rejected: {bad_root}"
            );
        }

        // Unknown flags must be rejected fail-closed.
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://hub.tail1234.ts.net --evil-flag 1"
        )
        .is_err());
    }
}
