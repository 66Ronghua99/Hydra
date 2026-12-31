import {
  ActionCancelCLILogin,
  ActionDeleteCLIAccount,
  ActionDismissError,
  ActionFileCreate,
  ActionFileDelete,
  ActionFileMkdir,
  ActionFileRename,
  ActionFileWrite,
  ActionGetCLILoginStatus,
  ActionGetMachineNetworkConfig,
  ActionListCLIAccounts,
  ActionRefreshCLIAccount,
  ActionSetMachineNetworkConfig,
  ActionStartCLILogin,
  ActionSubmitCLILoginCode,
  ActionSwitchCLIAccount,
  ActionUpdateCLIAccount,
  type AuthMeResponse,
  type CachedSnapshot,
  type CancelCLILoginRequest,
  type CancelCLILoginResponse,
  type DeleteCLIAccountRequest,
  type DeleteCLIAccountResponse,
  type DiscoverPeersResponse,
  type DismissErrorPayload,
  type DismissErrorResponse,
  type ErrorCode,
  type FileCreateRequest,
  type FileCreateResponse,
  type FileDeleteRequest,
  type FileDeleteResponse,
  type FileMkdirRequest,
  type FileMkdirResponse,
  type FileRenameRequest,
  type FileRenameResponse,
  type FileWriteRequest,
  type FileWriteResponse,
  type FleetUpdateRequest,
  type FleetUpdateSnapshot,
  type GetCLILoginStatusRequest,
  type GetCLILoginStatusResponse,
  type ListCLIAccountsRequest,
  type ListCLIAccountsResponse,
  type ListPeersResponse,
  type LocalPeerStatusResponse,
  type MachineInfo,
  type MediaStreamTicketResult,
  type NetworkAccelConfigView,
  type PairPeerRequest,
  type PairPeerResponse,
  type PairingCodeState,
  type ProbePeerResponse,
  type RawMediaFileResult,
  type RefreshCLIAccountRequest,
  type RefreshCLIAccountResponse,
  type RevokeLocalControllerResponse,
  type SessionSummary,
  type SetHubNetworkConfigPayload,
  type SetMachineNetworkConfigPayload,
  type SignedWriteEnvelope,
  type StartCLILoginRequest,
  type StartCLILoginResponse,
  type SubmitCLILoginCodeRequest,
  type SubmitCLILoginCodeResponse,
  type SwitchCLIAccountRequest,
  type SwitchCLIAccountResponse,
  type SystemUpdatesResponse,
  type SystemVersionResponse,
  type UpdateCLIAccountRequest,
  type UpdateCLIAccountResponse,
  type WireFrame,
} from "./types.js";
import {
  ActionGetCoworker,
  ActionGetWorkroom,
  ActionGetWorkroomMemory,
  ActionListCoworkers,
  ActionListMemoryCandidates,
  ActionListMemoryRevisions,
  ActionListWorkrooms,
  type GetCoworkerRequest,
  type GetCoworkerResponse,
  type GetWorkroomMemoryRequest,
  type GetWorkroomMemoryResponse,
  type GetWorkroomRequest,
  type GetWorkroomResponse,
  type ListCoworkersRequest,
  type ListCoworkersResponse,
  type ListMemoryCandidatesRequest,
  type ListMemoryCandidatesResponse,
  type ListMemoryRevisionsRequest,
  type ListMemoryRevisionsResponse,
  type ListWorkroomsRequest,
  type ListWorkroomsResponse,
} from "./coworkers.js";

const CACHE_IDB_NAME = "hydra_cache_v1";
const CACHE_IDB_STORE = "snapshots";
const CACHE_IDB_KEY = "latest";

export const WS_RECONNECT_INITIAL_MS = 1000;
export const WS_RECONNECT_MAX_MS = 15000;
export const WS_RECONNECT_JITTER_RATIO = 0.25;
export const WS_RECONNECT_STALE_AFTER_MS = 15000;

export interface WSReconnectNowOptions {
  /** Force recycling an OPEN socket even if recent activity was observed (e.g. network change). */
  force?: boolean;
  /** Treat an OPEN socket with no recent inbound activity as potentially half-open after this threshold. */
  staleAfterMs?: number;
}

/**
 * Computes a randomized reconnect delay with ±25% uniform jitter around baseMs
 * (clamped to WS_RECONNECT_MAX_MS) to avoid reconnect thundering herds.
 */
export function computeWSReconnectDelay(
  baseMs: number,
  randomFn: () => number = Math.random
): number {
  const clampedBase = Math.max(0, Math.min(baseMs, WS_RECONNECT_MAX_MS));
  if (clampedBase === 0) return 0;
  const r = randomFn();
  const normalized = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const factor = 1 - WS_RECONNECT_JITTER_RATIO + normalized * (WS_RECONNECT_JITTER_RATIO * 2);
  return Math.max(1, Math.round(clampedBase * factor));
}

