import { normalizeHubOriginForQR } from "./qrcode.js";

export const DEFAULT_SHARED_WORKER_TAG = "tag:hydra-worker";

export interface RootlessEnrollGuide {
  hubOrigin: string;
  hubHost: string;
  hubPort: number;
  wizardCommand: string;
  manualCommand: string;
  aclJson: string;
  token: string;
}

/**
 * POSIX single-quotes a shell argument (escaping embedded single quotes as '\'' and
 * stripping ASCII control characters) so metacharacters like ; $() ` and IPv6 brackets
 * [::1] can never cause shell injection or zsh globbing failures.
 */
export function shellSingleQuote(value: string): string {
  const clean = value.replace(/[\x00-\x1f\x7f]/g, "");
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

/**
 * Extracts `--hub <url>` from a standard enroll command when window.location is unavailable.
 */
export function extractHubOriginFromEnrollCommand(command: string): string | null {
  const match = command.match(/(?:^|\s)--hub\s+(\S+)/);
  if (!match?.[1]) return null;
  return normalizeHubOriginForQR(match[1]);
}

/**
 * Extracts `--token <tok>` as a fallback only when callers omit the explicit `token` field.
 */
export function extractTokenFromEnrollCommand(command: string): string {
  const match = command.match(/(?:^|\s)--token\s+(\S+)/);
  return match?.[1]?.trim() ?? "";
}

/**
 * Generates a least-privilege Tailscale ACL JSON template matching `internal/tailscale.GenerateSharedWorkerACL`
 * restricting `tag:hydra-worker` nodes exclusively to outbound TCP to `<hubHost>:<hubPort>`.
 */
export function buildSharedWorkerAclJson(
  hubHost: string,
  hubPort = 443,
  workerTag = DEFAULT_SHARED_WORKER_TAG
): string {
  const cleanHost = hubHost.trim().replace(/\.$/, "") || "hydra-hub.tailnet.ts.net";
  const safePort = Number.isInteger(hubPort) && hubPort >= 1 && hubPort <= 65535 ? hubPort : 443;
  const doc = {
    tagOwners: {
      [workerTag]: ["autogroup:admin"],
    },
    acls: [
      {
        action: "accept",
        proto: "tcp",
        src: [workerTag],
        dst: [`${cleanHost}:${safePort}`],
      },
    ],
  };
  return JSON.stringify(doc, null, 2);
}

/**
 * Builds rootless shared-Linux (no sudo) Tailscale UDS enrollment guidance (SEC-PR3-3).
 * Commands NEVER contain plaintext `--token <secret>` or `--socks5-server=127.0.0.1`.
 */
export function buildRootlessSharedEnrollGuide(opts: {
  hubOrigin?: string | null;
  fallbackCommand: string;
  fingerprint: string;
  token?: string;
}): RootlessEnrollGuide {
  const resolvedOrigin =
    (opts.hubOrigin ? normalizeHubOriginForQR(opts.hubOrigin) : null) ??
    extractHubOriginFromEnrollCommand(opts.fallbackCommand) ??
    "https://hydra-hub.tailnet.ts.net";

  const parsed = new URL(resolvedOrigin);
  const hubHost = parsed.hostname;
  const hubPort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;

  const cleanFP = opts.fingerprint.replace(/[\x00-\x1f\x7f]/g, "").trim();
  const token = (opts.token ?? "").trim() || extractTokenFromEnrollCommand(opts.fallbackCommand);

  const quotedOrigin = shellSingleQuote(resolvedOrigin);
  const quotedFP = shellSingleQuote(cleanFP);
  const wizardCommand = `hydra setup --role worker --rootless --hub ${quotedOrigin}`;
  const manualCommand =
    `agent-server enroll --hub ${quotedOrigin} --owner-pubkey ${quotedFP} ` +
    `--hub-transport tailscale_uds --tailscale-socket "$HOME/.hydra/ts/tailscaled.sock" --token-file -`;
  const aclJson = buildSharedWorkerAclJson(hubHost, hubPort, DEFAULT_SHARED_WORKER_TAG);

  return {
    hubOrigin: resolvedOrigin,
    hubHost,
    hubPort,
    wizardCommand,
    manualCommand,
    aclJson,
    token,
  };
}
