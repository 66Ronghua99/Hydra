import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, ShieldAlert } from "lucide-react";
import { useTranslation } from "../i18n/index.js";
import { buildRootlessSharedEnrollGuide } from "../utils/tailscaleEnroll.js";
import { copyTextWithFallback } from "../utils/clipboard.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "./mobile/MobileBackStackContext.js";

export type EnrollModalMode = "standard" | "rootless_shared";

export interface EnrollModalState {
  command: string;
  fingerprint: string;
  expiresAt: number;
  token?: string;
}

export interface EnrollMachineModalProps {
  enroll: EnrollModalState;
  onClose: () => void;
  /** Optional initial tab mode (defaults to "standard"). */
  initialMode?: EnrollModalMode;
  /** Optional Hub origin override for deterministic testing. */
  hubOriginOverride?: string;
}

type CopyKey = "standard" | "wizard" | "manual" | "fingerprint" | "token" | "acl";

export function EnrollMachineModal({
  enroll,
  onClose,
  initialMode = "standard",
  hubOriginOverride,
}: EnrollMachineModalProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<EnrollModalMode>(initialMode);
  const [copiedKey, setCopiedKey] = useState<CopyKey | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);

  useEffect(() => {
    copySeqRef.current += 1;
    setCopiedKey(null);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [enroll.command, mode]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const rootlessGuide = useMemo(
    () =>
      buildRootlessSharedEnrollGuide({
        hubOrigin:
          hubOriginOverride ??
          (typeof window !== "undefined" && window.location?.origin ? window.location.origin : null),
        fallbackCommand: enroll.command,
        fingerprint: enroll.fingerprint,
        token: enroll.token,
      }),
    [hubOriginOverride, enroll.command, enroll.fingerprint, enroll.token]
  );

  const handleCopy = (key: CopyKey, text: string) => {
    if (!text) return;
    const seq = ++copySeqRef.current;
    void copyTextWithFallback(text).then((ok) => {
      if (!ok || !mountedRef.current || copySeqRef.current !== seq) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (!mountedRef.current || copySeqRef.current !== seq) return;
        setCopiedKey(null);
      }, 1500);
    });
  };

  useMobileBackLayer({
    id: "enroll-machine-modal",
    active: true,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: onClose,
  });

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-overlay p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("enroll.ariaLabel")}
    >
      <div className="w-full sm:max-w-xl max-h-[90dvh] flex flex-col rounded-t-2xl sm:rounded-2xl border border-line bg-surface text-fg shadow-2xl overflow-hidden safe-pb">
        <div className="shrink-0 px-5 pt-5 pb-3 border-b border-line-subtle space-y-3">
          <h3 className="text-sm font-semibold tracking-tight text-fg">
            {t("enroll.title")}
          </h3>

          {/* Mode Switcher: Standard vs Rootless Shared Linux (Tailscale UDS) */}
          <div
            role="tablist"
            aria-label={t("enroll.modeAria")}
            className="grid grid-cols-2 gap-1.5 rounded-xl border border-line-subtle bg-surface-subtle p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "standard"}
              data-testid="enroll-mode-standard"
              onClick={() => setMode("standard")}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition truncate ${
                mode === "standard"
                  ? "bg-surface text-fg shadow-xs border border-line-subtle"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {t("enroll.mode.standard")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "rootless_shared"}
              data-testid="enroll-mode-rootless"
              onClick={() => setMode("rootless_shared")}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition truncate ${
                mode === "rootless_shared"
                  ? "bg-surface text-fg shadow-xs border border-line-subtle"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {t("enroll.mode.rootlessShared")}
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3.5">
          {mode === "standard" ? (
            <>
              <p className="text-[11px] text-fg-muted font-mono break-all">
                {t("enroll.ownerFingerprint", { fingerprint: enroll.fingerprint })}
              </p>
              <pre className="rounded-lg border border-line-subtle bg-code p-3 text-xs font-mono text-code-fg overflow-x-auto whitespace-pre-wrap break-all">
                {enroll.command}
              </pre>
              <p className="text-[11px] text-fg-muted" data-testid="enroll-desktop-paste-hint">
                {t("enroll.desktopPasteHint")}
              </p>
            </>
          ) : (
            <div data-testid="enroll-rootless-panel" className="space-y-3.5 min-w-0">
              {/* Shared Host Security Notice */}
              <div className="rounded-lg border border-warning-line bg-warning-subtle px-3 py-2.5 flex items-start gap-2 text-[11px] text-warning leading-relaxed">
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{t("enroll.rootlessSecurityNote")}</span>
              </div>

              {/* 1. Recommended Wizard Command (zero plaintext token) */}
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg">
                    {t("enroll.rootlessWizardLabel")}
                  </span>
                  <button
                    type="button"
                    data-testid="enroll-copy-wizard"
                    onClick={() => handleCopy("wizard", rootlessGuide.wizardCommand)}
                    className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition shrink-0"
                  >
                    {copiedKey === "wizard" ? (
                      <Check className="h-3 w-3 shrink-0" />
                    ) : (
                      <Copy className="h-3 w-3 shrink-0" />
                    )}
                    <span>{copiedKey === "wizard" ? t("common.copied") : t("common.copy")}</span>
                  </button>
                </div>
                <pre
                  data-testid="enroll-rootless-wizard-cmd"
                  className="rounded-lg border border-line-subtle bg-code p-2.5 text-[11px] font-mono text-code-fg overflow-x-auto whitespace-pre-wrap break-all"
                >
                  {rootlessGuide.wizardCommand}
                </pre>
              </div>

              {/* 2. Manual Equivalent Command (--token-file - over Tailscale UDS) */}
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg">
                    {t("enroll.rootlessManualLabel")}
                  </span>
                  <button
                    type="button"
                    data-testid="enroll-copy-manual"
                    onClick={() => handleCopy("manual", rootlessGuide.manualCommand)}
                    className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition shrink-0"
                  >
                    {copiedKey === "manual" ? (
                      <Check className="h-3 w-3 shrink-0" />
                    ) : (
                      <Copy className="h-3 w-3 shrink-0" />
                    )}
                    <span>{copiedKey === "manual" ? t("common.copied") : t("common.copy")}</span>
                  </button>
                </div>
                <pre
                  data-testid="enroll-rootless-manual-cmd"
                  className="rounded-lg border border-line-subtle bg-code p-2.5 text-[11px] font-mono text-code-fg overflow-x-auto whitespace-pre-wrap break-all"
                >
                  {rootlessGuide.manualCommand}
                </pre>
              </div>

              {/* 3. Separated Owner Fingerprint & Pairing Token Copy Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="rounded-lg border border-line-subtle bg-surface-subtle p-2.5 space-y-1.5 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-fg-secondary truncate">
                      {t("enroll.fingerprintLabel")}
                    </span>
                    <button
                      type="button"
                      data-testid="enroll-copy-fingerprint"
                      onClick={() => handleCopy("fingerprint", enroll.fingerprint)}
                      className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition shrink-0"
                    >
                      {copiedKey === "fingerprint" ? (
                        <Check className="h-3 w-3 shrink-0" />
                      ) : (
                        <Copy className="h-3 w-3 shrink-0" />
                      )}
                      <span>
                        {copiedKey === "fingerprint" ? t("common.copied") : t("common.copy")}
                      </span>
                    </button>
                  </div>
                  <div className="font-mono text-[11px] text-fg break-all select-all">
                    {enroll.fingerprint}
                  </div>
                </div>

                <div className="rounded-lg border border-line-subtle bg-surface-subtle p-2.5 space-y-1.5 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-fg-secondary truncate">
                      {t("enroll.pairingTokenLabel")}
                    </span>
                    <button
                      type="button"
                      disabled={!rootlessGuide.token}
                      data-testid="enroll-copy-token"
                      onClick={() => handleCopy("token", rootlessGuide.token)}
                      className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2 text-[11px] text-fg-secondary hover:text-fg transition shrink-0"
                    >
                      {copiedKey === "token" ? (
                        <Check className="h-3 w-3 shrink-0" />
                      ) : (
                        <Copy className="h-3 w-3 shrink-0" />
                      )}
                      <span>{copiedKey === "token" ? t("common.copied") : t("common.copy")}</span>
                    </button>
                  </div>
                  <div
                    data-testid="enroll-separate-token"
                    className="font-mono text-[11px] text-fg break-all select-all"
                  >
                    {rootlessGuide.token || t("enroll.tokenUnavailable")}
                  </div>
                </div>
              </div>

              {/* 4. Least-Privilege Tailscale ACL Template (tag:hydra-worker) */}
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-fg">
                    {t("enroll.aclTemplateLabel")}
                  </span>
                  <button
                    type="button"
                    data-testid="enroll-copy-acl"
                    onClick={() => handleCopy("acl", rootlessGuide.aclJson)}
                    className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface-subtle hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg transition shrink-0"
                  >
                    {copiedKey === "acl" ? (
                      <Check className="h-3 w-3 shrink-0" />
                    ) : (
                      <Copy className="h-3 w-3 shrink-0" />
                    )}
                    <span>{copiedKey === "acl" ? t("common.copied") : t("enroll.copyAcl")}</span>
                  </button>
                </div>
                <pre
                  data-testid="enroll-acl-template"
                  className="rounded-lg border border-line-subtle bg-code p-2.5 text-[11px] font-mono text-code-fg overflow-x-auto whitespace-pre"
                >
                  {rootlessGuide.aclJson}
                </pre>
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 flex justify-end gap-2 border-t border-line-subtle px-5 py-3 bg-surface-subtle">
          {mode === "standard" && (
            <button
              type="button"
              onClick={() => handleCopy("standard", enroll.command)}
              className="rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-2 text-xs font-semibold text-accent-fg transition"
            >
              {copiedKey === "standard" ? t("common.copied") : t("enroll.copyCommand")}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-line hover:bg-hover px-3.5 py-2 text-xs text-fg-secondary hover:text-fg transition"
          >
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