const KNOWN_ERROR_CODES = new Set<ErrorCode>([
  "ERR_INVALID_SIGNATURE",
  "ERR_CLOCK_SKEW",
  "ERR_REPLAY_NONCE",
  "ERR_MACHINE_READONLY",
  "ERR_MACHINE_OFFLINE",
  "ERR_PATH_FORBIDDEN",
  "ERR_SESSION_BUSY",
  "ERR_UNAUTHORIZED",
  "ERR_BAD_REQUEST",
  "ERR_NOT_FOUND",
  "ERR_CONFLICT",
  "ERR_NOT_SUPPORTED",
  "ERR_UNSUPPORTED_MEDIA",
  "ERR_PAYLOAD_TOO_LARGE",
  "ERR_INTERNAL",
  "ERR_UPDATE_IN_PROGRESS",
  "ERR_UPDATE_NOT_SUPPORTED",
]);

function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === "string" && KNOWN_ERROR_CODES.has(v as ErrorCode);
}

function mapStatusToErrorCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return "ERR_BAD_REQUEST";
    case 401:
    case 403:
      return "ERR_UNAUTHORIZED";
    case 404:
      return "ERR_NOT_FOUND";
    case 409:
      return "ERR_UPDATE_IN_PROGRESS";
    case 413:
      return "ERR_PAYLOAD_TOO_LARGE";
    case 415:
      return "ERR_UNSUPPORTED_MEDIA";
    case 501:
      return "ERR_NOT_SUPPORTED";
    case 503:
      return "ERR_MACHINE_OFFLINE";
    default:
      return "ERR_INTERNAL";
  }
}

export class HydraAPIError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly rawError: string;

  constructor(message: string, status: number, code?: string, rawError?: string) {
    super(message);
    this.name = "HydraAPIError";
    this.status = status;
    this.code = code;
    this.rawError = rawError ?? message;
  }
}

async function parseResponseError(resp: Response): Promise<HydraAPIError> {
  const text = await resp.text();
  try {
    const parsed = JSON.parse(text) as { code?: unknown; error?: unknown };
    const errText = typeof parsed.error === "string" ? parsed.error.trim() : "";
    const codeText = typeof parsed.code === "string" ? parsed.code.trim() : "";
    if (errText && codeText) {
      return new HydraAPIError(`${codeText}: ${errText}`, resp.status, codeText, errText);
    }
    if (errText) {
      return new HydraAPIError(errText, resp.status, codeText || undefined, errText);
    }
    if (codeText) {
      return new HydraAPIError(codeText, resp.status, codeText, codeText);
    }
  } catch {
    // fall through to raw text
  }
  const trimmed = text.trim();
  const fallback = trimmed || `HTTP ${resp.status} ${resp.statusText}`.trim();
  return new HydraAPIError(fallback, resp.status, undefined, fallback);
}

async function extractErrorText(resp: Response): Promise<string> {
  return (await parseResponseError(resp)).message;
}

// Reuse one long-lived IndexedDB handle per IDBFactory for the primary cache DB
// so 30s fleet syncs avoid repeated open/close churn (WeakMap isolates test stubs).
const sharedCacheDBs = new WeakMap<IDBFactory, Promise<IDBDatabase>>();

function openCacheDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(CACHE_IDB_STORE)) {
        req.result.createObjectStore(CACHE_IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open cache IndexedDB"));
  });
}

function getPersistentCacheDB(): Promise<IDBDatabase> {
  const factory = indexedDB;
  const existing = sharedCacheDBs.get(factory);
  if (existing) {
    return existing;
  }
  const opening = openCacheDB()
    .then((db) => {
      const evict = () => {
        if (sharedCacheDBs.get(factory) === opening) {
          sharedCacheDBs.delete(factory);
        }
      };
      if ("onclose" in db) {
        db.onclose = evict;
      }
      if ("onversionchange" in db) {
        db.onversionchange = () => {
          evict();
          db.close();
        };
      }
      return db;
    })
    .catch((err) => {
      if (sharedCacheDBs.get(factory) === opening) {
        sharedCacheDBs.delete(factory);
      }
      throw err;
    });
  sharedCacheDBs.set(factory, opening);
  return opening;
}

async function withCacheDB<T>(fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const factory = indexedDB;
  const db = await getPersistentCacheDB();
  try {
    return await fn(db);
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "name" in err &&
      (err as { name?: unknown }).name === "InvalidStateError"
    ) {
      sharedCacheDBs.delete(factory);
    }
    throw err;
  }
}

async function loadSnapshotFromDB(): Promise<CachedSnapshot | null> {
  return withCacheDB(async (db) => {
    if (!db.objectStoreNames.contains(CACHE_IDB_STORE)) {
      return null;
    }
    return new Promise<CachedSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(CACHE_IDB_STORE, "readonly");
      const req = tx.objectStore(CACHE_IDB_STORE).get(CACHE_IDB_KEY);
      req.onsuccess = () => resolve((req.result as CachedSnapshot | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error("Failed to load cached snapshot"));
    });
  });
}

