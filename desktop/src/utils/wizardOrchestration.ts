import type { DesktopMessages } from "../i18n/en";
import {
  DEFAULT_LOCAL_HUB_PORT,
  MAX_LOCAL_HUB_PORT,
  MIN_LOCAL_HUB_PORT,
} from "./companionHelpers";
import { isForbiddenWorkspaceRoot } from "./enrollParser";
import {
  enrollDesktopWorker,
  installAgentService,
  setupLocalStandalone,
  startEmbeddedAgent,
  type CommandOutputSummary,
  type ManagedProcessStatus,
  type ServiceInstallResult,
  type SetupLocalStandaloneRequest,
  type SetupLocalStandaloneResult,
  type WorkerEnrollRequest,
} from "./tauriApi";

export type WizardBranch = "choose" | "local" | "launcher" | "worker" | "hub";

export interface RunLocalStandaloneParams {
  allowedRoots: string[];
  portRaw: string;
  machineName: string;
  confirmReplaceExistingWorker: boolean;
  platform: string;
  t: DesktopMessages;
  setupFn?: (req: SetupLocalStandaloneRequest) => Promise<SetupLocalStandaloneResult>;
}

export interface RunLocalStandaloneOutcome {
  ok: boolean;
  result: SetupLocalStandaloneResult | null;
  error: string | null;
}

/**
 * Pure testable orchestration for Local Standalone one-click launch (`[L-WIZ-2..5]`):
 * validates workspace roots (blocking `/`, drive roots, UNC), port (`1024..=65535`),
 * and dispatches `setupLocalStandalone`, surfacing `ready`, `port_conflict`, or `worker_conflict`.
 */
export async function runLocalStandaloneSetup(
  params: RunLocalStandaloneParams
): Promise<RunLocalStandaloneOutcome> {
  const { t } = params;
  if (params.allowedRoots.length === 0) {
    return { ok: false, result: null, error: t.setup.missingRootsError };
  }
  if (params.allowedRoots.some((r) => isForbiddenWorkspaceRoot(r, params.platform))) {
    return { ok: false, result: null, error: t.config.rootSlashWarning };
  }
  const trimmedPort = params.portRaw.trim() || String(DEFAULT_LOCAL_HUB_PORT);
  if (!/^\d+$/.test(trimmedPort)) {
    return { ok: false, result: null, error: t.wizard.localPortInvalidError };
  }
  const port = Number.parseInt(trimmedPort, 10);
  if (!Number.isInteger(port) || port < MIN_LOCAL_HUB_PORT || port > MAX_LOCAL_HUB_PORT) {
    return { ok: false, result: null, error: t.wizard.localPortInvalidError };
  }

  const setupFn = params.setupFn ?? setupLocalStandalone;
  const res = await setupFn({
    allowed_roots: params.allowedRoots,
    port,
    ...(params.machineName.trim() ? { machine_name: params.machineName.trim() } : {}),
    confirm_replace_existing_worker: params.confirmReplaceExistingWorker,
  });

  if (res.status === "ready") {
    return { ok: true, result: res, error: null };
  }
  return { ok: false, result: res, error: res.message || null };
}

export interface OneClickEnrollParams {
  hubUrl: string;
  ownerPubkey: string;
  fingerprintConfirmed: boolean;
  pairingToken: string;
  machineName: string;
  allowedRoots: string[];
  hubTransport?: string;
  hubProxy?: string;
  tailscaleSocket?: string;
  pasteErrors?: string[];
  autoStartService: boolean;
  managedMode?: boolean;
  platform: string;
  t: DesktopMessages;
  clearSecretState: () => void;
  enrollFn?: (req: WorkerEnrollRequest) => Promise<CommandOutputSummary>;
  installServiceFn?: () => Promise<ServiceInstallResult>;
  startEmbeddedAgentFn?: () => Promise<ManagedProcessStatus>;
}

export interface OneClickEnrollOutcome {
  ok: boolean;
  enrolled: boolean;
  serviceStarted: boolean;
  message: string;
  bannerKind: "ok" | "error";
}

/**
 * Pure, testable end-to-end orchestration for One-Click Worker Enrollment (`[W-ENROLL-1]`):
 * validates required fields, anti-MITM confirmation, and cross-platform workspace roots,
 * wipes secret token state before awaiting IPC, pipes token via `enrollDesktopWorker`,
 * and optionally registers/starts the local background Agent service in one step.
 */
