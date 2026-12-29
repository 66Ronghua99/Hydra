import React, { useState } from "react";
import { AlertTriangle, CheckCircle2, Server, Trash2 } from "lucide-react";
import type { HydraClient, MachineInfo } from "@hydra/protocol";
import { useTranslation } from "../i18n/index.js";

export async function executeMachineRevoke(
  client: Pick<HydraClient, "revokeMachine">,
  target: Pick<MachineInfo, "machine_id" | "name">,
  onRevoked?: (machineId: string) => void
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await client.revokeMachine(target.machine_id);
    onRevoked?.(target.machine_id);
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Failed to remove machine",
    };
  }
}

export interface RegisteredMachinesCardProps {
  client: HydraClient;
  activeMachineId: string | null;
  machines: MachineInfo[];
  revokeNotice: string;
  onRevokeNoticeChange: (notice: string) => void;
  onMachineRevoked?: (machineId: string) => void;
  initialConfirmRevokeId?: string | null;
  initialRevokeError?: string;
}

export function RegisteredMachinesCard({
  client,
  activeMachineId,
  machines,
  revokeNotice,
  onRevokeNoticeChange,
  onMachineRevoked,
  initialConfirmRevokeId = null,
  initialRevokeError = "",
}: RegisteredMachinesCardProps) {
  const { t } = useTranslation();
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(initialConfirmRevokeId);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeErr, setRevokeErr] = useState(initialRevokeError);

  if (machines.length === 0) return null;

  const handleConfirmRevoke = async (target: MachineInfo) => {
    if (revokingId) return;
    setRevokingId(target.machine_id);
    setRevokeErr("");
    onRevokeNoticeChange("");
    try {
      const res = await executeMachineRevoke(client, target, onMachineRevoked);
      if (res.ok) {
        setConfirmRevokeId(null);
        onRevokeNoticeChange(t("machines.noticeRemoved", { name: target.name }));
      } else {
        setRevokeErr(res.error || t("machines.errRemove"));
      }
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="space-y-2" data-testid="registered-machines-section">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
          <Server className="h-3.5 w-3.5 text-accent-text shrink-0" />
          <span>{t("machines.registeredHeading")}</span>
        </div>
        <span className="text-[11px] text-fg-muted">
          {t("machines.registeredCount", { count: machines.length })}
        </span>
      </div>

      {revokeErr && (
        <div
          role="alert"
          data-testid="machine-revoke-error"
          className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
        >
          {revokeErr}
        </div>
      )}

      {revokeNotice && (
        <div
          role="status"
          data-testid="machine-revoke-notice"
          className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{revokeNotice}</span>
        </div>
      )}

      <div className="rounded-xl border border-line-subtle bg-surface-subtle divide-y divide-line-subtle">
        {machines.map((m) => {
          const isActive = activeMachineId === m.machine_id;
          const isConfirming = confirmRevokeId === m.machine_id;
          const isRevoking = revokingId === m.machine_id;
          return (
            <div
              key={m.machine_id}
              data-testid={`registered-machine-row-${m.machine_id}`}
              className="px-3.5 py-2.5 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span
                    className={`h-2 w-2 rounded-full shrink-0 ${
                      m.online ? "bg-success-solid" : "bg-fg-faint"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-fg truncate">
                        {m.name}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          m.online
                            ? "bg-success-subtle text-success border border-success-line"
                            : "bg-hover text-fg-muted border border-line-subtle"
                        }`}
                      >
                        {m.online ? t("machines.statusOnline") : t("machines.statusOffline")}
                      </span>
                      {isActive && (
                        <span className="rounded bg-accent-subtle border border-accent-line px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                          {t("machines.activeBadge")}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-fg-muted truncate">
                      {m.machine_id}
                      {m.os ? ` · ${m.os}` : ""}
                      {m.arch ? `/${m.arch}` : ""}
                    </div>
                  </div>
                </div>

                {!isConfirming && (
                  <button
                    type="button"
                    disabled={revokingId !== null}
                    onClick={() => {
                      setRevokeErr("");
                      onRevokeNoticeChange("");
                      setConfirmRevokeId(m.machine_id);
                    }}
                    data-testid={`revoke-machine-btn-${m.machine_id}`}
                    aria-label={t("machines.removeAria", { name: m.name })}
                    className="h-7 shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2.5 text-[11px] font-medium text-danger transition"
                  >
                    <Trash2 className="h-3 w-3 shrink-0" />
                    <span>{t("machines.removeButton")}</span>
                  </button>
                )}
              </div>

              {isConfirming && (
                <div
                  role="alertdialog"
                  aria-label={t("machines.confirmTitle", { name: m.name })}
                  data-testid={`revoke-machine-confirm-${m.machine_id}`}
                  className="rounded-lg border border-danger-line bg-danger-subtle p-3 space-y-2"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 text-danger shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-danger">
                        {t("machines.confirmTitle", { name: m.name })}
                      </div>
                      <p className="text-[11px] text-fg-secondary leading-relaxed">
                        {t("machines.confirmDesc")}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={isRevoking}
                      onClick={() => setConfirmRevokeId(null)}
                      data-testid={`revoke-machine-cancel-${m.machine_id}`}
                      className="h-7 rounded-lg border border-line bg-surface px-2.5 text-[11px] font-medium text-fg-secondary hover:bg-hover disabled:opacity-40 transition"
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      disabled={isRevoking}
                      onClick={() => void handleConfirmRevoke(m)}
                      data-testid={`revoke-machine-submit-${m.machine_id}`}
                      className="h-7 inline-flex items-center gap-1.5 rounded-lg bg-danger-solid hover:opacity-90 disabled:opacity-40 px-3 text-[11px] font-semibold text-white transition"
                    >
                      <Trash2 className="h-3 w-3 shrink-0" />
                      <span>
                        {isRevoking ? t("machines.removing") : t("machines.confirmRemove")}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
