import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Globe,
  Laptop,
  Loader2,
  Monitor,
  Plus,
  QrCode,
  RefreshCw,
  Server,
  Wifi,
  X,
} from "lucide-react";
import type {
  DiscoveredPeer,
  DiscoverPeersResponse,
  HydraClient,
  KnownPeerRecord,
  PeerDiscoverySource,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import {
  createAbortableLatestGate,
  formatPairingCodeDisplay,
  formatPeerOSLabel,
  mapPeerErrorToMessage,
  sanitizePairingCodeInput,
} from "../../utils/desktopPeers.js";
import {
  QrPairingError,
  hasNativeQRScan,
  isHydraPairingUriInput,
  pairPeerFromQrUri,
  requestNativeQRScan,
  type QrPairProgress,
} from "../../utils/mobileBridge.js";
import { useUiModalStore } from "../../stores/uiModalStore.js";

export interface AddDeviceModalProps {
  client: HydraClient;
  onPaired: (peer: KnownPeerRecord) => void | Promise<void>;
  onClose: () => void;
  initialDiscoverData?: DiscoverPeersResponse | null;
  initialTab?: "discover" | "manual";
  initialSelectedPeer?: DiscoveredPeer | null;
}

function PeerOSIcon({ osName }: { osName?: string }) {
  const norm = (osName ?? "").toLowerCase();
  if (norm === "darwin" || norm === "macos") {
    return <Laptop className="h-4 w-4 text-fg-secondary shrink-0" aria-hidden="true" />;
  }
  if (norm === "windows") {
    return <Monitor className="h-4 w-4 text-fg-secondary shrink-0" aria-hidden="true" />;
  }
  return <Server className="h-4 w-4 text-fg-secondary shrink-0" aria-hidden="true" />;
}

export function AddDeviceModal({
  client,
  onPaired,
  onClose,
  initialDiscoverData = null,
  initialTab,
  initialSelectedPeer = null,
}: AddDeviceModalProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const mountedRef = useRef(true);
  const discoverGateRef = useRef(createAbortableLatestGate());
  const probeGateRef = useRef(createAbortableLatestGate());
  const qrAbortRef = useRef<AbortController | null>(null);
  const pairBusyRef = useRef(false);

  const storeInitialTab = useUiModalStore((s) => s.addDeviceInitialTab);
  const resolvedInitialTab = initialTab ?? storeInitialTab;

  const [tab, setTab] = useState<"discover" | "manual">(resolvedInitialTab);
  const [discoverData, setDiscoverData] = useState<DiscoverPeersResponse | null>(
    initialDiscoverData
  );
  const [discoverLoading, setDiscoverLoading] = useState<boolean>(
    initialDiscoverData === null && resolvedInitialTab === "discover"
  );
  const [discoverErr, setDiscoverErr] = useState("");

  const [manualAddress, setManualAddress] = useState("");
  const [manualCodeDigits, setManualCodeDigits] = useState("");
  const [probing, setProbing] = useState(false);
  const [manualErr, setManualErr] = useState("");

  const [selectedPeer, setSelectedPeer] = useState<DiscoveredPeer | null>(initialSelectedPeer);
  const [selectedAddress, setSelectedAddress] = useState<string>(
    initialSelectedPeer?.addresses?.[0] ?? ""
  );
  const [codeDigits, setCodeDigits] = useState("");
  const [pairing, setPairing] = useState(false);
  const [pairErr, setPairErr] = useState("");

  const [qrScanning, setQrScanning] = useState(false);
  const [qrProgress, setQrProgress] = useState<QrPairProgress | null>(null);
  const [qrErr, setQrErr] = useState("");
  const nativeQrAvailable = hasNativeQRScan();
  const isBusyPairing = pairing || qrScanning || qrProgress !== null;

  const cancelActiveProbe = useCallback(() => {
    probeGateRef.current.cancel();
    setProbing(false);
  }, []);

  const runDiscover = useCallback(
    async (refresh: boolean) => {
      const gate = discoverGateRef.current;
      const { seq, signal } = gate.begin();
      setDiscoverLoading(true);
      setDiscoverErr("");
      try {
        const res = await client.discoverPeers({ refresh, signal });
        if (!mountedRef.current || !gate.isCurrent(seq, signal)) return;
        setDiscoverData(res);
      } catch (err) {
        if (!mountedRef.current || !gate.isCurrent(seq, signal)) return;
        setDiscoverErr(mapPeerErrorToMessage(err, tRef.current));
      } finally {
        if (mountedRef.current && gate.isCurrent(seq, signal)) {
          setDiscoverLoading(false);
        }
      }
    },
    [client]
  );

  useEffect(() => {
    mountedRef.current = true;
    const discoverGate = discoverGateRef.current;
    const probeGate = probeGateRef.current;
    return () => {
      mountedRef.current = false;
      discoverGate.cancel();
      probeGate.cancel();
      qrAbortRef.current?.abort();
      qrAbortRef.current = null;
      pairBusyRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialDiscoverData !== null) return;
    void runDiscover(false);
  }, [initialDiscoverData, runDiscover]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !isBusyPairing) {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, isBusyPairing]);

  const mapQrPairingError = useCallback((err: unknown): string => {
    if (err instanceof QrPairingError) {
      if (err.kind === "pubkey_mismatch") {
        return tRef.current("desktopDevices.qrPubKeyMismatch");
      }
      return tRef.current("desktopDevices.qrInvalidUri", { reason: err.message });
    }
    return mapPeerErrorToMessage(err, tRef.current);
  }, []);

  const executeQrPairingLocked = useCallback(
    async (rawUri: string, targetErrorSetter: (msg: string) => void) => {
      cancelActiveProbe();
      targetErrorSetter("");
      setQrErr("");
      const controller = new AbortController();
      qrAbortRef.current = controller;
      try {
        const result = await pairPeerFromQrUri(client, rawUri, {
          signal: controller.signal,
          onAttempt: (progress) => {
            if (mountedRef.current) {
              setQrProgress(progress);
            }
          },
        });
        if (!mountedRef.current || controller.signal.aborted) return;
        await onPaired(result.peer);
        if (mountedRef.current) {
          onClose();
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        if (mountedRef.current) {
          targetErrorSetter(mapQrPairingError(err));
        }
      } finally {
        if (qrAbortRef.current === controller) {
          qrAbortRef.current = null;
        }
        if (mountedRef.current) {
          setQrProgress(null);
        }
      }
    },
    [cancelActiveProbe, client, mapQrPairingError, onClose, onPaired]
  );

  const runQrPairing = useCallback(
    async (rawUri: string, targetErrorSetter: (msg: string) => void) => {
      if (pairBusyRef.current) return;
      pairBusyRef.current = true;
      try {
        await executeQrPairingLocked(rawUri, targetErrorSetter);
      } finally {
        pairBusyRef.current = false;
      }
    },
    [executeQrPairingLocked]
  );

  const handleNativeQrScan = async () => {
    if (pairBusyRef.current) return;
    pairBusyRef.current = true;
    setQrErr("");
    setManualErr("");
    setQrScanning(true);
    try {
      const scanned = await requestNativeQRScan();
      if (mountedRef.current) {
        setQrScanning(false);
      }
      if (!mountedRef.current || !scanned) return;
      await executeQrPairingLocked(scanned, setQrErr);
    } finally {
      pairBusyRef.current = false;
      if (mountedRef.current) {
        setQrScanning(false);
        setQrProgress(null);
      }
    }
  };

  const handleSelectTab = (nextTab: "discover" | "manual") => {
    if (nextTab !== "manual") {
      cancelActiveProbe();
    }
    setTab(nextTab);
  };

  const beginPairPeer = (peer: DiscoveredPeer, preferredAddress?: string) => {
    cancelActiveProbe();
    setSelectedPeer(peer);
    setSelectedAddress(preferredAddress?.trim() || peer.addresses[0] || "");
    setCodeDigits("");
    setPairErr("");
  };

  const handleProbeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const addr = manualAddress.trim();
    if (!addr || probing || isBusyPairing) return;
    if (isHydraPairingUriInput(addr)) {
      await runQrPairing(addr, setManualErr);
      return;
    }
    if (manualCodeDigits.length > 0 && manualCodeDigits.length !== 6) {
      setManualErr(tRef.current("desktopDevices.errCodeIncomplete"));
      return;
    }
    if (manualCodeDigits.length === 6) {
      if (pairBusyRef.current) return;
      pairBusyRef.current = true;
      cancelActiveProbe();
      setPairing(true);
      setManualErr("");
      try {
        const res = await client.pairPeer({
          address: addr,
          addresses: [addr],
          code: manualCodeDigits,
        });
        if (!mountedRef.current) return;
        await onPaired(res.peer);
        if (mountedRef.current) {
          onClose();
        }
      } catch (err) {
        if (mountedRef.current) {
          setManualErr(mapPeerErrorToMessage(err, tRef.current));
        }
      } finally {
        pairBusyRef.current = false;
        if (mountedRef.current) {
          setPairing(false);
        }
      }
      return;
    }
    const gate = probeGateRef.current;
    const { seq, signal } = gate.begin();
    setProbing(true);
    setManualErr("");
    try {
      const res = await client.probePeer(addr, signal);
      if (!mountedRef.current || !gate.isCurrent(seq, signal)) return;
      beginPairPeer(res.peer, res.peer.addresses[0] || addr);
    } catch (err) {
      if (!mountedRef.current || !gate.isCurrent(seq, signal)) return;
      setManualErr(mapPeerErrorToMessage(err, tRef.current));
    } finally {
      if (mountedRef.current && gate.isCurrent(seq, signal)) {
        setProbing(false);
      }
    }
  };

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPeer || codeDigits.length !== 6 || pairBusyRef.current) return;
    const primaryAddr = selectedAddress || selectedPeer.addresses[0] || manualAddress.trim();
    if (!primaryAddr) {
      setPairErr(tRef.current("desktopDevices.errInvalidAddress"));
      return;
    }
    pairBusyRef.current = true;
    setPairing(true);
    setPairErr("");
    try {
      const res = await client.pairPeer({
        address: primaryAddr,
        addresses:
          selectedPeer.addresses.length > 0 ? selectedPeer.addresses : [primaryAddr],
        code: codeDigits,
      });
      if (!mountedRef.current) return;
      await onPaired(res.peer);
      if (mountedRef.current) {
        onClose();
      }
    } catch (err) {
      if (mountedRef.current) {
        setPairErr(mapPeerErrorToMessage(err, tRef.current));
      }
    } finally {
      pairBusyRef.current = false;
      if (mountedRef.current) {
        setPairing(false);
      }
    }
  };

  const renderSourceBadge = (source: PeerDiscoverySource) => {
    const label =
      source === "tailscale"
        ? t("desktopDevices.sourceTailscale")
        : source === "lan"
          ? t("desktopDevices.sourceLan")
          : t("desktopDevices.sourceManual");
    return (
      <span
        key={source}
        className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
          source === "tailscale"
            ? "border-accent-line bg-accent-subtle text-accent-text"
            : "border-line bg-canvas text-fg-muted"
        }`}
      >
        {source === "tailscale" ? (
          <Globe className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        ) : (
          <Wifi className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        )}
        <span>{label}</span>
      </span>
    );
  };

  const visiblePeers = (discoverData?.peers ?? []).filter((p) => !p.is_self);

  return (
    <div
      data-testid="add-device-modal-backdrop"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-overlay p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("desktopDevices.addDeviceTitle")}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusyPairing) onClose();
      }}
    >
      <div
        data-testid="add-device-modal"
        className="w-full sm:max-w-lg max-h-[90dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-line bg-surface text-fg shadow-2xl overflow-hidden safe-pb"
      >
        <div className="px-5 pt-4 pb-3 border-b border-line-subtle flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold tracking-tight text-fg">
              {selectedPeer
                ? t("desktopDevices.enterCodeTitle")
                : t("desktopDevices.addDeviceTitle")}
            </h2>
            <p className="mt-0.5 text-xs text-fg-muted leading-relaxed">
              {selectedPeer
                ? t("desktopDevices.enterCodeDesc", { name: selectedPeer.name })
                : t("desktopDevices.addDeviceSubtitle")}
            </p>
          </div>
          <button
            type="button"
            disabled={isBusyPairing}
            onClick={onClose}
            aria-label={t("desktopDevices.closeAria")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {!selectedPeer && nativeQrAvailable && (
          <div className="px-5 pt-3 shrink-0">
            <button
              type="button"
              data-testid="add-device-scan-qr-btn"
              disabled={isBusyPairing}
              onClick={() => void handleNativeQrScan()}
              className="w-full rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 px-4 py-3 text-left text-accent-fg shadow-xs transition flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="h-9 w-9 rounded-lg bg-white/15 flex items-center justify-center shrink-0">
                  {qrScanning || qrProgress ? (
                    <Loader2 className="h-4.5 w-4.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <QrCode className="h-4.5 w-4.5" aria-hidden="true" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight">
                    {qrScanning
                      ? t("desktopDevices.qrScanning")
                      : t("desktopDevices.scanQrButton")}
                  </div>
                  <div className="mt-0.5 text-[11px] opacity-85 truncate">
                    {t("desktopDevices.scanQrButtonDesc")}
                  </div>
                </div>
              </div>
            </button>
          </div>
        )}

        {!selectedPeer && (qrProgress || qrErr) && (
          <div className="px-5 pt-2.5 shrink-0 space-y-2">
            {qrProgress && (
              <div
                data-testid="qr-pairing-status"
                className="rounded-lg border border-accent-line/50 bg-accent-subtle px-3 py-2 text-xs text-accent-text flex items-center gap-2"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
                <span className="break-all">
                  {t("desktopDevices.qrPairingAttempt", {
                    name: qrProgress.peerName || t("desktopDevices.qrPairingFallbackName"),
                    address: qrProgress.address,
                    index: String(qrProgress.index),
                    total: String(qrProgress.total),
                  })}
                </span>
              </div>
            )}
            {qrErr && (
              <div
                role="alert"
                data-testid="qr-pairing-error"
                className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="break-words">{qrErr}</span>
              </div>
            )}
          </div>
        )}

        {!selectedPeer && (
          <div className="px-5 pt-3 flex items-center justify-between gap-2 shrink-0">
            <div
              role="tablist"
              aria-label={t("desktopDevices.addDeviceTitle")}
              className="inline-flex rounded-lg border border-line bg-canvas p-0.5"
            >
              <button
                type="button"
                role="tab"
                data-testid="add-device-tab-discover"
                aria-selected={tab === "discover"}
                onClick={() => handleSelectTab("discover")}
                className={`h-7 rounded-md px-3 text-xs font-medium transition ${
                  tab === "discover"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t("desktopDevices.tabDiscover")}
              </button>
              <button
                type="button"
                role="tab"
                data-testid="add-device-tab-manual"
                aria-selected={tab === "manual"}
                onClick={() => handleSelectTab("manual")}
                className={`h-7 rounded-md px-3 text-xs font-medium transition ${
                  tab === "manual"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t("desktopDevices.tabManual")}
              </button>
            </div>

            {tab === "discover" && (
              <button
                type="button"
                data-testid="add-device-refresh-btn"
                disabled={discoverLoading}
                onClick={() => void runDiscover(true)}
                className="h-7 inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas hover:bg-hover px-2.5 text-xs font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition shrink-0"
              >
                <RefreshCw
                  className={`h-3 w-3 ${discoverLoading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>{t("desktopDevices.refresh")}</span>
              </button>
            )}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3">
          {selectedPeer ? (
            <form onSubmit={(e) => void handlePairSubmit(e)} className="space-y-4">
              <div
                data-testid="selected-peer-summary"
                className="rounded-xl border border-line bg-canvas p-3 flex items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-9 w-9 rounded-lg border border-line bg-surface flex items-center justify-center shrink-0">
                    <PeerOSIcon osName={selectedPeer.os} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-fg truncate">
                      {selectedPeer.name}
                    </div>
                    <div className="text-[11px] text-fg-muted truncate">
                      {[formatPeerOSLabel(selectedPeer.os, selectedPeer.arch), selectedPeer.version]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                    {selectedAddress && (
                      <div className="text-[11px] font-mono text-fg-faint truncate">
                        {selectedAddress}
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap justify-end gap-1 shrink-0">
                  {selectedPeer.sources.map(renderSourceBadge)}
                </div>
              </div>

              {!selectedPeer.pairable && (
                <div
                  data-testid="pair-code-guidance"
                  className="rounded-lg border border-accent-line/40 bg-accent-subtle/60 px-3 py-2 text-[11px] text-fg-secondary leading-relaxed"
                >
                  {t("desktopDevices.enterCodeGuideNotPairable", { name: selectedPeer.name })}
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="hydra-pairing-code-input"
                  className="block text-xs font-medium text-fg-secondary"
                >
                  {t("desktopDevices.codeInputLabel")}
                </label>
                <input
                  id="hydra-pairing-code-input"
                  data-testid="pairing-code-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  placeholder={t("desktopDevices.codeInputPlaceholder")}
                  value={formatPairingCodeDisplay(codeDigits)}
                  onChange={(e) => {
                    setCodeDigits(sanitizePairingCodeInput(e.target.value));
                    if (pairErr) setPairErr("");
                  }}
                  className="w-full rounded-xl border border-line bg-input px-4 py-3 text-center font-mono text-2xl font-semibold tracking-[0.28em] text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none"
                />
                <p className="text-[11px] text-fg-muted">
                  {t("desktopDevices.codeInputHint")}
                </p>
              </div>

              {pairErr && (
                <div
                  role="alert"
                  data-testid="pair-error-alert"
                  className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="break-words">{pairErr}</span>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  disabled={pairing}
                  onClick={() => {
                    setSelectedPeer(null);
                    setCodeDigits("");
                    setPairErr("");
                  }}
                  className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>{t("desktopDevices.back")}</span>
                </button>
                <button
                  type="submit"
                  data-testid="pair-submit-btn"
                  disabled={pairing || codeDigits.length !== 6}
                  className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-4 text-xs font-semibold text-accent-fg transition"
                >
                  {pairing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>
                    {pairing ? t("desktopDevices.pairing") : t("desktopDevices.pairConfirm")}
                  </span>
                </button>
              </div>
            </form>
          ) : tab === "discover" ? (
            <>
              {discoverData && !discoverData.tailscale_available && (
                <div
                  data-testid="tailscale-unavailable-notice"
                  className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-2 text-[11px] text-warning leading-relaxed"
                >
                  {t("desktopDevices.tailscaleUnavailableBanner")}
                </div>
              )}

              {discoverErr && (
                <div
                  role="alert"
                  className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="break-words">{discoverErr}</span>
                </div>
              )}

              {discoverLoading && visiblePeers.length === 0 ? (
                <div className="py-10 flex flex-col items-center justify-center gap-2 text-xs text-fg-muted">
                  <Loader2 className="h-5 w-5 animate-spin text-accent-text" />
                  <span>{t("desktopDevices.scanning")}</span>
                </div>
              ) : visiblePeers.length === 0 ? (
                <div
                  data-testid="discover-empty-state"
                  className="rounded-xl border border-dashed border-line bg-canvas/60 px-4 py-7 text-center space-y-2"
                >
                  <p className="text-xs font-semibold text-fg">
                    {t("desktopDevices.emptyTitle")}
                  </p>
                  <p className="text-[11px] text-fg-muted leading-relaxed">
                    {t("desktopDevices.emptyDesc")}
                  </p>
                  <p className="text-[11px] text-fg-faint leading-relaxed">
                    {t("desktopDevices.emptyHintManual")}
                  </p>
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => handleSelectTab("manual")}
                      className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg-secondary hover:text-fg transition"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t("desktopDevices.tabManual")}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  {visiblePeers.map((peer) => (
                    <div
                      key={peer.machine_id}
                      data-testid={`discovered-peer-${peer.machine_id}`}
                      className="rounded-xl border border-line bg-canvas p-3 flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="h-9 w-9 rounded-lg border border-line bg-surface flex items-center justify-center shrink-0">
                          <PeerOSIcon osName={peer.os} />
                        </div>
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <span className="text-xs font-semibold text-fg truncate">
                              {peer.name}
                            </span>
                            {peer.sources.map(renderSourceBadge)}
                            {peer.pairable && !peer.already_paired && (
                              <span
                                data-testid={`peer-ready-badge-${peer.machine_id}`}
                                className="inline-flex items-center rounded-md border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium text-success"
                              >
                                {t("desktopDevices.readyToPair")}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-fg-muted truncate">
                            {[formatPeerOSLabel(peer.os, peer.arch), peer.version]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                          {peer.addresses[0] && (
                            <div className="text-[11px] font-mono text-fg-faint truncate">
                              {peer.addresses[0]}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {peer.already_paired ? (
                          <span
                            data-testid={`peer-added-badge-${peer.machine_id}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-success-line bg-success-subtle px-2.5 py-1 text-[11px] font-medium text-success"
                          >
                            <Check className="h-3 w-3" />
                            <span>{t("desktopDevices.alreadyAdded")}</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            data-testid={`peer-connect-btn-${peer.machine_id}`}
                            onClick={() => beginPairPeer(peer)}
                            className="h-7 inline-flex items-center rounded-lg bg-accent hover:bg-accent-hover px-3 text-xs font-semibold text-accent-fg transition"
                          >
                            {t("desktopDevices.connect")}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <form onSubmit={(e) => void handleProbeSubmit(e)} className="space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="hydra-manual-address-input"
                  className="block text-xs font-medium text-fg-secondary"
                >
                  {t("desktopDevices.manualAddressLabel")}
                </label>
                <input
                  id="hydra-manual-address-input"
                  data-testid="manual-address-input"
                  type="text"
                  autoFocus
                  autoComplete="off"
                  placeholder={t("desktopDevices.manualAddressPlaceholder")}
                  value={manualAddress}
                  onChange={(e) => {
                    setManualAddress(e.target.value);
                    if (manualErr) setManualErr("");
                  }}
                  className="w-full rounded-lg border border-line bg-input px-3 py-2 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none"
                />
                <p className="text-[11px] text-fg-muted leading-relaxed">
                  {t("desktopDevices.manualAddressHint")}
                </p>
              </div>

              {!isHydraPairingUriInput(manualAddress) && (
                <div className="space-y-1.5">
                  <label
                    htmlFor="hydra-manual-code-input"
                    className="block text-xs font-medium text-fg-secondary"
                  >
                    {t("desktopDevices.manualCodeLabel")}
                  </label>
                  <input
                    id="hydra-manual-code-input"
                    data-testid="manual-code-input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder={t("desktopDevices.codeInputPlaceholder")}
                    value={formatPairingCodeDisplay(manualCodeDigits)}
                    onChange={(e) => {
                      setManualCodeDigits(sanitizePairingCodeInput(e.target.value));
                      if (manualErr) setManualErr("");
                    }}
                    className="w-full rounded-lg border border-line bg-input px-3 py-2 text-center font-mono text-lg font-semibold tracking-[0.24em] text-fg placeholder:text-fg-faint focus:border-accent-line focus:outline-none"
                  />
                  <p className="text-[11px] text-fg-muted leading-relaxed">
                    {t("desktopDevices.manualCodeHint")}
                  </p>
                </div>
              )}

              {manualErr && (
                <div
                  role="alert"
                  data-testid="manual-probe-error"
                  className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="break-words">{manualErr}</span>
                </div>
              )}

              <div className="flex justify-end pt-1">
                <button
                  type="submit"
                  data-testid="manual-probe-btn"
                  disabled={probing || isBusyPairing || manualAddress.trim().length === 0}
                  className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-4 text-xs font-semibold text-accent-fg transition"
                >
                  {(probing || pairing || qrProgress !== null) && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                  <span>
                    {pairing || qrProgress
                      ? t("desktopDevices.pairing")
                      : probing
                        ? t("desktopDevices.probing")
                        : isHydraPairingUriInput(manualAddress) || manualCodeDigits.length === 6
                          ? t("desktopDevices.pairConfirm")
                          : t("desktopDevices.probeButton")}
                  </span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
