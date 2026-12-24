use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::security::{
    redact_proxy_url, validate_allowed_root_syntax, validate_cli_arg, validate_enroll_proxy_url,
    validate_pinned_hub_origin, validate_tailscale_socket_path, zeroize_string, ZeroizeSecretGuard,
};

pub const MAX_ENROLL_PASTE_BYTES: usize = 16 * 1024;

pub const ALLOWED_HUB_TRANSPORTS: &[&str] = &["direct", "proxy", "tailscale_uds"];

/// Sanitized, IPC-safe preview returned to the WebView.
/// NEVER echoes the raw pairing token or proxy credentials back to callers or logs.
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

/// Defense-in-depth redaction for any raw text (including error/duplicate-token paths):
/// masks every explicit token, every `actrl_pair_*`/`hydra_pair_*` literal, every `--token`
/// argument value, and any embedded proxy URL credentials.
pub fn redact_secrets_in_text(raw: &str, explicit_tokens: &[ZeroizeSecretGuard]) -> String {
    let mut out = raw.to_string();
    for tok in explicit_tokens {
        let s = tok.as_str().trim();
        if !s.is_empty() {
            out = out.replace(s, &redact_pairing_token(s));
        }
    }
    for prefix in ["actrl_pair_", "hydra_pair_"] {
        out = mask_prefixed_literals(&out, prefix);
    }
    out = mask_flag_values(&out, "--token");
    out = mask_proxy_userinfo_in_text(&out);
    out
}

fn is_token_delim(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '\'' | '"' | ';' | '|' | '&' | '<' | '>' | '`')
}

fn mask_prefixed_literals(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + prefix.len()..];
        let end = after.find(is_token_delim).unwrap_or(after.len());
        let val = &after[..end];
        if val == "••••••••" || val.is_empty() {
            out.push_str(prefix);
            out.push_str(val);
        } else {
            out.push_str(prefix);
            out.push_str("••••••••");
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn mask_flag_values(input: &str, flag: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if input[i..].starts_with(flag)
            && (i == 0 || bytes[i - 1].is_ascii_whitespace())
        {
            let after_idx = i + flag.len();
            if after_idx < bytes.len() {
                let sep = bytes[after_idx];
                if sep == b'=' || sep.is_ascii_whitespace() {
                    out.push_str(flag);
                    let mut j = after_idx;
                    if sep == b'=' {
                        out.push('=');
                        j += 1;
                    } else {
                        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                            out.push(bytes[j] as char);
                            j += 1;
                        }
                    }
                    if j < bytes.len() {
                        let rest = &input[j..];
                        if let Some(q) = rest.chars().next().filter(|c| *c == '\'' || *c == '"') {
                            out.push(q);
                            let inner = &rest[q.len_utf8()..];
                            if let Some(close_idx) = inner.find(q) {
                                let inner_val = &inner[..close_idx];
                                out.push_str(&redact_pairing_token(inner_val));
                                out.push(q);
                                i = j + q.len_utf8() + close_idx + q.len_utf8();
                                continue;
                            } else {
                                out.push_str("••••••••");
                                return out;
                            }
                        } else {
                            let end = rest.find(is_token_delim).unwrap_or(rest.len());
                            let val = &rest[..end];
                            if !val.is_empty() && !val.starts_with("--") {
                                out.push_str(&redact_pairing_token(val));
                                i = j + end;
                                continue;
                            }
                        }
                    }
                    i = j;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn mask_proxy_userinfo_in_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let schemes = ["http://", "https://", "socks5://", "socks5h://"];
    while let Some((idx, _scheme)) = schemes
        .iter()
        .filter_map(|s| rest.find(s).map(|pos| (pos, *s)))
        .min_by_key(|(pos, _)| *pos)
    {
        out.push_str(&rest[..idx]);
        let url_start = &rest[idx..];
        let end = url_start.find(is_token_delim).unwrap_or(url_start.len());
        let candidate = &url_start[..end];
        if candidate.contains('@') {
            out.push_str(&redact_proxy_url(candidate));
        } else {
            out.push_str(candidate);
        }
        rest = &url_start[end..];
    }
    out.push_str(rest);
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ValidatedTransportBinding {
    pub hub_transport: Option<String>,
    pub hub_proxy: Option<String>,
    pub tailscale_socket: Option<String>,
}

/// Validates mode-to-field binding and OS platform constraints for optional enrollment transport fields (`[MF-3]`).
pub fn validate_transport_binding_for_platform(
    hub_transport: Option<&str>,
    hub_proxy: Option<&str>,
    tailscale_socket: Option<&str>,
    target_os: &str,
    check_existing_symlink: bool,
) -> Result<ValidatedTransportBinding, String> {
    let norm_transport = match hub_transport.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let norm = validate_cli_arg("hub_transport", raw)?.to_ascii_lowercase();
            if !ALLOWED_HUB_TRANSPORTS.contains(&norm.as_str()) {
                return Err(format!(
                    "Unsupported hub_transport '{norm}' (expected direct, proxy, or tailscale_uds)"
                ));
            }
            if norm == "tailscale_uds" && target_os != "linux" {
                return Err(
                    "tailscale_uds transport is only supported on rootless Linux".to_string(),
                );
            }
            Some(norm)
        }
        None => None,
    };

    let clean_proxy = match hub_proxy.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if norm_transport.as_deref() != Some("proxy") {
                return Err(
                    "hub_proxy is only permitted when hub_transport is set to 'proxy'".to_string(),
                );
            }
            Some(validate_enroll_proxy_url(raw)?)
        }
        None => None,
    };

    let clean_socket = match tailscale_socket.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if target_os != "linux" || norm_transport.as_deref() != Some("tailscale_uds") {
                return Err(
                    "tailscale_socket is only permitted on Linux when hub_transport is set to 'tailscale_uds'"
                        .to_string(),
                );
            }
            Some(validate_tailscale_socket_path(raw, check_existing_symlink)?)
        }
        None => None,
    };

    Ok(ValidatedTransportBinding {
        hub_transport: norm_transport,
        hub_proxy: clean_proxy,
        tailscale_socket: clean_socket,
    })
}