async function saveSnapshotToDB(snapshot: CachedSnapshot): Promise<void> {
  return withCacheDB(async (db) => {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CACHE_IDB_STORE, "readwrite");
      tx.objectStore(CACHE_IDB_STORE).put(snapshot, CACHE_IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to save cached snapshot"));
      tx.onabort = () => reject(tx.error ?? new Error("Snapshot cache transaction aborted"));
    });
  });
}

async function clearSnapshotFromDB(): Promise<void> {
  return withCacheDB(async (db) => {
    if (!db.objectStoreNames.contains(CACHE_IDB_STORE)) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CACHE_IDB_STORE, "readwrite");
      tx.objectStore(CACHE_IDB_STORE).delete(CACHE_IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to clear cached snapshot"));
      tx.onabort = () => reject(tx.error ?? new Error("Snapshot cache clear transaction aborted"));
    });
  });
}

export class HydraClient {
  private readonly baseURL: string;
  private onUnauthorized?: () => void;
  private refreshInFlight: Promise<"ok" | "unauthorized" | "error"> | null = null;
  private eventListeners = new Set<(frame: WireFrame) => void>();
  private activeWS: WebSocket | null = null;
  private activeWSController: {
    reconnectNow: (opts?: WSReconnectNowOptions) => boolean;
  } | null = null;

  constructor(baseURL = "", onUnauthorized?: () => void) {
    this.baseURL = baseURL.replace(/\/+$/, "");
    this.onUnauthorized = onUnauthorized;
  }

  /** Returns true when the active client WebSocket is currently in the OPEN state. */
  isWSConnected(): boolean {
    const ws = this.activeWS;
    if (!ws) return false;
    const openState = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    return ws.readyState === openState;
  }

  /**
   * Immediately cancels any pending reconnect backoff timer and dials a fresh WebSocket,
   * or probes/recycles a potentially half-open OPEN socket (e.g. after mobile screen wake
   * or Wi-Fi/cellular network switch). Returns true if a reconnect dial was initiated.
   */
  reconnectNow(opts?: WSReconnectNowOptions): boolean {
    return this.activeWSController?.reconnectNow(opts) ?? false;
  }

