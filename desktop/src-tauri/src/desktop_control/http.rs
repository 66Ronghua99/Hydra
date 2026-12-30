//! Bounded HTTP/1.1 request parsing, auth validation, and route dispatch for
//! the private loopback `desktop-control` bridge.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use serde::Deserialize;

use super::token_file::constant_time_eq;
use super::{normalize_desktop_update_channel, ServerShared};

const MAX_HTTP_HEADER_BYTES: usize = 8192;
const MAX_HTTP_BODY_BYTES: usize = 4096;
const IO_READ_TIMEOUT: Duration = Duration::from_secs(10);
const IO_WRITE_TIMEOUT: Duration = Duration::from_secs(30);

struct ParsedHttpRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn read_bounded_http_request(
    stream: &mut TcpStream,
) -> Result<ParsedHttpRequest, (u16, &'static str)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HTTP_HEADER_BYTES {
            return Err((431, "Request Header Fields Too Large"));
        }
        let n = stream.read(&mut chunk).map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Bad Request"));
        }
        let take = n.min(MAX_HTTP_HEADER_BYTES - buf.len());
        buf.extend_from_slice(&chunk[..take]);
    };

    let head_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| (400, "Bad Request"))?;
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next().ok_or((400, "Bad Request"))?;
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().ok_or((400, "Bad Request"))?.to_string();
    let target = req_parts.next().ok_or((400, "Bad Request"))?.to_string();
    let version = req_parts.next().ok_or((400, "Bad Request"))?;
    if req_parts.next().is_some() || (version != "HTTP/1.1" && version != "HTTP/1.0") {
        return Err((400, "Bad Request"));
    }

    let mut headers = Vec::new();
    let mut content_length: Option<usize> = None;
    for line in lines {
        let Some((name, val)) = line.split_once(':') else {
            return Err((400, "Bad Request"));
        };
        let lower_name = name.trim().to_ascii_lowercase();
        let trimmed_val = val.trim().to_string();
        if lower_name == "transfer-encoding" {
            return Err((400, "Bad Request"));
        }
        if lower_name == "content-length" {
            if content_length.is_some() {
                return Err((400, "Bad Request"));
            }
            let parsed = trimmed_val
                .parse::<usize>()
                .map_err(|_| (400, "Bad Request"))?;
            if parsed > MAX_HTTP_BODY_BYTES {
                return Err((413, "Payload Too Large"));
            }
            content_length = Some(parsed);
        }
        headers.push((lower_name, trimmed_val));
    }

    let body_start = header_end + 4;
    let expected_len = content_length.unwrap_or(0);
    let mut body = Vec::with_capacity(expected_len);
    if body_start < buf.len() {
        let avail = &buf[body_start..];
        let copy_len = avail.len().min(expected_len);
        body.extend_from_slice(&avail[..copy_len]);
    }
    while body.len() < expected_len {
        let remaining = expected_len - body.len();
        let to_read = remaining.min(chunk.len());
        let n = stream
            .read(&mut chunk[..to_read])
            .map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Bad Request"));
        }
        body.extend_from_slice(&chunk[..n]);
    }

    Ok(ParsedHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn validate_request_auth(
    headers: &[(String, String)],
    expected_addr: &str,
    expected_token: &str,
) -> Result<(), (u16, &'static str, &'static str)> {
    let mut hosts: Vec<&str> = Vec::new();
    let mut auths: Vec<&str> = Vec::new();
    for (k, v) in headers {
        match k.as_str() {
            "origin" | "sec-fetch-site" => {
                return Err((403, "Forbidden", "browser cross-context header rejected"));
            }
            "host" => hosts.push(v.as_str()),
            "authorization" => auths.push(v.as_str()),
            _ => {}
        }
    }
    if hosts.len() != 1 || hosts[0] != expected_addr {
        return Err((403, "Forbidden", "invalid Host header"));
    }
    if auths.len() != 1 {
        return Err((401, "Unauthorized", "missing or duplicate Authorization header"));
    }
    let Some(provided) = auths[0].strip_prefix("Bearer ") else {
        return Err((401, "Unauthorized", "invalid Authorization scheme"));
    };
    if !constant_time_eq(provided.as_bytes(), expected_token.as_bytes()) {
        return Err((401, "Unauthorized", "invalid bearer token"));
    }
    Ok(())
}

fn parse_query_channel(target: &str) -> Result<String, String> {
    let Some((_, query)) = target.split_once('?') else {
        return Ok("release".to_string());
    };
    let mut channel: Option<&str> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == "channel" {
            channel = Some(v);
        }
    }
    normalize_desktop_update_channel(channel)
}

