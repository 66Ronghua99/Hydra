import { create } from "zustand";
import { HydraClient, VaultKeyManager } from "@hydra/protocol";
import { clearAllRuntimeMemoryCaches } from "../cache/cacheLifecycle.js";

export interface AuthMeta {
  vault_salt: string;
  owner_pubkey: string;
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
  // Strictly in-memory singletons; signing keys live exclusively as non-extractable
  // Web Crypto CryptoKeys inside VaultKeyManager / IndexedDB (never localStorage or Zustand persist).
  client: HydraClient;
  vault: VaultKeyManager;
  authMeta: AuthMeta | null;
  checkedAuth: boolean;
  unlocked: boolean;
  showUnlock: boolean;

  setAuthMeta: (meta: AuthMeta | null) => void;
  setCheckedAuth: (checked: boolean) => void;
  setUnlocked: (unlocked: boolean) => void;
  setShowUnlock: (show: boolean) => void;
  toggleUnlock: () => void;
  resetAuthSession: () => void;
}

export const useAuthVaultStore = create<AuthVaultState>((set, get) => ({
  client: new HydraClient(),
  vault: new VaultKeyManager(),
  authMeta: null,
  checkedAuth: false,
  unlocked: false,
  showUnlock: false,

  setAuthMeta: (authMeta) => set({ authMeta }),
  setCheckedAuth: (checkedAuth) => set({ checkedAuth }),
  setUnlocked: (unlocked) => set({ unlocked }),
  setShowUnlock: (showUnlock) => set({ showUnlock }),

  toggleUnlock: () => {
    const { unlocked, vault } = get();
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
    set({
      unlocked: false,
      showUnlock: false,
      authMeta: null,
    }),
}));
