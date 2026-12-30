import { validatePeerHostPort } from "@hydra/protocol/p2p";
import {
  getHydraPeerTransport,
  type HydraPeerTransportNative,
  type NativeEventSubscription,
} from "../../modules/hydra-peer-transport";
import type { DiscoveredMdnsPeer } from "../types/peer";

export interface MdnsBrowserCallbacks {
  onPeersChange: (peers: DiscoveredMdnsPeer[]) => void;
  onStopped?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Lifecycle-bounded wrapper over Android NsdManager + WifiManager.MulticastLock
 * discovery in `HydraPeerTransport`.
 */
export class MobileMdnsBrowser {
  private readonly nativeMod: HydraPeerTransportNative | null;
  private readonly peersByService = new Map<string, DiscoveredMdnsPeer>();
  private subs: NativeEventSubscription[] = [];
  private scanning = false;

  constructor(nativeModuleOverride?: HydraPeerTransportNative | null) {
    this.nativeMod =
      nativeModuleOverride !== undefined ? nativeModuleOverride : getHydraPeerTransport();
  }

  isAvailable(): boolean {
    return this.nativeMod !== null;
  }

  isScanning(): boolean {
    return this.scanning;
  }

  async start(callbacks: MdnsBrowserCallbacks, maxDurationMs: number = 30_000): Promise<void> {
    if (!this.nativeMod) {
      callbacks.onError?.(new Error("LAN mDNS discovery requires Android native module"));
      return;
    }
    this.stop();
    this.peersByService.clear();
    callbacks.onPeersChange([]);

    this.subs = [
      this.nativeMod.addListener("onMdnsPeerFound", (ev) => {
        let validatedAddress: string;
        try {
          validatedAddress = validatePeerHostPort(ev.address);
        } catch {
          // Drop untrusted/malformed LAN mDNS advertisements.
          return;
        }
        const peer: DiscoveredMdnsPeer = {
          serviceName: ev.serviceName,
          machineId: ev.machineId,
          name: ev.name || ev.machineId,
          os: ev.os,
          arch: ev.arch,
          version: ev.version,
          port: ev.port,
          address: validatedAddress,
          discoveredAt: Date.now(),
        };
        this.peersByService.set(ev.serviceName, peer);
        callbacks.onPeersChange(this.sortedPeers());
      }),
      this.nativeMod.addListener("onMdnsPeerLost", (ev) => {
        if (this.peersByService.delete(ev.serviceName)) {
          callbacks.onPeersChange(this.sortedPeers());
        }
      }),
      this.nativeMod.addListener("onMdnsDiscoveryStopped", () => {
        this.clearSubscriptions();
        if (this.scanning) {
          this.scanning = false;
          callbacks.onStopped?.();
        }
      }),
    ];

    this.scanning = true;
    try {
      await this.nativeMod.startMdnsDiscovery(maxDurationMs);
    } catch (err) {
      this.stop();
      callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  stop(): void {
    this.scanning = false;
    this.clearSubscriptions();
    if (this.nativeMod) {
      try {
        this.nativeMod.stopMdnsDiscovery();
      } catch {
        // Ignore stop errors.
      }
    }
  }

  private clearSubscriptions(): void {
    for (const sub of this.subs) {
      try {
        sub.remove();
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.subs = [];
  }

  private sortedPeers(): DiscoveredMdnsPeer[] {
    return Array.from(this.peersByService.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  }
}