pub(super) fn handle_connection(mut stream: TcpStream, shared: &ServerShared) {
    let _ = stream.set_read_timeout(Some(IO_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_WRITE_TIMEOUT));

    let Ok(peer) = stream.peer_addr() else {
        return;
    };
    if !peer.ip().is_loopback() {
        let _ = write_error_json(&mut stream, 403, "Forbidden", "ERR_FORBIDDEN", "loopback only");
        return;
    }

    let req = match read_bounded_http_request(&mut stream) {
        Ok(r) => r,
        Err((code, reason)) => {
            let _ = write_error_json(&mut stream, code, reason, "ERR_BAD_REQUEST", reason);
            return;
        }
    };

    if let Err((code, reason, msg)) = validate_request_auth(
        &req.headers,
        &shared.expected_addr,
        shared.token.as_str(),
    ) {
        let err_code = if code == 401 {
            "ERR_UNAUTHORIZED"
        } else {
            "ERR_FORBIDDEN"
        };
        let _ = write_error_json(&mut stream, code, reason, err_code, msg);
        return;
    }

    let path = req.target.split('?').next().unwrap_or(req.target.as_str());
    match (req.method.as_str(), path) {
        ("GET", "/desktop-update/status") => {
            let channel = match parse_query_channel(&req.target) {
                Ok(ch) => ch,
                Err(msg) => {
                    let _ = write_error_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        "ERR_INVALID_CHANNEL",
                        &msg,
                    );
                    return;
                }
            };
            match shared.backend.check_update(&channel) {
                Ok(status) => {
                    if let Ok(body) = serde_json::to_string(&status) {
                        let _ = write_json_response(&mut stream, 200, "OK", &body);
                    }
                }
                Err(err) => {
                    let _ = write_error_json(
                        &mut stream,
                        502,
                        "Bad Gateway",
                        "ERR_UPDATE_CHECK_FAILED",
                        &err,
                    );
                }
            }
        }
        ("POST", "/desktop-update/apply") => {
            #[derive(Deserialize, Default)]
            struct ApplyBody {
                channel: Option<String>,
            }
            let parsed_body: ApplyBody = if req.body.is_empty() {
                ApplyBody::default()
            } else {
                match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(_) => {
                        let _ = write_error_json(
                            &mut stream,
                            400,
                            "Bad Request",
                            "ERR_BAD_REQUEST",
                            "invalid JSON request body",
                        );
                        return;
                    }
                }
            };
            let channel = match normalize_desktop_update_channel(parsed_body.channel.as_deref()) {
                Ok(ch) => ch,
                Err(msg) => {
                    let _ = write_error_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        "ERR_INVALID_CHANNEL",
                        &msg,
                    );
                    return;
                }
            };

            if shared
                .apply_in_flight
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                let _ = write_error_json(
                    &mut stream,
                    409,
                    "Conflict",
                    "ERR_UPDATE_IN_PROGRESS",
                    "a desktop app update is already in progress",
                );
                return;
            }
            struct ApplyGuard<'a>(&'a AtomicBool);
            impl Drop for ApplyGuard<'_> {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::SeqCst);
                }
            }
            let _apply_guard = ApplyGuard(&shared.apply_in_flight);

            match shared.backend.apply_update(&channel) {
                Ok(outcome) => {
                    if let Ok(body) = serde_json::to_string(&outcome.response) {
                        let _ = write_json_response(&mut stream, 200, "OK", &body);
                    }
                    drop(stream);
                    if let Some(post_hook) = outcome.post_response {
                        let _ = thread::spawn(post_hook);
                    }
                }
                Err(err) => {
                    let _ = write_error_json(
                        &mut stream,
                        502,
                        "Bad Gateway",
                        "ERR_UPDATE_APPLY_FAILED",
                        &err,
                    );
                }
            }
        }
        _ => {
            let _ = write_error_json(&mut stream, 404, "Not Found", "ERR_NOT_FOUND", "not found");
        }
    }
}

fn write_error_json(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    code: &str,
    msg: &str,
) -> std::io::Result<()> {
    let body = serde_json::json!({ "code": code, "error": msg }).to_string();
    write_json_response(stream, status, reason, &body)
}

pub(super) fn write_json_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    json_body: &str,
) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
        json_body.len()
    );
    stream.write_all(resp.as_bytes())?;
    stream.flush()
}
