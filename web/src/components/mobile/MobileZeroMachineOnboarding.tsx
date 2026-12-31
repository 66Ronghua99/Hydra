import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, KeyRound, Laptop, Loader2, QrCode, Radar } from "lucide-react";
import type { HydraClient } from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { useFleetStore } from "../../stores/fleetStore.js";
import { useUiModalStore } from "../../stores/uiModalStore.js";
import {
  QrPairingError,
  hasNativeQRScan,
  pairPeerFromQrUri,
  requestNativeQRScan,
  type QrPairProgress,
} from "../../utils/mobileBridge.js";

export interface MobileZeroMachineOnboardingProps {
  client: HydraClient;
  onSelectMachine: (machineId: string) => void;
  onOpenAddMachine: () => void;
}

export function MobileZeroMachineOnboarding({
  client,
  onSelectMachine,
  onOpenAddMachine,
}: MobileZeroMachineOnboardingProps) {
  const { t } = useTranslation();
  const mountedRef = useRef(true);
  const onboardingQrAbortRef = useRef<AbortController | null>(null);
  const onboardingQrBusyRef = useRef(false);
  const [onboardingQrScanning, setOnboardingQrScanning] = useState(false);
  const [onboardingQrProgress, setOnboardingQrProgress] = useState<QrPairProgress | null>(null);
  const [onboardingQrErr, setOnboardingQrErr] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onboardingQrAbortRef.current?.abort();
      onboardingQrAbortRef.current = null;
      onboardingQrBusyRef.current = false;
    };
  }, []);

  const nativeQrAvailable = hasNativeQRScan();

  const handleOnboardingScanQr = async () => {
    if (!nativeQrAvailable) {
      onOpenAddMachine();
      return;
    }
    if (onboardingQrBusyRef.current) return;
    onboardingQrBusyRef.current = true;
    setOnboardingQrErr("");
    setOnboardingQrScanning(true);
    let controller: AbortController | null = null;
    try {
      const scanned = await requestNativeQRScan();
      if (mountedRef.current) {
        setOnboardingQrScanning(false);
      }
      if (!mountedRef.current || !scanned) return;

      controller = new AbortController();
      onboardingQrAbortRef.current = controller;
      const result = await pairPeerFromQrUri(client, scanned, {
        signal: controller.signal,
        onAttempt: (progress) => {
          if (mountedRef.current) {
            setOnboardingQrProgress(progress);
          }
        },
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      onSelectMachine(result.peer.machine_id);
      const refreshed = await client.listMachines().catch(() => null);
      if (mountedRef.current && Array.isArray(refreshed)) {
        useFleetStore.getState().setMachines(refreshed);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      if (mountedRef.current) {
        if (err instanceof QrPairingError) {
          setOnboardingQrErr(
            err.kind === "pubkey_mismatch"
              ? t("desktopDevices.qrPubKeyMismatch")
              : t("desktopDevices.qrInvalidUri", { reason: err.message })
          );
        } else {
          setOnboardingQrErr(
            err instanceof Error && err.message.trim()
              ? err.message
              : t("desktopDevices.errGeneric")
          );
        }
      }
    } finally {
      if (controller && onboardingQrAbortRef.current === controller) {
        onboardingQrAbortRef.current = null;
      }
      onboardingQrBusyRef.current = false;
      if (mountedRef.current) {
        setOnboardingQrScanning(false);
        setOnboardingQrProgress(null);
      }
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-4 py-8 flex items-center justify-center">
      <section
        data-testid="mobile-zero-machine-onboarding"
        aria-label={t("desktopDevices.mobileOnboardingTitle")}
        className="w-full max-w-sm rounded-2xl border border-line bg-surface p-5 shadow-sm space-y-4 text-center"
      >
        <div className="mx-auto h-12 w-12 rounded-2xl border border-accent-line/50 bg-accent-subtle text-accent-text flex items-center justify-center">
          <Laptop className="h-6 w-6" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-base font-semibold tracking-tight text-fg">
            {t("desktopDevices.mobileOnboardingTitle")}
          </h1>
          <p className="text-xs text-fg-muted leading-relaxed">
            {t("desktopDevices.mobileOnboardingDesc")}
          </p>
        </div>

        {onboardingQrProgress && (
          <div
            data-testid="mobile-onboarding-qr-status"
            className="rounded-xl border border-accent-line/50 bg-accent-subtle px-3 py-2 text-xs text-accent-text flex items-center justify-center gap-2 text-left"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
            <span className="break-all">
              {t("desktopDevices.qrPairingAttempt", {
                name:
                  onboardingQrProgress.peerName ||
                  t("desktopDevices.qrPairingFallbackName"),
                address: onboardingQrProgress.address,
                index: String(onboardingQrProgress.index),
                total: String(onboardingQrProgress.total),
              })}
            </span>
          </div>
        )}

        {onboardingQrErr && (
          <div
            role="alert"
            data-testid="mobile-onboarding-qr-error"
            className="rounded-xl border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2 text-left"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span className="break-words">{onboardingQrErr}</span>
          </div>
        )}

        <div className="space-y-2.5 pt-1">
          <button
            type="button"
            data-testid="mobile-onboarding-scan-qr-btn"
            disabled={onboardingQrScanning || onboardingQrProgress !== null}
            onClick={() => void handleOnboardingScanQr()}
            className="w-full h-11 inline-flex items-center justify-center gap-2 rounded-xl bg-accent hover:bg-accent-hover disabled:opacity-50 px-4 text-xs font-semibold text-accent-fg shadow-xs transition"
          >
            {onboardingQrScanning || onboardingQrProgress !== null ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <QrCode className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {onboardingQrScanning
                ? t("desktopDevices.qrScanning")
                : t("desktopDevices.mobileOnboardingScanQr")}
            </span>
          </button>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              data-testid="mobile-onboarding-manual-btn"
              disabled={onboardingQrScanning || onboardingQrProgress !== null}
              onClick={() => {
                useUiModalStore.getState().setAddDeviceInitialTab("manual");
                onOpenAddMachine();
              }}
              className="h-10 inline-flex items-center justify-center gap-1.5 rounded-xl border border-line bg-canvas hover:bg-hover disabled:opacity-50 px-3 text-xs font-medium text-fg transition"
            >
              <KeyRound className="h-3.5 w-3.5 text-fg-secondary shrink-0" aria-hidden="true" />
              <span className="truncate">{t("desktopDevices.mobileOnboardingManual")}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-onboarding-discover-btn"
              disabled={onboardingQrScanning || onboardingQrProgress !== null}
              onClick={() => {
                useUiModalStore.getState().setAddDeviceInitialTab("discover");
                onOpenAddMachine();
              }}
              className="h-10 inline-flex items-center justify-center gap-1.5 rounded-xl border border-line bg-canvas hover:bg-hover disabled:opacity-50 px-3 text-xs font-medium text-fg transition"
            >
              <Radar className="h-3.5 w-3.5 text-fg-secondary shrink-0" aria-hidden="true" />
              <span className="truncate">{t("desktopDevices.mobileOnboardingDiscover")}</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
