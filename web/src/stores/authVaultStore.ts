import { create } from "zustand";
import {
  DesktopWriteSigner,
  HydraClient,
  VaultKeyManager,
  type AuthMeResponse,
  type WriteSigner,
} from "@hydra/protocol";
import { clearAllRuntimeMemoryCaches } from "../cache/cacheLifecycle.js";
import {
  bootstrapDesktopTokenIfPresent,
  isDesktopLocalAuth,
} from "../utils/desktopBootstrap.js";

export { bootstrapDesktopTokenIfPresent, isDesktopLocalAuth };

export type AuthMeta = AuthMeResponse & {
  has_local_agent?: boolean;
};

/**
 * Returns true when the current local gateway (`desktop_local`) has a co-located
 * agent-server capable of pairing phones via QR code. Controller-only mobile
 * gateways return `has_local_agent: false` from `/api/auth/me`.
 */
export function hasLocalPeerAgent(meta: AuthMeta | null | undefined): boolean {
  const hasLocal = meta?.has_local_agent;
  if (!isDesktopLocalAuth(meta)) {
    return false;
  }
  return hasLocal !== false;
}

export interface SessionTeardownDeps {
  resetFleetSync: () => void;
  resetTaskNotifications: () => void;
  clearLocalSessionState: () => void;
  clearRuntimeCaches?: () => void;
  logout: () => Promise<void>;
  clearCachedSnapshot: () => Promise<void>;
  lockVault: (clearPersisted: boolean) => Promise<void>;
}

export async function executeSessionTeardown(
  deps: SessionTeardownDeps,
  opts: { callServerLogout: boolean; clearPersistedVault: boolean }
): Promise<void> {
  const clearCaches = deps.clearRuntimeCaches ?? clearAllRuntimeMemoryCaches;
  clearCaches();
  deps.resetFleetSync();
  deps.resetTaskNotifications();
  if (opts.callServerLogout) {
    try {
      await deps.logout();
    } catch {
      // proceed with local lock & logout
    }
    await deps.clearCachedSnapshot().catch(() => {});
    await deps.lockVault(opts.clearPersistedVault).catch(() => {});
    clearCaches();
    deps.resetFleetSync();
    deps.resetTaskNotifications();
  } else {
    void deps.clearCachedSnapshot().catch(() => {});
    void deps.lockVault(opts.clearPersistedVault).catch(() => {});
  }
  deps.clearLocalSessionState();
}

export interface AuthVaultState {
  // Strictly in-memory singletons; Remote Web signing keys live exclusively as non-extractable
  // Web Crypto CryptoKeys inside VaultKeyManager / IndexedDB (never localStorage or Zustand persist).
  // In desktop_local mode, `vault` mounts a DesktopWriteSigner backed by the loopback gateway.
  client: HydraClient;
  remoteVault: VaultKeyManager;
  vault: WriteSigner;
  authMeta: AuthMeta | null;
  checkedAuth: boolean;
  unlocked: boolean;
  showUnlock: boolean;

  setAuthMeta: (meta: AuthMeta | null) => void;
  activateDesktopLocal: (meta: AuthMeta) => void;
  setCheckedAuth: (checked: boolean) => void;
  setUnlocked: (unlocked: boolean) => void;
  setShowUnlock: (show: boolean) => void;
  toggleUnlock: () => void;
  resetAuthSession: () => void;
}

const initialClient = new HydraClient();
const initialRemoteVault = new VaultKeyManager();

export const useAuthVaultStore = create<AuthVaultState>((set, get) => ({
  client: initialClient,
  remoteVault: initialRemoteVault,
  vault: initialRemoteVault,
  authMeta: null,
  checkedAuth: false,
  unlocked: false,
  showUnlock: false,

  setAuthMeta: (authMeta) => {
    if (isDesktopLocalAuth(authMeta)) {
      get().activateDesktopLocal(authMeta);
      return;
    }
    set((state) => ({
      authMeta,
      vault: state.remoteVault,
      unlocked: state.remoteVault.isUnlocked(),
    }));
  },

  activateDesktopLocal: (authMeta) => {
    const { client, vault } = get();
    const desktopSigner =
      vault instanceof DesktopWriteSigner ? vault : new DesktopWriteSigner(client);
    set({
      authMeta,
      vault: desktopSigner,
      unlocked: true,
      showUnlock: false,
    });
  },

  setCheckedAuth: (checkedAuth) => set({ checkedAuth }),
  setUnlocked: (unlocked) => set({ unlocked }),
  setShowUnlock: (showUnlock) => {
    if (showUnlock && isDesktopLocalAuth(get().authMeta)) {
      return;
    }
    set({ showUnlock });
  },

  toggleUnlock: () => {
    const { unlocked, vault, authMeta } = get();
    if (isDesktopLocalAuth(authMeta)) {
      return;
    }
    if (unlocked) {
      void vault
        .lock(true)
        .catch(() => {})
        .then(() => {
          if (!vault.isUnlocked()) {
            set({ unlocked: false });
          }
        });
    } else {
      set({ showUnlock: true });
    }
  },

  resetAuthSession: () =>
    set((state) => ({
      vault: state.remoteVault,
      unlocked: false,
      showUnlock: false,
      authMeta: null,
    })),
}));