/// Unwraps POSIX (`\` + newline), Windows CMD (`^` + newline), and PowerShell (`` ` `` + newline)
/// line continuations without ever invoking any shell.
fn unwrap_line_continuations(raw: &str) -> ZeroizeSecretGuard {
    let normalized = ZeroizeSecretGuard(raw.replace("\r\n", "\n").replace('\r', "\n"));
    let chars: Vec<char> = normalized.as_str().chars().collect();
    let mut out = String::with_capacity(normalized.0.len());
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
    ZeroizeSecretGuard(out)
}

#[derive(Debug, PartialEq, Eq)]
struct Token {
    value: String,
    was_quoted: bool,
}

impl Drop for Token {
    fn drop(&mut self) {
        zeroize_string(&mut self.value);
    }
}

/// Pure zero-shell state-machine tokenizer.
/// - Handles single quotes (verbatim, POSIX `'\''` concatenation) and double quotes (verbatim so
///   Windows paths like `"C:\Users\alice\code\"`, `"C:\"`, and UNC `"\\server\share"` are never mangled).
/// - Preserves Windows backslashes in unquoted paths like `C:\Users\alice\code`.
/// - Rejects unclosed quotes and unquoted shell operators (`;`, `|`, `&`, `<`, `>`, `` ` ``, `$(`).
fn tokenize_command(input: &str) -> Result<Vec<Token>, String> {
    let mut tokens: Vec<Token> = Vec::new();
    let mut cur = ZeroizeSecretGuard(String::new());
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
                    cur.0.push(ch);
                }
                i += 1;
            }
            Some('"') => {
                if ch == '"' {
                    quote = None;
                } else {
                    cur.0.push(ch);
                }
                i += 1;
            }
            None => {
                if ch.is_whitespace() {
                    if in_token {
                        tokens.push(Token {
                            value: std::mem::take(&mut cur.0),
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
                    cur.0.push(chars[i + 1]);
                    i += 2;
                } else if matches!(ch, ';' | '|' | '&' | '<' | '>' | '`')
                    || (ch == '$' && i + 1 < chars.len() && chars[i + 1] == '(')
                {
                    return Err(format!(
                        "Refusing pasted command containing unquoted shell operator '{ch}'"
                    ));
                } else {
                    in_token = true;
                    cur.0.push(ch);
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
            value: std::mem::take(&mut cur.0),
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

fn is_known_readonly_header_line(line: &str) -> bool {
    let lower = line.trim().to_ascii_lowercase();
    lower.starts_with("owner key fingerprint:") || line.trim().starts_with("Owner 公钥指纹")
}

fn strip_shell_prompt_prefix(line: &str) -> String {
    let trimmed = line.trim();
    if let Some(rest) = trimmed.strip_prefix("$ ") {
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

/// Selects the enrollment command from unwrapped lines while NEVER silently discarding trailing
/// non-flag lines (`[MF-4]`): skips only known read-only Hub modal header lines before the command
/// and requires every line after the command start to begin with `--`.
fn select_command_line(unwrapped: &str) -> Result<ZeroizeSecretGuard, String> {
    let lines: Vec<&str> = unwrapped
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return Ok(ZeroizeSecretGuard(String::new()));
    }

    let mut start_idx = 0;
    while start_idx < lines.len() && is_known_readonly_header_line(lines[start_idx]) {
        start_idx += 1;
    }
    if start_idx >= lines.len() {
        return Err("No enrollment command found after header line".to_string());
    }

    let first = strip_shell_prompt_prefix(lines[start_idx]);
    let mut collected = vec![first];
    for line in &lines[start_idx + 1..] {
        let next = strip_shell_prompt_prefix(line);
        if next.starts_with("--") {
            collected.push(next);
        } else {
            return Err(
                "Refusing pasted text with unexpected trailing line after enrollment command"
                    .to_string(),
            );
        }
    }
    Ok(ZeroizeSecretGuard(collected.join(" ")))
}

/// Strictly parses a pasted Hydra Hub enrollment command without any shell execution (`[W-ENROLL-1]`).
/// Validates Hub URL (rejects non-loopback `http://` & embedded credentials), allowlisted flags,
/// mode-bound transport/proxy/socket parameters, workspace roots syntax, and zeroizes all
/// intermediate secret strings on every exit path.
pub fn parse_enroll_command_internal(raw: &str) -> Result<ParsedEnrollCommandInternal, String> {
    parse_enroll_command_internal_for_platform(raw, std::env::consts::OS)
}

pub fn parse_enroll_command_internal_for_platform(
    raw: &str,
    target_os: &str,
) -> Result<ParsedEnrollCommandInternal, String> {
    if raw.len() > MAX_ENROLL_PASTE_BYTES {
        return Err(format!(
            "Pasted command exceeds {} byte safety limit",
            MAX_ENROLL_PASTE_BYTES
        ));
    }
    if raw
        .bytes()
        .any(|b| b == 0 || (b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t')))
    {
        return Err("Pasted command contains forbidden control characters".to_string());
    }

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Paste an enrollment command from your Hydra Hub first".to_string());
    }

    let unwrapped = unwrap_line_continuations(trimmed);
    let candidate_line = select_command_line(unwrapped.as_str())?;
    let tokens = tokenize_command(candidate_line.as_str())?;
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
    let mut seen_tokens: Vec<ZeroizeSecretGuard> = Vec::new();
    let mut machine_name: Option<String> = None;
    let mut allowed_roots: Vec<String> = Vec::new();
    let mut hub_transport_raw: Option<String> = None;
    let mut hub_proxy_raw: Option<ZeroizeSecretGuard> = None;
    let mut tailscale_socket_raw: Option<String> = None;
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
                let next = &tokens[*i + 1];
                if !next.was_quoted && next.value.starts_with("--") {
                    return Err(format!("Flag {flag} is missing its value"));
                }
                let v = next.value.clone();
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
                let val = ZeroizeSecretGuard(take_value(inline_val, &tokens, &mut idx, "--token")?);
                if !seen_tokens.is_empty() {
                    return Err(
                        "Duplicate --token flag in pasted enrollment command".to_string()
                    );
                }
                seen_tokens.push(val);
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
                    if part.trim().is_empty() {
                        continue;
                    }
                    let validated = validate_allowed_root_syntax(part)?;
                    if !allowed_roots.iter().any(|r| r == &validated) {
                        allowed_roots.push(validated);
                    }
                }
                recognized_flag_count += 1;
            }
            "--hub-transport" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--hub-transport")?;
                hub_transport_raw = Some(val);
                recognized_flag_count += 1;
            }
            "--hub-proxy" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--hub-proxy")?;
                hub_proxy_raw = Some(ZeroizeSecretGuard(val));
                recognized_flag_count += 1;
            }
            "--tailscale-socket" => {
                let val = take_value(inline_val, &tokens, &mut idx, "--tailscale-socket")?;
                tailscale_socket_raw = Some(val);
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

    let transport_binding = validate_transport_binding_for_platform(
        hub_transport_raw.as_deref(),
        hub_proxy_raw.as_ref().map(ZeroizeSecretGuard::as_str),
        tailscale_socket_raw.as_deref(),
        target_os,
        false,
    )?;
    let ValidatedTransportBinding {
        hub_transport,
        hub_proxy,
        tailscale_socket,
    } = transport_binding;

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

    let pairing_token = match seen_tokens.first() {
        Some(tok_guard) if !tok_guard.as_str().trim().is_empty() => {
            validate_cli_arg("pairing_token", tok_guard.as_str())?
        }
        _ => {
            missing_fields.push("pairing_token".to_string());
            String::new()
        }
    };

    let has_pairing_token = !pairing_token.is_empty();
    let token_preview = if has_pairing_token {
        redact_pairing_token(&pairing_token)
    } else {
        String::new()
    };

    let sanitized_command = redact_secrets_in_text(trimmed, &seen_tokens);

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

        // Multi-line wrapped commands with known read-only header + `--flag` lines.
        let wrapped = "Owner key fingerprint: ed25519:abc\n$ agent-server enroll --hub https://hub.tail1234.ts.net\n  --token actrl_pair_wrap123\n  --owner-pubkey ed25519:abc";
        let wres = parse_enroll_command_internal(wrapped).unwrap();
        assert_eq!(wres.preview.hub_url, "https://hub.tail1234.ts.net");
        assert_eq!(wres.preview.owner_pubkey, "ed25519:abc");
        assert!(wres.preview.has_pairing_token);
        assert!(!wres.preview.sanitized_command.contains("wrap123"));
    }

    #[test]
    fn test_parse_rootless_command_linux_only_and_mode_bindings() {
        let cmd = "agent-server enroll --hub 'https://mac.tail1234.ts.net' --owner-pubkey 'ed25519:abcd1234' --hub-transport tailscale_uds --tailscale-socket \"/home/alice/.hydra/ts/tailscaled.sock\" --token-file -";
        let res = parse_enroll_command_internal_for_platform(cmd, "linux").unwrap();
        assert_eq!(res.preview.hub_url, "https://mac.tail1234.ts.net");
        assert_eq!(res.preview.owner_pubkey, "ed25519:abcd1234");
        assert!(!res.preview.has_pairing_token);
        assert_eq!(res.preview.missing_fields, vec!["pairing_token"]);
        assert_eq!(res.preview.hub_transport.as_deref(), Some("tailscale_uds"));
        assert_eq!(
            res.preview.tailscale_socket.as_deref(),
            Some("/home/alice/.hydra/ts/tailscaled.sock")
        );

        // Non-Linux hosts MUST reject tailscale_uds and tailscale_socket ([MF-3]).
        for os in ["macos", "windows"] {
            assert!(
                parse_enroll_command_internal_for_platform(cmd, os).is_err(),
                "expected tailscale_uds rejected on {os}"
            );
            assert!(
                parse_enroll_command_internal_for_platform(
                    "agent-server enroll --hub https://mac.tail1234.ts.net --owner-pubkey ed25519:abc --token actrl_pair_1 --tailscale-socket /tmp/ts.sock",
                    os,
                )
                .is_err(),
                "expected standalone tailscale_socket rejected on {os}"
            );
        }

        // hub_proxy without --hub-transport proxy MUST be rejected, and proxy with userinfo MUST be rejected.
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://mac.tail1234.ts.net --owner-pubkey ed25519:abc --token actrl_pair_1 --hub-proxy http://127.0.0.1:7890"
        )
        .is_err());
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://mac.tail1234.ts.net --owner-pubkey ed25519:abc --token actrl_pair_1 --hub-transport proxy --hub-proxy http://alice:secret@127.0.0.1:7890"
        )
        .is_err());
    }

    #[test]
    fn test_rejects_security_violations_trailing_lines_duplicate_tokens_and_redacts_fallback() {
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

        // Shell chaining and redirection operators outside quotes must be rejected ([MF-4]/[P1-4]).
        for malicious in [
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123; rm -rf /",
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_shell_inj_secret_888 --owner-pubkey ed25519:abcd1234 && rm -rf /",
            "agent-server enroll --hub https://hub.tail1234.ts.net --token $(whoami)",
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 > /tmp/pwn",
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 < /etc/passwd",
        ] {
            assert!(
                parse_enroll_command_internal(malicious).is_err(),
                "expected shell operator rejected: {malicious}"
            );
        }

        // Trailing non-flag malicious line MUST be rejected, never silently truncated ([MF-4]).
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc\nrm -rf / ; curl evil"
        )
        .is_err());

        // Leading comment mentioning agent-server must NOT be misparsed as command.
        assert!(parse_enroll_command_internal(
            "# Run agent-server on host\nagent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc"
        )
        .is_err());

        // Duplicate --token must be rejected ([MF-2]).
        assert!(parse_enroll_command_internal(
            "agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_one --token actrl_pair_two --owner-pubkey ed25519:abc"
        )
        .is_err());

        // Missing flag value before next `--flag` must fail cleanly (Nit 2).
        let missing_val = parse_enroll_command_internal(
            "agent-server enroll --hub https://hub.tail1234.ts.net --token --owner-pubkey ed25519:abc",
        )
        .unwrap_err();
        assert!(missing_val.contains("--token is missing its value"));

        // Fallback text redaction masks all tokens and proxy credentials even on malformed input ([MF-2]/[MF-3]).
        let redacted = redact_secrets_in_text(
            "agent-server enroll --token actrl_pair_1 --token actrl_pair_2 --hub-proxy http://bob:pw99@127.0.0.1:7890; rm -rf /",
            &[],
        );
        assert!(!redacted.contains("actrl_pair_1"));
        assert!(!redacted.contains("actrl_pair_2"));
        assert!(!redacted.contains("bob"));
        assert!(!redacted.contains("pw99"));

        // Double-quoted Windows trailing backslash & UNC paths must NOT trigger unclosed quote ([P2-1]).
        let valid_win_trailing = parse_enroll_command_internal(
            r#"agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc --allowed-roots "C:\Users\alice\code\""#,
        )
        .unwrap();
        assert_eq!(
            valid_win_trailing.preview.allowed_roots,
            vec![r#"C:\Users\alice\code\"#]
        );

        let drive_root_err = parse_enroll_command_internal(
            r#"agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc --allowed-roots "C:\""#,
        )
        .unwrap_err();
        assert!(
            drive_root_err.contains("unrestricted drive root"),
            "expected drive root error (not unclosed quote), got: {drive_root_err}"
        );

        let unc_err = parse_enroll_command_internal(
            r#"agent-server enroll --hub https://hub.tail1234.ts.net --token actrl_pair_123 --owner-pubkey ed25519:abc --allowed-roots "\\attacker\share""#,
        )
        .unwrap_err();
        assert!(
            unc_err.contains("UNC or device namespace path") && unc_err.contains(r#"\\attacker\share"#),
            "expected UNC error preserving raw path, got: {unc_err}"
        );

        // Drive root / Unix root / dot-root / UNC / ADS / reserved device in --allowed-roots must be rejected.
        for bad_root in [
            "/",
            "/./",
            "C:\\",
            "C:\\.\\",
            "C:",
            "C:rel",
            "\\\\attacker\\share",
            "C:\\work:ads",
            "/foo:ads",
            "C:\\Users\\alice\\CON .txt",
        ] {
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
