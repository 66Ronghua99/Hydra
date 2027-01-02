use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::plugin::PermissionState;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_notification::Notification;
use url::Url;

use crate::desktop_runtime::DesktopRuntime;
use crate::security::is_sandboxed_service_env;
use crate::{is_allowed_main_window_navigation, is_trusted_bundled_app_url, show_main_window};

pub const PERMISSION_GRANTED: &str = "granted";
pub const PERMISSION_DENIED: &str = "denied";
pub const PERMISSION_DEFAULT: &str = "default";
pub const PERMISSION_UNSUPPORTED: &str = "unsupported";

pub const MAX_TITLE_CHARS: usize = 120;
pub const MAX_BODY_CHARS: usize = 180;
pub const MAX_TAG_CHARS: usize = 64;
pub const MAX_TARGET_JSON_BYTES: usize = 4096;

pub const NOTIFICATION_CLICK_EVENT: &str = "hydra://notification-click";

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct NativeNotificationPayload {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub target_json: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SanitizedNotification {
    pub title: String,
    pub body: String,
    pub tag: Option<String>,
    pub target_json: Option<String>,
}

/// Maps Tauri's `PermissionState` into the frozen three-platform notification permission string.
pub(crate) fn map_permission_state(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => PERMISSION_GRANTED,
        PermissionState::Denied => PERMISSION_DENIED,
        PermissionState::Prompt | PermissionState::PromptWithRationale => PERMISSION_DEFAULT,
    }
}

/// Maps a plugin permission query result fail-closed without panicking.
pub(crate) fn map_permission_result<E>(res: Option<Result<PermissionState, E>>) -> &'static str {
    match res {
        Some(Ok(state)) => map_permission_state(state),
        Some(Err(_)) | None => PERMISSION_UNSUPPORTED,
    }
}

/// Truncates `input` to at most `max_chars` Unicode scalar values on a valid UTF-8 boundary,
/// appending `'…'` when truncated (total length strictly `<= max_chars`).
pub(crate) fn truncate_utf8_chars(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = input.chars();
    let mut collected = String::new();
    for _ in 0..max_chars {
        match chars.next() {
            Some(ch) => collected.push(ch),
            None => return collected,
        }
    }
    if chars.next().is_none() {
        return collected;
    }
    if max_chars == 1 {
        return "…".to_string();
    }
    collected.pop();
    collected.push('…');
    collected
}

