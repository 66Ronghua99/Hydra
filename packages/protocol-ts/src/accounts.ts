// ---- CLI Account Manager Union Aliases ----
// Wire constants and DTOs are auto-generated in ./generated/protocol.gen.ts and re-exported via ./types.ts.

export type CLIAccountCLI = "codex" | "agy" | (string & {});

export type CLIAccountStorageFormat =
  | "unified"
  | "legacy"
  | "file"
  | "keychain"
  | (string & {});

export type CLIAccountStorageBackend =
  | "linux_file"
  | "macos_keychain"
  | "file"
  | "unsupported"
  | (string & {});

export type CLIAccountStatus =
  | "valid"
  | "expiring"
  | "expired"
  | "error"
  | "unknown"
  | (string & {});

export type CLILoginMode = "device_auth" | "url_code" | (string & {});

export type CLILoginState =
  | "starting"
  | "awaiting_user"
  | "verifying"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired"
  | (string & {});