  subscribeEvent(listener: (frame: WireFrame) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  setOnUnauthorized(cb?: () => void): void {
    this.onUnauthorized = cb;
  }

  private async refreshAuth(): Promise<"ok" | "unauthorized" | "error"> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }
    const pending = (async (): Promise<"ok" | "unauthorized" | "error"> => {
      try {
        const resp = await fetch(`${this.baseURL}/api/auth/refresh`, {
          method: "POST",
          credentials: "include",
        });
        if (resp.ok) return "ok";
        if (resp.status === 401 || resp.status === 403) return "unauthorized";
        return "error";
      } catch {
        return "error";
      }
    })();
    this.refreshInFlight = pending;
    try {
      return await pending;
    } finally {
      if (this.refreshInFlight === pending) {
        this.refreshInFlight = null;
      }
    }
  }

  async ensureRefreshed(): Promise<boolean> {
    return (await this.refreshAuth()) === "ok";
  }

  private async fetchWithAuth(input: string, init: RequestInit = {}): Promise<Response> {
    const credentials = init.credentials ?? "include";
    let resp = await fetch(input, { ...init, credentials });
    if (resp.status !== 401 || init.signal?.aborted) {
      return resp;
    }
    const refreshed = await this.ensureRefreshed();
    if (init.signal?.aborted) {
      return resp;
    }
    if (!refreshed) {
      this.onUnauthorized?.();
      return resp;
    }
    resp = await fetch(input, { ...init, credentials });
    if (resp.status === 401 && !init.signal?.aborted) {
      this.onUnauthorized?.();
    }
    return resp;
  }

  async login(body: {
    password: string;
    totp_code?: string;
    recovery_code?: string;
    device_label?: string;
  }): Promise<{ device_id: string; vault_salt: string; owner_pubkey: string }> {
    const resp = await fetch(`${this.baseURL}/api/auth/login`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async logout(): Promise<void> {
    const resp = await fetch(`${this.baseURL}/api/auth/logout`, {
      method: "POST",
      credentials: "include",
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
  }

  async refresh(): Promise<{ status: string; device_id: string }> {
    const resp = await fetch(`${this.baseURL}/api/auth/refresh`, {
      method: "POST",
      credentials: "include",
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async me(): Promise<AuthMeResponse | null> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/auth/me`);
    if (resp.status === 401) return null;
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async bootstrapDesktopSession(token: string): Promise<{ ok: boolean }> {
    const resp = await fetch(`${this.baseURL}/api/desktop/bootstrap`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async desktopSignWrite<P>(
    machineId: string,
    action: string,
    payload: P
  ): Promise<SignedWriteEnvelope<P>> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/desktop/sign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        machine_id: machineId,
        action,
        payload,
      }),
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    const data = (await resp.json()) as { envelope?: SignedWriteEnvelope<P> };
    if (!data?.envelope || typeof data.envelope !== "object") {
      throw new Error("Desktop sign response missing envelope");
    }
    return data.envelope;
  }

  async listMachines(signal?: AbortSignal): Promise<MachineInfo[]> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/machines`, {
      signal,
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    const data = (await resp.json()) as { machines?: MachineInfo[] };
    return data.machines ?? [];
  }

  async revokeMachine(machineId: string): Promise<{ revoked: string }> {
    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/machines/${encodeURIComponent(machineId)}`,
      {
        method: "DELETE",
      }
    );
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async discoverPeers(opts?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<DiscoverPeersResponse> {
    const query = opts?.refresh ? "?refresh=1" : "";
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/peers/discover${query}`, {
      signal: opts?.signal,
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async probePeer(address: string, signal?: AbortSignal): Promise<ProbePeerResponse> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/peers/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address }),
      signal,
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async pairPeer(req: PairPeerRequest): Promise<PairPeerResponse> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/peers/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async listPeers(signal?: AbortSignal): Promise<ListPeersResponse> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/peers`, {
      signal,
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async removePeer(machineId: string): Promise<{ ok: boolean }> {
    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/peers/${encodeURIComponent(machineId)}`,
      {
        method: "DELETE",
      }
    );
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async getLocalPeerStatus(signal?: AbortSignal): Promise<LocalPeerStatusResponse> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/local/peer-status`, {
      signal,
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async setLocalDiscoverable(discoverable: boolean): Promise<{ discoverable: boolean }> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/local/discoverable`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ discoverable }),
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async generateLocalPairingCode(ttlSeconds?: number): Promise<PairingCodeState> {
    const body = ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {};
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/local/pairing-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async cancelLocalPairingCode(): Promise<PairingCodeState> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/local/pairing-code/cancel`, {
      method: "POST",
    });
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async revokeLocalController(controllerId: string): Promise<RevokeLocalControllerResponse> {
    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/local/controllers/${encodeURIComponent(controllerId)}`,
      {
        method: "DELETE",
      }
    );
    if (!resp.ok) throw await parseResponseError(resp);
    return resp.json();
  }

  async createPairingToken(): Promise<{
    token: string;
    expires_at: number;
    owner_fingerprint: string;
    enroll_command: string;
  }> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/machines/pairing-token`, {
      method: "POST",
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async getSystemVersion(signal?: AbortSignal): Promise<SystemVersionResponse> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/system/version`, {
      signal,
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async getSystemUpdates(
    channel: "release" | "dev",
    refresh = false,
    signal?: AbortSignal
  ): Promise<SystemUpdatesResponse> {
    const params = new URLSearchParams({
      channel,
      refresh: refresh ? "1" : "0",
    });
    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/system/updates?${params.toString()}`,
      { signal }
    );
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async startFleetUpdate(req: FleetUpdateRequest): Promise<FleetUpdateSnapshot> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/system/fleet-update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async getFleetUpdateStatus(signal?: AbortSignal): Promise<FleetUpdateSnapshot | null> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/system/fleet-update/status`, {
      signal,
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return (await resp.json()) as FleetUpdateSnapshot | null;
  }

  async getHubNetworkConfig(signal?: AbortSignal): Promise<NetworkAccelConfigView> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/system/network-config`, {
      signal,
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async setHubNetworkConfig(
    envelope: SignedWriteEnvelope<SetHubNetworkConfigPayload>
  ): Promise<NetworkAccelConfigView> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/system/network-config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envelope),
    });
    if (!resp.ok) throw new Error(await extractErrorText(resp));
    return resp.json();
  }

  async getMachineNetworkConfig(machineId: string): Promise<WireFrame<NetworkAccelConfigView>> {
    return this.rpc<NetworkAccelConfigView>(machineId, ActionGetMachineNetworkConfig, {});
  }

  async setMachineNetworkConfig(
    machineId: string,
    envelope: SignedWriteEnvelope<SetMachineNetworkConfigPayload>
  ): Promise<WireFrame<NetworkAccelConfigView>> {
    return this.signedWriteRPC<NetworkAccelConfigView, SetMachineNetworkConfigPayload>(
      machineId,
      ActionSetMachineNetworkConfig,
      envelope
    );
  }

  private signedWriteRPC<T, P>(
    machineId: string,
    action: string,
    envelope: SignedWriteEnvelope<P>
  ): Promise<WireFrame<T>> {
    return this.rpc<T>(machineId, action, envelope);
  }

  async writeFile(
    machineId: string,
    envelope: SignedWriteEnvelope<FileWriteRequest>
  ): Promise<WireFrame<FileWriteResponse>> {
    return this.signedWriteRPC<FileWriteResponse, FileWriteRequest>(
      machineId,
      ActionFileWrite,
      envelope
    );
  }

  async createFile(
    machineId: string,
    envelope: SignedWriteEnvelope<FileCreateRequest>
  ): Promise<WireFrame<FileCreateResponse>> {
    return this.signedWriteRPC<FileCreateResponse, FileCreateRequest>(
      machineId,
      ActionFileCreate,
      envelope
    );
  }

  async mkdir(
    machineId: string,
    envelope: SignedWriteEnvelope<FileMkdirRequest>
  ): Promise<WireFrame<FileMkdirResponse>> {
    return this.signedWriteRPC<FileMkdirResponse, FileMkdirRequest>(
      machineId,
      ActionFileMkdir,
      envelope
    );
  }

  async renameFile(
    machineId: string,
    envelope: SignedWriteEnvelope<FileRenameRequest>
  ): Promise<WireFrame<FileRenameResponse>> {
    return this.signedWriteRPC<FileRenameResponse, FileRenameRequest>(
      machineId,
      ActionFileRename,
      envelope
    );
  }

  async deleteFile(
    machineId: string,
    envelope: SignedWriteEnvelope<FileDeleteRequest>
  ): Promise<WireFrame<FileDeleteResponse>> {
    return this.signedWriteRPC<FileDeleteResponse, FileDeleteRequest>(
      machineId,
      ActionFileDelete,
      envelope
    );
  }

  async listCLIAccounts(
    machineId: string,
    req: ListCLIAccountsRequest = {}
  ): Promise<WireFrame<ListCLIAccountsResponse>> {
    return this.rpc<ListCLIAccountsResponse>(machineId, ActionListCLIAccounts, req);
  }

  async getCLILoginStatus(
    machineId: string,
    req: GetCLILoginStatusRequest
  ): Promise<WireFrame<GetCLILoginStatusResponse>> {
    return this.rpc<GetCLILoginStatusResponse>(machineId, ActionGetCLILoginStatus, req);
  }

  async startCLILogin(
    machineId: string,
    envelope: SignedWriteEnvelope<StartCLILoginRequest>
  ): Promise<WireFrame<StartCLILoginResponse>> {
    return this.signedWriteRPC<StartCLILoginResponse, StartCLILoginRequest>(
      machineId,
      ActionStartCLILogin,
      envelope
    );
  }

  async submitCLILoginCode(
    machineId: string,
    envelope: SignedWriteEnvelope<SubmitCLILoginCodeRequest>
  ): Promise<WireFrame<SubmitCLILoginCodeResponse>> {
    return this.signedWriteRPC<SubmitCLILoginCodeResponse, SubmitCLILoginCodeRequest>(
      machineId,
      ActionSubmitCLILoginCode,
      envelope
    );
  }

  async cancelCLILogin(
    machineId: string,
    envelope: SignedWriteEnvelope<CancelCLILoginRequest>
  ): Promise<WireFrame<CancelCLILoginResponse>> {
    return this.signedWriteRPC<CancelCLILoginResponse, CancelCLILoginRequest>(
      machineId,
      ActionCancelCLILogin,
      envelope
    );
  }

  async switchCLIAccount(
    machineId: string,
    envelope: SignedWriteEnvelope<SwitchCLIAccountRequest>
  ): Promise<WireFrame<SwitchCLIAccountResponse>> {
    return this.signedWriteRPC<SwitchCLIAccountResponse, SwitchCLIAccountRequest>(
      machineId,
      ActionSwitchCLIAccount,
      envelope
    );
  }

  async refreshCLIAccount(
    machineId: string,
    envelope: SignedWriteEnvelope<RefreshCLIAccountRequest>
  ): Promise<WireFrame<RefreshCLIAccountResponse>> {
    return this.signedWriteRPC<RefreshCLIAccountResponse, RefreshCLIAccountRequest>(
      machineId,
      ActionRefreshCLIAccount,
      envelope
    );
  }

  async updateCLIAccount(
    machineId: string,
    envelope: SignedWriteEnvelope<UpdateCLIAccountRequest>
  ): Promise<WireFrame<UpdateCLIAccountResponse>> {
    return this.signedWriteRPC<UpdateCLIAccountResponse, UpdateCLIAccountRequest>(
      machineId,
      ActionUpdateCLIAccount,
      envelope
    );
  }

  async deleteCLIAccount(
    machineId: string,
    envelope: SignedWriteEnvelope<DeleteCLIAccountRequest>
  ): Promise<WireFrame<DeleteCLIAccountResponse>> {
    return this.signedWriteRPC<DeleteCLIAccountResponse, DeleteCLIAccountRequest>(
      machineId,
      ActionDeleteCLIAccount,
      envelope
    );
  }

  async listCoworkers(
    machineId: string,
    req: ListCoworkersRequest = {}
  ): Promise<WireFrame<ListCoworkersResponse>> {
    return this.rpc<ListCoworkersResponse>(machineId, ActionListCoworkers, req);
  }

  async getCoworker(
    machineId: string,
    req: GetCoworkerRequest
  ): Promise<WireFrame<GetCoworkerResponse>> {
    return this.rpc<GetCoworkerResponse>(machineId, ActionGetCoworker, req);
  }

  async listWorkrooms(
    machineId: string,
    req: ListWorkroomsRequest = {}
  ): Promise<WireFrame<ListWorkroomsResponse>> {
    return this.rpc<ListWorkroomsResponse>(machineId, ActionListWorkrooms, req);
  }

  async getWorkroom(
    machineId: string,
    req: GetWorkroomRequest
  ): Promise<WireFrame<GetWorkroomResponse>> {
    return this.rpc<GetWorkroomResponse>(machineId, ActionGetWorkroom, req);
  }

  async getWorkroomMemory(
    machineId: string,
    req: GetWorkroomMemoryRequest
  ): Promise<WireFrame<GetWorkroomMemoryResponse>> {
    return this.rpc<GetWorkroomMemoryResponse>(machineId, ActionGetWorkroomMemory, req);
  }

  async listMemoryCandidates(
    machineId: string,
    req: ListMemoryCandidatesRequest = {}
  ): Promise<WireFrame<ListMemoryCandidatesResponse>> {
    return this.rpc<ListMemoryCandidatesResponse>(machineId, ActionListMemoryCandidates, req);
  }

  async listMemoryRevisions(
    machineId: string,
    req: ListMemoryRevisionsRequest
  ): Promise<WireFrame<ListMemoryRevisionsResponse>> {
    return this.rpc<ListMemoryRevisionsResponse>(machineId, ActionListMemoryRevisions, req);
  }

  async dismissError(
    machineId: string,
    agent: string,
    sessionId: string
  ): Promise<WireFrame<DismissErrorResponse>> {
    const payload: DismissErrorPayload = {
      agent,
      session_id: sessionId,
    };
    return this.rpc<DismissErrorResponse>(machineId, ActionDismissError, payload);
  }

  async checkHealthz(signal?: AbortSignal): Promise<boolean> {
    try {
      const resp = await fetch(`${this.baseURL}/healthz`, {
        method: "GET",
        cache: "no-store",
        signal,
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async readRawMediaFile(
    machineId: string,
    projectPath: string,
    filePath: string,
    opts?: { ifNoneMatch?: string; signal?: AbortSignal }
  ): Promise<RawMediaFileResult> {
    const params = new URLSearchParams({
      project_path: projectPath,
      path: filePath,
    });
    const headers: Record<string, string> = {
      "X-Hydra-Fetch": "1",
    };
    const inm = opts?.ifNoneMatch?.trim();
    if (inm) {
      headers["If-None-Match"] = inm;
    }

    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/machines/${encodeURIComponent(machineId)}/files/raw?${params.toString()}`,
      {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers,
        signal: opts?.signal,
      }
    );

    if (resp.status === 304) {
      return {
        status: "not_modified",
        etag: resp.headers.get("ETag") ?? inm ?? undefined,
      };
    }

    if (resp.status === 200) {
      const blob = await resp.blob();
      const rawCT = resp.headers.get("Content-Type") || blob.type || "";
      const mimeType = rawCT.split(";")[0]?.trim().toLowerCase() ?? "";
      const sizeHeader = Number(resp.headers.get("X-Hydra-File-Size"));
      const size =
        Number.isFinite(sizeHeader) && sizeHeader >= 0 ? sizeHeader : blob.size;
      const escapedPath = resp.headers.get("X-Hydra-File-Path");
      let resolvedPath = filePath;
      if (escapedPath) {
        try {
          resolvedPath = decodeURIComponent(escapedPath);
        } catch {
          resolvedPath = filePath;
        }
      }
      const etag = resp.headers.get("ETag") ?? undefined;
      return {
        status: "ok",
        blob,
        mimeType,
        size,
        path: resolvedPath,
        etag,
      };
    }

    const text = await resp.text();
    let parsed: { code?: unknown; error?: unknown } | null = null;
    try {
      const val = text ? JSON.parse(text) : null;
      if (val !== null && typeof val === "object") {
        parsed = val as { code?: unknown; error?: unknown };
      }
    } catch {
      parsed = null;
    }
    const code: ErrorCode =
      parsed && isErrorCode(parsed.code)
        ? parsed.code
        : mapStatusToErrorCode(resp.status);
    const message =
      parsed && typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : text.trim() || `HTTP ${resp.status} ${resp.statusText}`.trim();

    // Strict fail-closed fallback allowlist ([R3-5]):
    // ONLY 501 (ERR_NOT_SUPPORTED) and 415 (ERR_UNSUPPORTED_MEDIA) may fall back to file_read.
    // 401/403/404/413/503/5xx MUST NEVER silently fall back.
    if (
      (resp.status === 501 && code === "ERR_NOT_SUPPORTED") ||
      (resp.status === 415 && code === "ERR_UNSUPPORTED_MEDIA")
    ) {
      return {
        status: "fallback",
        httpStatus: resp.status,
        error: { code, message },
      };
    }

    return {
      status: "error",
      httpStatus: resp.status,
      error: { code, message },
    };
  }

  async createMediaStreamTicket(
    machineId: string,
    projectPath: string,
    filePath: string,
    opts?: { signal?: AbortSignal }
  ): Promise<MediaStreamTicketResult> {
    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/machines/${encodeURIComponent(machineId)}/files/media-ticket`,
      {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_path: projectPath,
          path: filePath,
        }),
        signal: opts?.signal,
      }
    );

    const text = await resp.text();
    let parsed: { ticket?: unknown; expires_at?: unknown; code?: unknown; error?: unknown } | null =
      null;
    try {
      const val = text ? JSON.parse(text) : null;
      if (val !== null && typeof val === "object") {
        parsed = val as {
          ticket?: unknown;
          expires_at?: unknown;
          code?: unknown;
          error?: unknown;
        };
      }
    } catch {
      parsed = null;
    }

    if (
      resp.status === 200 &&
      parsed &&
      typeof parsed.ticket === "string" &&
      parsed.ticket.trim() !== "" &&
      typeof parsed.expires_at === "number"
    ) {
      return {
        status: "ok",
        ticket: parsed.ticket,
        expiresAt: parsed.expires_at,
      };
    }

    const code: ErrorCode =
      parsed && isErrorCode(parsed.code)
        ? parsed.code
        : mapStatusToErrorCode(resp.status);
    const message =
      parsed && typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : text.trim() || `HTTP ${resp.status} ${resp.statusText}`.trim();
    return {
      status: "error",
      httpStatus: resp.status,
      error: { code, message },
    };
  }

  buildMediaStreamUrl(
    machineId: string,
    ticket: string,
    opts?: { download?: boolean }
  ): string {
    const params = new URLSearchParams({ ticket });
    if (opts?.download) {
      params.set("download", "1");
    }
    return `${this.baseURL}/api/machines/${encodeURIComponent(machineId)}/files/stream?${params.toString()}`;
  }

  async rpc<T = unknown>(
    machineId: string,
    action: string,
    payload: unknown
  ): Promise<WireFrame<T>> {
    const resp = await this.fetchWithAuth(
      `${this.baseURL}/api/machines/${encodeURIComponent(machineId)}/rpc`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, payload }),
      }
    );

    const text = await resp.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (
      parsed !== null &&
      typeof parsed === "object" &&
      "type" in parsed &&
      (parsed as { type?: unknown }).type === "rpc_response"
    ) {
      return parsed as WireFrame<T>;
    }

    if (!resp.ok) {
      let message = text.trim() || `HTTP ${resp.status} ${resp.statusText}`.trim();
      let code: ErrorCode = mapStatusToErrorCode(resp.status);
      if (parsed !== null && typeof parsed === "object") {
        const obj = parsed as { code?: unknown; error?: unknown };
        if (typeof obj.error === "string" && obj.error.trim()) {
          message = obj.error;
        }
        if (isErrorCode(obj.code)) {
          code = obj.code;
        }
      }
      return {
        type: "rpc_response",
        machine_id: machineId,
        action,
        error: {
          code,
          message,
        },
      };
    }

    return {
      type: "rpc_response",
      machine_id: machineId,
      action,
      error: {
        code: "ERR_INTERNAL",
        message: "Invalid JSON response from hub",
      },
    };
  }

  async streamSessions(
    onMachineChunk: (
      machineId: string,
      mode: string,
      sessions: SessionSummary[],
      caps?: { tmux_available?: boolean; tasks_needs_you?: number }
    ) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const resp = await this.fetchWithAuth(`${this.baseURL}/api/machines/sessions/stream`, {
      signal,
    });
    if (!resp.ok || !resp.body) return;

    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      try {
        const chunk = JSON.parse(line) as {
          machine_id?: string;
          data?: {
            mode?: string;
            sessions?: SessionSummary[];
            tmux_available?: boolean;
            tasks_needs_you?: unknown;
          };
        };
        if (chunk.machine_id && Array.isArray(chunk.data?.sessions)) {
          const caps: { tmux_available?: boolean; tasks_needs_you?: number } = {
            tmux_available: chunk.data.tmux_available,
          };
          if (
            typeof chunk.data.tasks_needs_you === "number" &&
            Number.isFinite(chunk.data.tasks_needs_you)
          ) {
            caps.tasks_needs_you = chunk.data.tasks_needs_you;
          }
          onMachineChunk(
            chunk.machine_id,
            chunk.data.mode ?? "control",
            chunk.data.sessions,
            caps
          );
        }
      } catch {
        // ignore malformed NDJSON line
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        // O(N) cursor scan avoids O(L^2) repeated prefix copies across multi-line chunks.
        let offset = 0;
        let idx: number;
        while ((idx = buf.indexOf("\n", offset)) >= 0) {
          handleLine(buf.slice(offset, idx));
          offset = idx + 1;
        }
        if (offset > 0) {
          buf = offset < buf.length ? buf.slice(offset) : "";
        }
      }
      buf += dec.decode();
      if (buf.trim()) {
        handleLine(buf);
      }
    } finally {
      reader.releaseLock();
    }
  }

  connectWS(onEvent: (frame: WireFrame) => void, onReconnect?: () => void): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let retryMs = WS_RECONNECT_INITIAL_MS;
    let hasConnectedOnce = false;
    let lastActivityAt = Date.now();
    let reconnectEpoch = 0;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const detachAndClose = (socket: WebSocket) => {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      if (ws === socket) {
        ws = null;
      }
      if (this.activeWS === socket) {
        this.activeWS = null;
      }
      try {
        socket.close();
      } catch {
        // ignore close errors on already-broken sockets
      }
    };

    const open = () => {
      if (closed) return;
      clearReconnectTimer();
      const dialEpoch = ++reconnectEpoch;

      const url = this.baseURL
        ? this.baseURL.replace(/^http/i, "ws") + "/ws/client"
        : `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/client`;

      const socket = new WebSocket(url);
      ws = socket;
      this.activeWS = socket;

      socket.onopen = () => {
        if (closed || dialEpoch !== reconnectEpoch) {
          detachAndClose(socket);
          return;
        }
        lastActivityAt = Date.now();
        retryMs = WS_RECONNECT_INITIAL_MS;
        if (hasConnectedOnce) {
          onReconnect?.();
        }
        hasConnectedOnce = true;
      };

      socket.onmessage = (ev) => {
        if (closed || dialEpoch !== reconnectEpoch) return;
        lastActivityAt = Date.now();
        try {
          const parsed = JSON.parse(String(ev.data)) as WireFrame;
          onEvent(parsed);
          for (const listener of this.eventListeners) {
            try {
              listener(parsed);
            } catch {
              // isolate subscriber errors
            }
          }
        } catch {
          // ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (ws === socket) {
          ws = null;
        }
        if (this.activeWS === socket) {
          this.activeWS = null;
        }
        if (closed || dialEpoch !== reconnectEpoch) return;
        const closeEpoch = dialEpoch;
        void (async () => {
          const status = await this.refreshAuth();
          if (closed || closeEpoch !== reconnectEpoch) return;
          if (status === "unauthorized") {
            closed = true;
            this.onUnauthorized?.();
            return;
          }
          clearReconnectTimer();
          const delayMs = computeWSReconnectDelay(retryMs);
          reconnectTimer = setTimeout(open, delayMs);
          retryMs = Math.min(retryMs * 2, WS_RECONNECT_MAX_MS);
        })();
      };
    };

    const controller = {
      reconnectNow: (opts?: WSReconnectNowOptions): boolean => {
        if (closed) return false;
        retryMs = WS_RECONNECT_INITIAL_MS;
        clearReconnectTimer();

        const openState = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
        const connectingState = typeof WebSocket !== "undefined" ? WebSocket.CONNECTING : 0;

        if (!ws || (ws.readyState !== openState && ws.readyState !== connectingState)) {
          if (ws) {
            detachAndClose(ws);
          }
          open();
          return true;
        }

        if (ws.readyState === connectingState) {
          if (opts?.force) {
            detachAndClose(ws);
            open();
            return true;
          }
          return false;
        }

        // Socket reports OPEN: guard against half-open zombie TCP connections after
        // mobile backgrounding or Wi-Fi/cellular switches.
        const staleAfterMs = opts?.staleAfterMs ?? WS_RECONNECT_STALE_AFTER_MS;
        const idleMs = Math.max(0, Date.now() - lastActivityAt);
        if (opts?.force || idleMs >= staleAfterMs) {
          detachAndClose(ws);
          open();
          return true;
        }

        // Lightweight liveness probe: Hub discards client text frames cleanly while a
        // broken/closed transport throws or triggers onclose immediately.
        try {
          ws.send('{"type":"ping"}');
          return false;
        } catch {
          detachAndClose(ws);
          open();
          return true;
        }
      },
    };
    this.activeWSController = controller;

    open();

    return () => {
      closed = true;
      reconnectEpoch++;
      clearReconnectTimer();
      if (this.activeWSController === controller) {
        this.activeWSController = null;
      }
      if (ws) {
        detachAndClose(ws);
      }
    };
  }

  async loadCachedSnapshot(): Promise<CachedSnapshot | null> {
    if (typeof indexedDB === "undefined") return null;
    return loadSnapshotFromDB();
  }

  async saveCachedSnapshot(snapshot: CachedSnapshot): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    await saveSnapshotToDB(snapshot);
  }

  async clearCachedSnapshot(): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    await clearSnapshotFromDB();
  }
}