/// Strips ASCII control characters from a single-line field (collapsing whitespace runs cleanly).
fn sanitize_single_line(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.chars() {
        if ch == '\n' || ch == '\r' || ch == '\t' {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

/// Strips disallowed control characters from notification body while preserving plain newlines.
fn sanitize_body_text(raw: &str) -> String {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let cleaned: String = normalized
        .chars()
        .filter(|&ch| ch == '\n' || ch == '\t' || !ch.is_control())
        .collect();
    cleaned.trim().to_string()
}

/// Validates and sanitizes an incoming notification payload from the WebView.
pub(crate) fn sanitize_notification_payload(
    payload: &NativeNotificationPayload,
) -> Result<SanitizedNotification, String> {
    let clean_title = sanitize_single_line(&payload.title);
    if clean_title.is_empty() {
        return Err("Notification title must not be empty".to_string());
    }
    let title = truncate_utf8_chars(&clean_title, MAX_TITLE_CHARS);

    let clean_body = sanitize_body_text(&payload.body);
    let body = truncate_utf8_chars(&clean_body, MAX_BODY_CHARS);

    let tag = payload.tag.as_deref().and_then(|raw| {
        let cleaned = sanitize_single_line(raw);
        if cleaned.is_empty() {
            None
        } else {
            Some(truncate_utf8_chars(&cleaned, MAX_TAG_CHARS))
        }
    });

    let target_json = match payload.target_json.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => {
            if raw.len() > MAX_TARGET_JSON_BYTES {
                return Err(format!(
                    "Notification target_json exceeds maximum size ({MAX_TARGET_JSON_BYTES} bytes)"
                ));
            }
            if raw
                .chars()
                .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
            {
                return Err("Notification target_json contains invalid control characters".to_string());
            }
            let parsed: serde_json::Value = serde_json::from_str(raw)
                .map_err(|_| "Notification target_json must be valid JSON".to_string())?;
            if !parsed.is_object() {
                return Err("Notification target_json must be a JSON object".to_string());
            }
            Some(parsed.to_string())
        }
    };

    Ok(SanitizedNotification {
        title,
        body,
        tag,
        target_json,
    })
}

/// Checks whether the caller window & URL are authorized to invoke the native notification bridge.
/// Allows ONLY the `"main"` window when loaded from either the bundled Tauri app origin or the
/// active loopback Desktop Gateway (`http://127.0.0.1:<active_gateway_port>`).
pub(crate) fn is_allowed_notification_origin(
    window_label: &str,
    url: &Url,
    active_gateway_port: Option<u16>,
) -> bool {
    if window_label != "main" {
        return false;
    }
    is_trusted_bundled_app_url(url) || is_allowed_main_window_navigation(url, active_gateway_port)
}

pub(crate) fn ensure_allowed_notification_window(
    window: &WebviewWindow,
    runtime: &DesktopRuntime,
) -> Result<(), String> {
    let active_port = runtime.snapshot().gateway_port;
    let url = window
        .url()
        .map_err(|_| "Unable to determine caller window origin".to_string())?;
    if !is_allowed_notification_origin(window.label(), &url, active_port) {
        return Err(
            "Native notification bridge is only allowed from the trusted Hydra main window"
                .to_string(),
        );
    }
    Ok(())
}

/// Builds a strict port-pinned runtime capability granting ONLY the validated notification
/// bridge (`allow-native-notifications`) and native download (`allow-native-downloads`) commands
/// to the active loopback Desktop Gateway origin on window `"main"` (zero raw `plugin:notification|*`
/// permissions, zero `core:default`, zero privileged local workbench commands).
pub(crate) fn build_gateway_notification_capability(port: u16) -> Result<CapabilityBuilder, String> {
    if port < 1024 {
        return Err(format!(
            "Refusing to grant gateway capability on privileged port {port}"
        ));
    }
    Ok(
        CapabilityBuilder::new(format!("hydra-gateway-notifications-{port}"))
            .local(false)
            .remote(format!("http://127.0.0.1:{port}"))
            .window("main")
            .permission("allow-native-notifications")
            .permission("allow-native-downloads"),
    )
}

fn granted_gateway_notification_ports() -> &'static Mutex<HashSet<u16>> {
    static PORTS: OnceLock<Mutex<HashSet<u16>>> = OnceLock::new();
    PORTS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn should_register_gateway_port(registry: &Mutex<HashSet<u16>>, port: u16) -> bool {
    let guard = registry.lock().unwrap_or_else(|e| e.into_inner());
    !guard.contains(&port)
}

fn mark_gateway_port_registered(registry: &Mutex<HashSet<u16>>, port: u16) {
    let mut guard = registry.lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(port);
}

/// Dynamically attaches the minimal port-pinned notification capability for the active local
/// Desktop Gateway before navigating the `"main"` window to `http://127.0.0.1:<port>`.
/// Idempotent per port so retries on the same port do not append duplicate ACL entries.
pub(crate) fn grant_gateway_notification_capability(
    app: &AppHandle,
    port: u16,
) -> Result<(), String> {
    let capability = build_gateway_notification_capability(port)?;
    let registry = granted_gateway_notification_ports();
    if !should_register_gateway_port(registry, port) {
        return Ok(());
    }
    app.add_capability(capability)
        .map_err(|e| format!("Failed to register gateway notification capability: {e}"))?;
    mark_gateway_port_registered(registry, port);
    Ok(())
}

/// Registers a desktop notification click handler that restores/focuses the `"main"` window
/// and emits `hydra://notification-click` when a validated `target_json` payload was attached.
pub(crate) fn register_notification_action_handler(app: &AppHandle) {
    let Some(notif) = app.try_state::<Notification<tauri::Wry>>() else {
        return;
    };
    let handle = app.clone();
    let _ = notif.on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        show_main_window(&handle);
        if let Some(target_json) = performed
            .notification()
            .and_then(|n| n.extra().get("target_json"))
            .and_then(|v| v.as_str())
        {
            let _ = handle.emit_to("main", NOTIFICATION_CLICK_EVENT, target_json.to_string());
        }
    });
}