export async function runOneClickWorkerEnroll(
  params: OneClickEnrollParams
): Promise<OneClickEnrollOutcome> {
  const { t } = params;
  if (params.pasteErrors && params.pasteErrors.length > 0) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: params.pasteErrors[0],
      bannerKind: "error",
    };
  }
  const hubUrl = params.hubUrl.trim();
  const ownerPubkey = params.ownerPubkey.trim();
  const pairingToken = params.pairingToken.trim();
  const machineName = params.machineName.trim();

  if (!hubUrl) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingHubError,
      bannerKind: "error",
    };
  }
  if (!ownerPubkey) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingFpError,
      bannerKind: "error",
    };
  }
  if (!params.fingerprintConfirmed) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.confirmRequiredError,
      bannerKind: "error",
    };
  }
  if (!pairingToken) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingTokenError,
      bannerKind: "error",
    };
  }
  if (params.allowedRoots.length === 0) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.setup.missingRootsError,
      bannerKind: "error",
    };
  }
  if (params.allowedRoots.some((r) => isForbiddenWorkspaceRoot(r, params.platform))) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: t.config.rootSlashWarning,
      bannerKind: "error",
    };
  }

  const transport = params.hubTransport?.trim().toLowerCase() || "";
  const proxy = params.hubProxy?.trim() || "";
  const sock = params.tailscaleSocket?.trim() || "";

  if (transport === "tailscale_uds" && params.platform !== "linux") {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: "tailscale_uds transport is only supported on rootless Linux.",
      bannerKind: "error",
    };
  }
  if (proxy && transport !== "proxy") {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message: "hub_proxy is only permitted when hub_transport is set to 'proxy'.",
      bannerKind: "error",
    };
  }
  if (sock && (params.platform !== "linux" || transport !== "tailscale_uds")) {
    return {
      ok: false,
      enrolled: false,
      serviceStarted: false,
      message:
        "tailscale_socket is only permitted on Linux when hub_transport is set to 'tailscale_uds'.",
      bannerKind: "error",
    };
  }

  // Clear secret token from UI state immediately before dispatching IPC.
  params.clearSecretState();

  const enrollFn = params.enrollFn ?? enrollDesktopWorker;
  const installServiceFn = params.installServiceFn ?? installAgentService;
  const startEmbeddedAgentFn = params.startEmbeddedAgentFn ?? startEmbeddedAgent;

  const enrollRes = await enrollFn({
    hub_url: hubUrl,
    owner_pubkey: ownerPubkey,
    confirmed_owner_pubkey: ownerPubkey,
    pairing_token: pairingToken,
    machine_name: machineName,
    allowed_roots: params.allowedRoots,
    ...(transport ? { hub_transport: transport } : {}),
    ...(transport === "proxy" && proxy ? { hub_proxy: proxy } : {}),
    ...(params.platform === "linux" && transport === "tailscale_uds" && sock
      ? { tailscale_socket: sock }
      : {}),
  });

  const useManagedAgent = Boolean(params.managedMode || params.platform === "windows");
  if (params.autoStartService && useManagedAgent) {
    try {
      const status = await startEmbeddedAgentFn();
      return {
        ok: true,
        enrolled: true,
        serviceStarted: status.state === "running" || status.state === "starting",
        message: `${enrollRes.message} (${status.state})`.trim(),
        bannerKind: "ok",
      };
    } catch (svcErr) {
      return {
        ok: true,
        enrolled: true,
        serviceStarted: false,
        message: `${t.setup.serviceStartPartialError} ${String(svcErr)}`,
        bannerKind: "error",
      };
    }
  }

  if (params.autoStartService && (params.platform === "macos" || params.platform === "linux")) {
    try {
      const svcRes = await installServiceFn();
      return {
        ok: true,
        enrolled: true,
        serviceStarted: svcRes.started || svcRes.installed,
        message: `${enrollRes.message} ${svcRes.detail}`.trim(),
        bannerKind: "ok",
      };
    } catch (svcErr) {
      return {
        ok: true,
        enrolled: true,
        serviceStarted: false,
        message: `${t.setup.serviceStartPartialError} ${String(svcErr)}`,
        bannerKind: "error",
      };
    }
  }

  return {
    ok: true,
    enrolled: true,
    serviceStarted: false,
    message: enrollRes.message,
    bannerKind: "ok",
  };
}
