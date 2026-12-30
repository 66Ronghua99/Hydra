# Hydra Mobile (Android)

Hydra for Android connects directly from your phone to your Mac, Windows PC, or headless Linux servers over **TLS 1.3 with Ed25519 SPKI certificate pinning** (port `7331`)—zero cloud relay, zero login, and full one-hand control over coding sessions, approvals, forms, Workrooms, and project files.

---

## Quick Start (3 Steps)

### 1. Install the Android APK

Download the latest standalone APK directly on your Android phone (no GitHub login or Metro server required):

- **Dev Latest APK**: [`hydra-android.apk`](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk)
- **SHA-256 Checksum**: [`hydra-android.apk.sha256`](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk.sha256)
- **All Releases**: [Hydra Releases](https://github.com/66Ronghua99/Hydra/releases)

Enable **Install unknown apps** for your browser/file manager if Android prompts during sideloading, then open **Hydra**.

*(Optional)* Verify SHA-256 before installing:

```bash
sha256sum -c hydra-android.apk.sha256
```

### 2. Show a Pairing QR Code on Your Computer

- **Hydra Desktop (macOS / Windows / Linux)**: Click **Pair This Device** in the top bar and click **Generate Pairing Code** to display both the 6-digit code and a scannable `hydra://pair` QR code.
- **Headless Linux Server**: Run:

```bash
hydra pair --qr --wait
```

### 3. Scan & Connect Directly Over LAN or Tailscale

1. Open **Hydra** on Android → tap **Scan QR** on the **Machines** tab.
2. Point your camera at the QR code (or tap **Manual** / **Scan LAN** to discover `_hydra-peer._tcp` hosts on local Wi-Fi or enter a Tailscale IP like `100.64.x.x:7331`).
3. Hydra pins the machine's 32-byte Ed25519 public key from the first packet and connects directly to `wss://<host>:7331/ws/peer`.

---

## Security Model

- **Hardware-Backed Device Identity**: On first launch, Hydra generates a 32-byte Ed25519 controller key stored inside Android Keystore (`expo-secure-store`). Private seed material is never written to `AsyncStorage`, never shown in UI, and never included in diagnostic exports.
- **TLS 1.3 Ed25519 SPKI Pinning**: Every HTTPS pairing call and WebSocket connection verifies the peer's raw 32-byte Ed25519 public key inside the native Kotlin `OkHttp` trust manager.
- **Local `ControlGuard` Verification**: Every write action (`send_prompt`, `create_session`, `abort_session`, `respond_interaction`, `resolve_task_ask`, etc.) is signed on-device and independently verified by `agent-server`. Read-only machines stay strictly locked.
- **Minimal Android Permissions**: Only `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_MULTICAST_STATE` (LAN mDNS), and `CAMERA` (QR pairing).
- **Settings & Diagnostics**: Tap the gear icon (`⚙`) in **Machines** to view your `controller_id`, SHA-256 public key fingerprint, LAN/Tailscale channel distribution, switch language (`English` / `简体中文`), reconnect all hosts, or copy a strictly redacted diagnostics summary.

---

## Maintainer Notes: Release Keystore Signing

By default, `.github/workflows/dev-build.yml` packages a standalone Hermes-bundled `hydra-android.apk` signed with Expo's debug keystore when no release keystore secrets are configured, so testers can sideload immediately without extra setup. Pull-request CI (`.github/workflows/mobile-android.yml`) always runs keyless in self-signed mode and never accesses release signing secrets.

To sign trusted release builds (`.github/workflows/dev-build.yml` and release workflows) with a persistent release keystore, configure all four repository secrets in GitHub Settings → Secrets and variables → Actions:

| Secret | Description |
| --- | --- |
| `ANDROID_KEYSTORE_B64` | Base64-encoded `.jks` / `.keystore` file (`base64 -w0 release.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Signing key alias inside the keystore |
| `ANDROID_KEY_PASSWORD` | Key password for the alias |

> [!IMPORTANT]
> **Fail-Closed Policy**: If only a subset of the four secrets is set, `scripts/build-mobile-android.sh` intentionally fails closed rather than silently falling back to a debug signature. Changing signing keys requires uninstalling a previously debug-signed APK on Android before installing the release-signed APK.