#[tauri::command]
pub fn get_native_notification_permission(
    window: WebviewWindow,
    app: AppHandle,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<String, String> {
    ensure_allowed_notification_window(&window, runtime.inner())?;
    let res = app
        .try_state::<Notification<tauri::Wry>>()
        .map(|n| n.permission_state());
    Ok(map_permission_result(res).to_string())
}

#[tauri::command]
pub fn request_native_notification_permission(
    window: WebviewWindow,
    app: AppHandle,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<String, String> {
    ensure_allowed_notification_window(&window, runtime.inner())?;
    let res = app
        .try_state::<Notification<tauri::Wry>>()
        .map(|n| n.request_permission());
    Ok(map_permission_result(res).to_string())
}

#[tauri::command]
pub fn send_native_notification(
    window: WebviewWindow,
    app: AppHandle,
    runtime: State<'_, Arc<DesktopRuntime>>,
    payload: NativeNotificationPayload,
) -> Result<(), String> {
    ensure_allowed_notification_window(&window, runtime.inner())?;
    let sanitized = sanitize_notification_payload(&payload)?;

    // Fail-closed sandbox guard: validate input fully, but never pop OS banners on the host
    // during isolated automated tests or QA runs.
    if is_sandboxed_service_env() {
        return Ok(());
    }

    let Some(notif) = app.try_state::<Notification<tauri::Wry>>() else {
        return Err("Native notifications are unsupported in this runtime".to_string());
    };
    let mut builder = notif.builder().title(sanitized.title);
    if !sanitized.body.is_empty() {
        builder = builder.body(sanitized.body);
    }
    if let Some(tag) = sanitized.tag {
        builder = builder.group(tag);
    }
    if let Some(target_json) = sanitized.target_json {
        builder = builder.extra("target_json", target_json);
    }
    builder
        .show()
        .map_err(|e| format!("Failed to display native notification: {e}"))
}

#[tauri::command]
pub fn focus_main_window(
    window: WebviewWindow,
    app: AppHandle,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<(), String> {
    ensure_allowed_notification_window(&window, runtime.inner())?;
    if app.get_webview_window("main").is_none() {
        return Err("Main window is not available".to_string());
    }
    show_main_window(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_map_permission_state_and_fail_closed_results() {
        assert_eq!(map_permission_state(PermissionState::Granted), "granted");
        assert_eq!(map_permission_state(PermissionState::Denied), "denied");
        assert_eq!(map_permission_state(PermissionState::Prompt), "default");
        assert_eq!(
            map_permission_state(PermissionState::PromptWithRationale),
            "default"
        );

        assert_eq!(
            map_permission_result::<&str>(Some(Ok(PermissionState::Granted))),
            "granted"
        );
        assert_eq!(
            map_permission_result::<&str>(Some(Ok(PermissionState::Denied))),
            "denied"
        );
        assert_eq!(
            map_permission_result::<&str>(Some(Ok(PermissionState::Prompt))),
            "default"
        );
        assert_eq!(
            map_permission_result::<&str>(Some(Err("os failure"))),
            "unsupported"
        );
        assert_eq!(map_permission_result::<&str>(None), "unsupported");
    }

    #[test]
    fn test_truncate_utf8_chars_handles_multibyte_cjk_and_emoji_safely() {
        assert_eq!(truncate_utf8_chars("hello", 5), "hello");
        assert_eq!(truncate_utf8_chars("hello!", 5), "hell…");
        assert_eq!(truncate_utf8_chars("hello!", 5).chars().count(), 5);

        // Multi-byte CJK + emoji must never panic or slice mid-codepoint.
        let cjk = "工作室通知🚀".repeat(40);
        let truncated_title = truncate_utf8_chars(&cjk, MAX_TITLE_CHARS);
        assert_eq!(truncated_title.chars().count(), MAX_TITLE_CHARS);
        assert!(truncated_title.ends_with('…'));

        let truncated_body = truncate_utf8_chars(&cjk, MAX_BODY_CHARS);
        assert_eq!(truncated_body.chars().count(), MAX_BODY_CHARS);
        assert!(truncated_body.ends_with('…'));

        assert_eq!(truncate_utf8_chars("🚀🔥", 1), "…");
        assert_eq!(truncate_utf8_chars("🚀", 0), "");
    }

    #[test]
    fn test_sanitize_notification_payload_rejects_empty_title_and_invalid_target() {
        let empty = NativeNotificationPayload {
            title: "   \n\t\x00  ".to_string(),
            body: "hello".to_string(),
            tag: None,
            target_json: None,
        };
        assert!(sanitize_notification_payload(&empty).is_err());

        let bad_json = NativeNotificationPayload {
            title: "Needs Attention".to_string(),
            body: "Check room".to_string(),
            tag: None,
            target_json: Some("{not-json".to_string()),
        };
        assert!(sanitize_notification_payload(&bad_json).is_err());

        let non_object_json = NativeNotificationPayload {
            title: "Needs Attention".to_string(),
            body: "Check room".to_string(),
            tag: None,
            target_json: Some("[\"array\"]".to_string()),
        };
        assert!(sanitize_notification_payload(&non_object_json).is_err());

        let oversized_target = NativeNotificationPayload {
            title: "Needs Attention".to_string(),
            body: "Check room".to_string(),
            tag: None,
            target_json: Some(format!("{{\"x\":\"{}\"}}", "a".repeat(MAX_TARGET_JSON_BYTES))),
        };
        assert!(sanitize_notification_payload(&oversized_target).is_err());
    }

    #[test]
    fn test_sanitize_notification_payload_truncates_and_strips_controls() {
        let payload = NativeNotificationPayload {
            title: format!("  \x00Hydra\tAlert\n{} ", "中".repeat(150)),
            body: format!("Line 1\r\nLine 2\x07 {}", "🎉".repeat(200)),
            tag: Some(format!("  room-{}  ", "a".repeat(100))),
            target_json: Some(r#"  {"kind":"workroom","roomId":"rm-123"}  "#.to_string()),
        };
        let sanitized = sanitize_notification_payload(&payload).expect("valid payload");
        assert_eq!(sanitized.title.chars().count(), MAX_TITLE_CHARS);
        assert!(sanitized.title.starts_with("Hydra Alert "));
        assert!(sanitized.title.ends_with('…'));
        assert!(!sanitized.title.chars().any(|c| c.is_control()));

        assert_eq!(sanitized.body.chars().count(), MAX_BODY_CHARS);
        assert!(sanitized.body.starts_with("Line 1\nLine 2 "));
        assert!(!sanitized.body.contains('\x07'));
        assert!(sanitized.body.ends_with('…'));

        let tag = sanitized.tag.expect("tag present");
        assert_eq!(tag.chars().count(), MAX_TAG_CHARS);
        assert!(tag.ends_with('…'));

        let target = sanitized.target_json.expect("target_json present");
        let parsed: serde_json::Value = serde_json::from_str(&target).expect("valid json");
        assert_eq!(parsed["kind"], "workroom");
        assert_eq!(parsed["roomId"], "rm-123");
    }

    #[test]
    fn test_is_allowed_notification_origin_enforces_main_window_and_active_port() {
        let bundled = Url::parse("tauri://localhost/").unwrap();
        let active_gw = Url::parse("http://127.0.0.1:18443/workrooms/rm-1").unwrap();
        let wrong_port = Url::parse("http://127.0.0.1:19999/").unwrap();
        let external = Url::parse("https://evil.example.com/").unwrap();

        assert!(is_allowed_notification_origin("main", &bundled, Some(18443)));
        assert!(is_allowed_notification_origin("main", &active_gw, Some(18443)));
        assert!(!is_allowed_notification_origin("main", &wrong_port, Some(18443)));
        assert!(!is_allowed_notification_origin("main", &active_gw, None));
        assert!(!is_allowed_notification_origin("main", &external, Some(18443)));
        assert!(!is_allowed_notification_origin("tools", &bundled, Some(18443)));
        assert!(!is_allowed_notification_origin("tools", &active_gw, Some(18443)));
    }

    #[test]
    fn test_build_gateway_notification_capability_enforces_minimal_acl_and_ports() {
        use tauri::ipc::RuntimeCapability;
        use tauri::utils::acl::capability::{CapabilityFile, PermissionEntry};

        assert!(build_gateway_notification_capability(0).is_err());
        assert!(build_gateway_notification_capability(80).is_err());
        assert!(build_gateway_notification_capability(1023).is_err());

        let cap_file = build_gateway_notification_capability(18443)
            .expect("unprivileged port should succeed")
            .build();
        let CapabilityFile::Capability(cap) = cap_file else {
            panic!("expected single Capability variant");
        };

        assert_eq!(cap.identifier, "hydra-gateway-notifications-18443");
        assert!(!cap.local, "gateway capability must set local=false");
        assert_eq!(cap.windows, vec!["main".to_string()]);
        assert!(cap.webviews.is_empty());
        let remote = cap.remote.expect("remote URLs must be set");
        assert_eq!(remote.urls, vec!["http://127.0.0.1:18443".to_string()]);
        assert_eq!(cap.permissions.len(), 2);
        let perm_ids: Vec<&str> = cap
            .permissions
            .iter()
            .map(|entry| match entry {
                PermissionEntry::PermissionRef(id) => id.get(),
                other => panic!("unexpected permission entry: {other:?}"),
            })
            .collect();
        assert_eq!(
            perm_ids,
            vec!["allow-native-notifications", "allow-native-downloads"]
        );

        // Verify capabilities/default.json never exposes raw plugin:notification|* IPC or remote URLs.
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("valid default.json");
        assert!(default_cap.get("remote").is_none());
        let perms = default_cap["permissions"]
            .as_array()
            .expect("permissions array");
        assert_eq!(
            perms,
            &vec![
                serde_json::json!("core:default"),
                serde_json::json!("allow-local-workbench"),
                serde_json::json!("allow-native-notifications"),
                serde_json::json!("allow-native-downloads"),
            ]
        );
    }

    #[test]
    fn test_gateway_port_deduplication_is_idempotent() {
        let registry = Mutex::new(HashSet::new());
        assert!(should_register_gateway_port(&registry, 18443));
        mark_gateway_port_registered(&registry, 18443);
        assert!(!should_register_gateway_port(&registry, 18443));
        assert!(should_register_gateway_port(&registry, 18444));
    }
}
