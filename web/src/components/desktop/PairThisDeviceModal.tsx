import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Radio,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type {
  HydraClient,
  LocalPeerStatusResponse,
  TrustedControllerRecord,
} from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { PeerPairingQrCode } from "./PeerPairingQrCode.js";
import { useTranslation } from "../../i18n/index.js";
import {
  computeRemainingSeconds,
  createAbortableLatestGate,
  formatCountdownSeconds,
  formatPairingCodeDisplay,
  mapPeerErrorToMessage,
} from "../../utils/desktopPeers.js";

export interface PairThisDeviceModalProps {
  client: HydraClient;
  onClose: () => void;
  initialStatus?: LocalPeerStatusResponse | null;
}

export function PairThisDeviceModal({
  client,
  onClose,
  initialStatus = null,
}: PairThisDeviceModalProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const mountedRef = useRef(true);
  const statusGateRef = useRef(createAbortableLatestGate());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoGenerateAttemptedRef = useRef<boolean>(
    Boolean(initialStatus?.pairing?.active)
  );

  const [status, setStatus] = useState<LocalPeerStatusResponse | null>(initialStatus);
  const [loading, setLoading] = useState<boolean>(initialStatus === null);
  const [errMsg, setErrMsg] = useState("");
  const [togglingDiscoverable, setTogglingDiscoverable] = useState(false);
  const [generatingCode, setGeneratingCode] = useState(false);
  const [cancellingCode, setCancellingCode] = useState(false);
  const [hadGeneratedCode, setHadGeneratedCode] = useState(
    Boolean(initialStatus?.pairing?.active)
  );
  const [remainingSeconds, setRemainingSeconds] = useState<number>(() =>
    computeRemainingSeconds(initialStatus?.pairing)
  );
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<TrustedControllerRecord | null>(null);
  const [revoking, setRevoking] = useState(false);

  const loadStatus = useCallback(async () => {
    const gate = statusGateRef.current;
    const { seq, signal } = gate.begin();
    setLoading(true);
    setErrMsg("");
    try {
      const res = await client.getLocalPeerStatus(signal);
      if (!mountedRef.current || !gate.isCurrent(seq, signal)) return;
      setStatus(res);
      setRemainingSeconds(computeRemainingSeconds(res.pairing));
      if (res.pairing?.active) {
        setHadGeneratedCode(true);
      }
    } catch (err) {
      if (!mountedRef.current || !gate.isCurrent(seq, signal)) return;
      setErrMsg(mapPeerErrorToMessage(err, tRef.current));
    } finally {
      if (mountedRef.current && gate.isCurrent(seq, signal)) {
        setLoading(false);
      }
    }
  }, [client]);

  useEffect(() => {
    mountedRef.current = true;
    const statusGate = statusGateRef.current;
    return () => {
      mountedRef.current = false;
      statusGate.cancel();
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (initialStatus !== null) return;
    void loadStatus();
  }, [initialStatus, loadStatus]);

  useEffect(() => {
    const pairing = status?.pairing;
    if (!pairing?.active) {
      setRemainingSeconds(0);
      return;
    }
    const initial = computeRemainingSeconds(pairing);
    setRemainingSeconds(initial);
    if (initial <= 0) {
      return;
    }
    const timer = setInterval(() => {
      const next = computeRemainingSeconds(pairing);
      setRemainingSeconds(next);
      if (next <= 0) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [status?.pairing]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !confirmRevoke && !revoking) {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmRevoke, revoking, onClose]);

  const handleToggleDiscoverable = async () => {
    if (!status || !status.available || togglingDiscoverable) return;
    const nextVal = !status.discoverable;
    setTogglingDiscoverable(true);
    setErrMsg("");
    try {
      const res = await client.setLocalDiscoverable(nextVal);
      if (mountedRef.current) {
        setStatus((prev) => (prev ? { ...prev, discoverable: res.discoverable } : prev));
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrMsg(mapPeerErrorToMessage(err, tRef.current));
      }
    } finally {
      if (mountedRef.current) {
        setTogglingDiscoverable(false);
      }
    }
  };

  const handleGenerateCode = useCallback(async () => {
    if (generatingCode) return;
    setGeneratingCode(true);
    setErrMsg("");
    try {
      const pairing = await client.generateLocalPairingCode();
      if (mountedRef.current) {
        setHadGeneratedCode(true);
        setStatus((prev) => (prev ? { ...prev, pairing } : prev));
        setRemainingSeconds(computeRemainingSeconds(pairing));
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrMsg(mapPeerErrorToMessage(err, tRef.current));
      }
    } finally {
      if (mountedRef.current) {
        setGeneratingCode(false);
      }
    }
  }, [client, generatingCode]);

  useEffect(() => {
    if (
      loading ||
      generatingCode ||
      cancellingCode ||
      autoGenerateAttemptedRef.current ||
      !status ||
      !status.available
    ) {
      return;
    }
    if (status.pairing?.active && computeRemainingSeconds(status.pairing) > 0 && status.pairing.code) {
      autoGenerateAttemptedRef.current = true;
      return;
    }
    autoGenerateAttemptedRef.current = true;
    void handleGenerateCode();
  }, [status, loading, generatingCode, cancellingCode, handleGenerateCode]);

  const handleCancelCode = async () => {
    if (cancellingCode) return;
    setCancellingCode(true);
    setErrMsg("");
    try {
      const pairing = await client.cancelLocalPairingCode();
      if (mountedRef.current) {
        setHadGeneratedCode(false);
        setStatus((prev) => (prev ? { ...prev, pairing } : prev));
        setRemainingSeconds(0);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrMsg(mapPeerErrorToMessage(err, tRef.current));
      }
    } finally {
      if (mountedRef.current) {
        setCancellingCode(false);
      }
    }
  };

  const handleCopyAddress = async (addr: string) => {
    try {
      await navigator.clipboard.writeText(addr);
      if (!mountedRef.current) return;
      setCopiedAddr(addr);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedAddr((cur) => (cur === addr ? null : cur));
        }
      }, 1800);
    } catch {
      // Clipboard unavailable in restricted context.
    }
  };

  const handleConfirmRevoke = async () => {
    if (!confirmRevoke || confirmRevoke.is_local || revoking) return;
    setRevoking(true);
    setErrMsg("");
    try {
      await client.revokeLocalController(confirmRevoke.controller_id);
      if (!mountedRef.current) return;
      const targetId = confirmRevoke.controller_id;
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              controllers: prev.controllers.filter((c) => c.controller_id !== targetId),
            }
          : prev
      );
      setConfirmRevoke(null);
    } catch (err) {
      if (mountedRef.current) {
        setErrMsg(mapPeerErrorToMessage(err, tRef.current));
        setConfirmRevoke(null);
      }
    } finally {
      if (mountedRef.current) {
        setRevoking(false);
      }
    }
  };

  const activeCode =
    status?.pairing?.active && remainingSeconds > 0 && status.pairing.code
      ? status.pairing.code
      : null;
  const codeExpired =
    Boolean(status?.available) &&
    hadGeneratedCode &&
    !activeCode &&
    (Boolean(status?.pairing?.active) || Boolean(status?.pairing?.code));

  return (
    <>
      <div
        data-testid="pair-this-device-modal-backdrop"
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-overlay p-0 sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-label={t("desktopDevices.pairThisDeviceTitle")}
        onClick={(e) => {
          if (e.target === e.currentTarget && !confirmRevoke && !revoking) onClose();
        }}
      >
        <div
          data-testid="pair-this-device-modal"
          className="w-full sm:max-w-lg max-h-[90dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-line bg-surface text-fg shadow-2xl overflow-hidden safe-pb"
        >
          <div className="px-5 pt-4 pb-3 border-b border-line-subtle flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold tracking-tight text-fg">
                {t("desktopDevices.pairThisDeviceTitle")}
              </h2>
              <p className="mt-0.5 text-xs text-fg-muted leading-relaxed">
                {t("desktopDevices.pairThisDeviceSubtitle")}
              </p>
            </div>
            <button
              type="button"
              disabled={revoking}
              onClick={onClose}
              aria-label={t("desktopDevices.closeAria")}
              className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
            {errMsg && (
              <div
                role="alert"
                data-testid="local-peer-error-alert"
                className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="break-words">{errMsg}</span>
              </div>
            )}

            {loading ? (
              <div className="py-10 flex items-center justify-center gap-2 text-xs text-fg-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent-text" />
                <span>{t("common.loading")}</span>
              </div>
            ) : !status || !status.available ? (
              <div
                data-testid="local-agent-unavailable"
                className="rounded-xl border border-dashed border-line bg-canvas/60 px-4 py-7 text-center space-y-2.5"
              >
                <Radio className="h-6 w-6 mx-auto text-fg-muted" aria-hidden="true" />
                <p className="text-xs font-semibold text-fg">
                  {t("desktopDevices.localAgentUnavailableTitle")}
                </p>
                <p className="text-[11px] text-fg-muted leading-relaxed">
                  {t("desktopDevices.localAgentUnavailableDesc")}
                </p>
                <div>
                  <button
                    type="button"
                    onClick={() => void loadStatus()}
                    className="h-7 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg-secondary hover:text-fg transition"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>{t("desktopDevices.retry")}</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* 1. Discoverable Toggle + Reachable Addresses */}
                <section className="rounded-xl border border-line bg-canvas p-3.5 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-fg">
                        {t("desktopDevices.allowDiscoveryTitle")}
                      </div>
                      <p className="text-[11px] text-fg-muted leading-relaxed">
                        {t("desktopDevices.allowDiscoveryDesc")}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      data-testid="local-discoverable-toggle"
                      aria-checked={status.discoverable}
                      aria-label={t("desktopDevices.allowDiscoveryTitle")}
                      disabled={togglingDiscoverable}
                      onClick={() => void handleToggleDiscoverable()}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition ${
                        status.discoverable
                          ? "border-accent-line bg-accent"
                          : "border-line bg-surface"
                      } disabled:opacity-50`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          status.discoverable ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>

                  <div className="pt-2 border-t border-line-subtle space-y-1.5">
                    <div className="text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
                      {t("desktopDevices.addressesLabel")}
                    </div>
                    {status.addresses.length === 0 ? (
                      <p className="text-[11px] text-fg-faint">
                        {t("desktopDevices.noAddresses")}
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {status.addresses.map((addr) => (
                          <div
                            key={addr}
                            className="flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-surface px-2.5 py-1.5"
                          >
                            <span className="text-[11px] font-mono text-fg truncate">{addr}</span>
                            <button
                              type="button"
                              onClick={() => void handleCopyAddress(addr)}
                              className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-canvas hover:bg-hover px-2 text-[10.5px] font-medium text-fg-secondary hover:text-fg transition shrink-0"
                            >
                              {copiedAddr === addr ? (
                                <>
                                  <Check className="h-3 w-3 text-success" />
                                  <span className="text-success">
                                    {t("desktopDevices.copiedAddress")}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  <span>{t("desktopDevices.copyAddress")}</span>
                                </>
                              )}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>

                {/* 2. 6-Digit Temporary Pairing Code */}
                <section className="rounded-xl border border-line bg-canvas p-3.5 space-y-3">
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-3.5 w-3.5 text-accent-text shrink-0" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-fg">
                      {t("desktopDevices.pairingCodeSection")}
                    </h3>
                  </div>

                  {activeCode ? (
                    <div
                      data-testid="local-pairing-code-active"
                      className="rounded-xl border border-accent-line/60 bg-surface p-4 text-center space-y-2.5"
                    >
                      <div
                        data-testid="local-pairing-code-value"
                        className="font-mono text-3xl font-bold tracking-[0.22em] text-fg tabular-nums select-all"
                      >
                        {formatPairingCodeDisplay(activeCode)}
                      </div>
                      <div
                        data-testid="local-pairing-code-countdown"
                        className="text-[11px] font-medium text-accent-text tabular-nums"
                      >
                        {t("desktopDevices.expiresIn", {
                          time: formatCountdownSeconds(remainingSeconds),
                        })}
                      </div>
                      <PeerPairingQrCode
                        code={activeCode}
                        machineId={status.machine_id}
                        machinePubKey={status.machine_pubkey}
                        name={status.name}
                        addresses={status.addresses}
                        onRetry={() => {
                          if (!status.machine_pubkey || status.addresses.length === 0) {
                            void loadStatus();
                          } else {
                            void handleGenerateCode();
                          }
                        }}
                      />
                      <div className="flex items-center justify-center gap-2 pt-1">
                        <button
                          type="button"
                          data-testid="local-pairing-regenerate-btn"
                          disabled={generatingCode || cancellingCode}
                          onClick={() => void handleGenerateCode()}
                          className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition"
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${generatingCode ? "animate-spin" : ""}`}
                          />
                          <span>{t("desktopDevices.regenerateCode")}</span>
                        </button>
                        <button
                          type="button"
                          data-testid="local-pairing-cancel-btn"
                          disabled={generatingCode || cancellingCode}
                          onClick={() => void handleCancelCode()}
                          className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-muted hover:text-danger disabled:opacity-40 transition"
                        >
                          <span>{t("desktopDevices.cancelCode")}</span>
                        </button>
                      </div>
                    </div>
                  ) : codeExpired ? (
                    <div
                      data-testid="local-pairing-code-expired"
                      className="rounded-xl border border-warning-line bg-warning-subtle/50 p-3.5 text-center space-y-2"
                    >
                      <p className="text-xs font-semibold text-warning">
                        {t("desktopDevices.codeExpired")}
                      </p>
                      <p className="text-[11px] text-fg-muted">
                        {t("desktopDevices.codeExpiredHint")}
                      </p>
                      <button
                        type="button"
                        data-testid="local-pairing-generate-btn"
                        disabled={generatingCode}
                        onClick={() => void handleGenerateCode()}
                        className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-4 text-xs font-semibold text-accent-fg transition"
                      >
                        {generatingCode && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        <span>{t("desktopDevices.generateCode")}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <p className="text-[11px] text-fg-muted leading-relaxed">
                        {t("desktopDevices.pairingCodeIdleDesc")}
                      </p>
                      <button
                        type="button"
                        data-testid="local-pairing-generate-btn"
                        disabled={generatingCode}
                        onClick={() => void handleGenerateCode()}
                        className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-4 text-xs font-semibold text-accent-fg transition"
                      >
                        {generatingCode && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        <span>
                          {generatingCode
                            ? t("desktopDevices.generatingCode")
                            : t("desktopDevices.generateCode")}
                        </span>
                      </button>
                    </div>
                  )}
                </section>

                {/* 3. Authorized Controllers */}
                <section className="rounded-xl border border-line bg-canvas p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-fg">
                      {t("desktopDevices.authorizedControllers")}
                    </h3>
                    <span className="text-[11px] text-fg-muted tabular-nums">
                      {t("desktopDevices.controllersCount", {
                        count: status.controllers.length,
                      })}
                    </span>
                  </div>

                  {status.controllers.length === 0 ? (
                    <p className="text-[11px] text-fg-faint">
                      {t("desktopDevices.noControllers")}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {status.controllers.map((ctrl) => (
                        <div
                          key={ctrl.controller_id}
                          data-testid={`authorized-controller-${ctrl.controller_id}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-surface px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-xs font-medium text-fg truncate">
                                {ctrl.name || ctrl.controller_id}
                              </span>
                              {ctrl.is_local && (
                                <span
                                  data-testid={`controller-local-badge-${ctrl.controller_id}`}
                                  className="inline-flex items-center gap-1 rounded-md border border-accent-line bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent-text shrink-0"
                                >
                                  <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
                                  <span>{t("desktopDevices.thisDevice")}</span>
                                </span>
                              )}
                            </div>
                            <div className="text-[10.5px] font-mono text-fg-faint truncate">
                              {ctrl.controller_id}
                            </div>
                          </div>

                          {!ctrl.is_local && (
                            <button
                              type="button"
                              data-testid={`revoke-controller-btn-${ctrl.controller_id}`}
                              onClick={() => setConfirmRevoke(ctrl)}
                              className="h-7 inline-flex items-center gap-1 rounded-lg border border-line bg-canvas hover:border-danger-line hover:bg-danger-subtle hover:text-danger px-2.5 text-[11px] font-medium text-fg-secondary transition shrink-0"
                            >
                              <Trash2 className="h-3 w-3" aria-hidden="true" />
                              <span>{t("desktopDevices.revokeController")}</span>
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </div>
      </div>

      <ConfirmActionModal
        open={Boolean(confirmRevoke)}
        title={t("desktopDevices.revokeControllerTitle")}
        description={t("desktopDevices.revokeControllerDesc", {
          name: confirmRevoke?.name || confirmRevoke?.controller_id || "",
        })}
        confirmLabel={
          revoking
            ? t("desktopDevices.revokingController")
            : t("desktopDevices.revokeControllerConfirm")
        }
        tone="danger"
        busy={revoking}
        onConfirm={() => void handleConfirmRevoke()}
        onCancel={() => {
          if (!revoking) setConfirmRevoke(null);
        }}
      />
    </>
  );
}
