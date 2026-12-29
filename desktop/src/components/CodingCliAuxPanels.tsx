import React from "react";
import type { DesktopMessages } from "../i18n/en";
import type {
  CodingCliInstallProgressEvent,
  CodingCliUpdateItem,
} from "../utils/tauriApi";
import {
  formatCliVersionBadge,
  type WindowsCliInstallGuideItem,
} from "./codingClisHelpers";

export interface CodingCliLogPanelProps {
  progressEvent: CodingCliInstallProgressEvent;
  logExpanded: boolean;
  cancelling: boolean;
  t: DesktopMessages;
  onToggleExpanded: () => void;
  onCancel: () => void;
}

export function CodingCliLogPanel({
  progressEvent,
  logExpanded,
  cancelling,
  t,
  onToggleExpanded,
  onCancel,
}: CodingCliLogPanelProps) {
  return (
    <div className="coding-cli-log-panel" data-testid="companion-cli-log-panel">
      <div className="coding-cli-log-header">
        <button
          type="button"
          className="coding-cli-log-toggle"
          aria-expanded={logExpanded}
          onClick={onToggleExpanded}
          data-testid="companion-cli-log-toggle"
        >
          <span>{logExpanded ? "▾" : "▸"}</span>
          <span>
            {t.codingClis.logToggleLabel}: <code>{progressEvent.cli}</code>
          </span>
          <span
            className={`pill ${
              progressEvent.status === "succeeded"
                ? "pill-ok"
                : progressEvent.status === "failed"
                  ? "pill-warn"
                  : progressEvent.status === "running"
                    ? "pill-info"
                    : "pill-neutral"
            }`}
            data-testid="companion-cli-log-status"
          >
            {progressEvent.status === "running"
              ? t.codingClis.logRunningStatus
              : progressEvent.status === "succeeded"
                ? t.codingClis.logSucceededStatus
                : progressEvent.status === "canceled"
                  ? t.codingClis.logCanceledStatus
                  : t.codingClis.logFailedStatus}
          </span>
        </button>

        {progressEvent.status === "running" && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={cancelling}
            onClick={onCancel}
            data-testid="companion-cli-log-cancel-btn"
          >
            {cancelling ? t.codingClis.batchCancellingBtn : t.codingClis.batchCancelBtn}
          </button>
        )}
      </div>

      {logExpanded && (
        <div className="coding-cli-log-body">
          <pre className="coding-cli-log-pre" data-testid="companion-cli-log-output">
            {progressEvent.log_tail?.trim()
              ? progressEvent.log_tail
              : progressEvent.status === "running"
                ? t.codingClis.logWaitingPlaceholder
                : t.codingClis.logEmptyPlaceholder}
          </pre>
          {progressEvent.error && (
            <div
              role="alert"
              className="alert alert-danger"
              style={{ marginTop: 6, marginBottom: 0 }}
            >
              {progressEvent.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface CodingCliWindowsGuidesProps {
  guides: WindowsCliInstallGuideItem[];
  copiedKey: string | null;
  t: DesktopMessages;
  onCopyText: (key: string, text: string) => void;
}

export function CodingCliWindowsGuides({
  guides,
  copiedKey,
  t,
  onCopyText,
}: CodingCliWindowsGuidesProps) {
  return (
    <details
      className="advanced-details"
      style={{ marginTop: 10 }}
      data-testid="windows-cli-install-guides"
    >
      <summary>{t.dashboard.windowsCliInstallTitle}</summary>
      <div className="cli-guide-list">
        {guides.map((guide) => (
          <div key={guide.id} className="cmd-box" style={{ margin: 0 }}>
            <div className="cmd-row">
              <span>
                <strong>{guide.id}:</strong> <code>{guide.command}</code>
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => onCopyText(`cli-${guide.id}`, guide.command)}
              >
                {copiedKey === `cli-${guide.id}` ? t.copied : t.copy}
              </button>
            </div>
            {guide.requiresGitBash && (
              <p className="muted" style={{ marginTop: 4, marginBottom: 0 }}>
                {t.dashboard.kimiGitBashHint}
              </p>
            )}
          </div>
        ))}
      </div>
    </details>
  );
}

export interface CodingCliMajorConfirmModalProps {
  item: CodingCliUpdateItem;
  t: DesktopMessages;
  onCancel: () => void;
  onConfirm: () => void;
}

export function CodingCliMajorConfirmModal({
  item,
  t,
  onCancel,
  onConfirm,
}: CodingCliMajorConfirmModalProps) {
  return (
    <div
      className="modal-backdrop"
      data-testid="companion-cli-major-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className="modal-sheet"
        role="alertdialog"
        aria-modal="true"
        data-testid="companion-cli-major-confirm"
      >
        <div className="modal-header">
          <strong>
            {t.codingClis.majorConfirmTitle}: {item.display_name}
          </strong>
          <span className="pill pill-warn">{t.codingClis.majorBadge}</span>
        </div>
        <p className="muted" style={{ marginTop: 8 }}>
          {t.codingClis.majorConfirmDescPrefix} <strong>{item.display_name}</strong>{" "}
          {t.codingClis.majorConfirmDescMiddle}{" "}
          <code>{formatCliVersionBadge(item.version) || item.version}</code>{" "}
          {t.codingClis.majorConfirmDescTo}{" "}
          <code>{formatCliVersionBadge(item.latest_version) || item.latest_version}</code>
          {t.codingClis.majorConfirmDescSuffix}
        </p>
        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onCancel}
            data-testid="companion-cli-major-cancel-btn"
          >
            {t.codingClis.majorCancelBtn}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onConfirm}
            data-testid="companion-cli-major-confirm-btn"
          >
            {t.codingClis.majorConfirmBtn}
          </button>
        </div>
      </div>
    </div>
  );
}
