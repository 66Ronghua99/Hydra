import React from "react";
import type { DesktopMessages } from "../i18n/en";
import type { CodingCliUpdateItem } from "../utils/tauriApi";
import {
  formatCliVersionBadge,
  getCompanionCliOriginLabel,
  isAutoManagedCompanionStrategy,
  sanitizeSafeHttpsUrl,
} from "./codingClisHelpers";

export interface CodingCliRowProps {
  item: CodingCliUpdateItem;
  t: DesktopMessages;
  isBusy: boolean;
  checking: boolean;
  isThisRunning: boolean;
  runningAction: "install" | "update" | null;
  copiedKey: string | null;
  onActionClick: (item: CodingCliUpdateItem) => void;
  onCopyText: (key: string, text: string) => void;
  onRedetect: () => void;
}

export function CodingCliRow({
  item,
  t,
  isBusy,
  checking,
  isThisRunning,
  runningAction,
  copiedKey,
  onActionClick,
  onCopyText,
  onRedetect,
}: CodingCliRowProps) {
  const curVer = formatCliVersionBadge(item.version);
  const latestVer = formatCliVersionBadge(item.latest_version);
  const hasUpdate = Boolean(item.installed && item.update_available && latestVer);
  const isMajor = hasUpdate && item.bump_kind === "major";
  const canAutoManage =
    isAutoManagedCompanionStrategy(item.install_strategy) && !item.prereq_missing;
  const isAgyManaged =
    item.cli === "agy" &&
    item.install_strategy === "guided_copy" &&
    item.check_status === "unsupported";
  const safeDocsUrl = sanitizeSafeHttpsUrl(item.docs_url);
  const safePrereqDocsUrl = sanitizeSafeHttpsUrl(item.prereq_docs_url);

  const sourceLabel =
    item.install_strategy === "auto_native"
      ? t.codingClis.viaNativeUpdater
      : item.install_strategy === "auto_package" && item.package_manager
        ? `${t.codingClis.viaPkgMgrPrefix} ${item.package_manager}`
        : null;
  const originRaw = (item.install_origin ?? "").trim().toLowerCase();
  const originLabel = getCompanionCliOriginLabel(originRaw, t);
  const showOriginPill =
    Boolean(originLabel) &&
    !(item.install_strategy === "auto_native" && originRaw === "native_installer") &&
    !(item.install_strategy === "auto_package" && item.package_manager === originRaw);
  const shadowedWarning = (item.shadowed_warning ?? "").trim();

  return (
    <li className="coding-cli-row" data-testid={`companion-cli-row-${item.cli}`}>
      <div className="coding-cli-row-main">
        <div className="coding-cli-row-left">
          <code>{item.cli}</code>
          <span
            className={`pill ${item.installed ? "pill-ok" : "pill-neutral"}`}
            data-testid={`cli-pill-${item.cli}`}
          >
            {item.installed ? t.status.installed : t.status.optionalNotInstalled}
          </span>

          {hasUpdate ? (
            <span
              className={`pill ${isMajor ? "pill-warn" : "pill-info"}`}
              data-testid={`companion-cli-update-badge-${item.cli}`}
            >
              {curVer || item.version} → {latestVer}
            </span>
          ) : curVer ? (
            <span
              className="pill pill-neutral"
              data-testid={`companion-cli-version-${item.cli}`}
            >
              {curVer}
            </span>
          ) : null}

          {isMajor && (
            <span
              className="pill pill-warn"
              data-testid={`companion-cli-major-badge-${item.cli}`}
            >
              {t.codingClis.majorBadge}
            </span>
          )}

          {canAutoManage && sourceLabel && (
            <span
              className="muted"
              data-testid={`companion-cli-source-${item.cli}`}
            >
              {sourceLabel}
            </span>
          )}

          {showOriginPill && originLabel && (
            <span
              className="pill pill-neutral"
              data-testid={`companion-cli-origin-${item.cli}`}
            >
              {originLabel}
            </span>
          )}

          {isAgyManaged && (
            <span
              className="muted coding-cli-managed-note"
              data-testid="companion-cli-managed-agy"
            >
              {t.codingClis.managedExternally}
            </span>
          )}
        </div>

        <div className="coding-cli-row-actions">
          {canAutoManage && (
            <button
              type="button"
              className={`btn ${hasUpdate && !isMajor ? "btn-primary" : "btn-secondary"}`}
              disabled={isBusy || checking}
              onClick={() => onActionClick(item)}
              data-testid={`companion-cli-action-btn-${item.cli}`}
            >
              {isThisRunning
                ? runningAction === "update"
                  ? t.codingClis.updatingBtn
                  : t.codingClis.installingBtn
                : item.installed
                  ? t.codingClis.updateBtn
                  : t.codingClis.installBtn}
            </button>
          )}

          {!canAutoManage && item.guided_command && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onCopyText(`guided-${item.cli}`, item.guided_command!)}
              data-testid={`companion-cli-copy-btn-${item.cli}`}
            >
              {copiedKey === `guided-${item.cli}`
                ? t.copied
                : t.codingClis.copyCommandBtn}
            </button>
          )}

          {!canAutoManage && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={checking || isBusy}
              onClick={onRedetect}
              data-testid={`companion-cli-redetect-btn-${item.cli}`}
            >
              {t.codingClis.redetectBtn}
            </button>
          )}

          {safeDocsUrl && (
            <a
              href={safeDocsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="coding-cli-doc-link"
              data-testid={`companion-cli-docs-${item.cli}`}
            >
              {t.codingClis.docsLink}
            </a>
          )}
        </div>
      </div>

      {shadowedWarning && (
        <div
          className="alert alert-warn"
          style={{ marginTop: 6, marginBottom: 0 }}
          data-testid={`companion-cli-shadowed-${item.cli}`}
        >
          <strong>{t.codingClis.shadowedWarningLabel}</strong> {shadowedWarning}
        </div>
      )}

      {item.prereq_missing && (
        <div
          className="coding-cli-prereq-note"
          data-testid={`companion-cli-prereq-missing-${item.cli}`}
        >
          <span>
            {item.prereq_missing === "node20"
              ? t.codingClis.prereqMissingNode20
              : item.prereq_hint ||
                `${t.codingClis.prereqMissingFallback} ${item.prereq_missing}`}
          </span>
          {safePrereqDocsUrl && (
            <a
              href={safePrereqDocsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="coding-cli-doc-link"
              data-testid={`companion-cli-prereq-docs-${item.cli}`}
            >
              {t.codingClis.installGuideLink}
            </a>
          )}
        </div>
      )}

      {!canAutoManage && item.guided_command && (
        <code className="coding-cli-guided-cmd">{item.guided_command}</code>
      )}
    </li>
  );
}
