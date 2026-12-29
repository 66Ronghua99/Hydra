import React, { useEffect, useId, useMemo, useRef } from "react";
import {
  FileCode2,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Sparkles,
  X,
} from "lucide-react";
import {
  classifyFileRefKind,
  type FileRefMediaKind,
  type ParsedFileLink,
} from "@hydra/protocol";
import type { FileLinkCandidate } from "../utils/resolveProjectFileLink.js";
import { MobileBottomSheet } from "./mobile/MobileBottomSheet.js";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "./mobile/MobileBackStackContext.js";
import { useIsCompactMobile } from "./mobile/useIsMobile.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";
import { useTranslation } from "../i18n/index.js";

export interface FileLinkCandidatesModalState {
  requestedPath: string;
  link: ParsedFileLink;
  candidates: FileLinkCandidate[];
}

export interface FileLinkCandidatesModalProps {
  state: FileLinkCandidatesModalState | null;
  onSelect: (candidate: FileLinkCandidate, link: ParsedFileLink) => void;
  onClose: () => void;
}

function renderKindIcon(kind: FileRefMediaKind): React.ReactNode {
  switch (kind) {
    case "pdf":
      return <FileText className="h-4 w-4 shrink-0 text-danger" />;
    case "image":
      return <ImageIcon className="h-4 w-4 shrink-0 text-info" />;
    case "video":
      return <Film className="h-4 w-4 shrink-0 text-accent-text" />;
    case "markdown":
      return <FileCode2 className="h-4 w-4 shrink-0 text-success" />;
    case "code":
      return <FileCode2 className="h-4 w-4 shrink-0 text-accent-text" />;
    default:
      return <FileText className="h-4 w-4 shrink-0 text-fg-muted" />;
  }
}

function splitDirAndBase(relPath: string): { dir: string; base: string } {
  const slash = relPath.replace(/\\/g, "/");
  const idx = slash.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: slash };
  return { dir: slash.slice(0, idx + 1), base: slash.slice(idx + 1) };
}

function formatLineTag(link: ParsedFileLink): string {
  if (link.startLine === undefined) return "";
  if (link.endLine !== undefined && link.endLine > link.startLine) {
    return `:L${link.startLine}-L${link.endLine}`;
  }
  return `:L${link.startLine}`;
}

export function FileLinkCandidatesModal({
  state,
  onSelect,
  onClose,
}: FileLinkCandidatesModalProps) {
  const { t } = useTranslation();
  const isCompactMobile = useIsCompactMobile();
  const isTabVisible = useTabVisibility();
  const titleId = useId();
  const open = Boolean(state && state.candidates.length > 0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Desktop modal uses MobileBackLayer so 768-1023px tablets also pop cleanly on Back;
  // compact mobile delegates to MobileBottomSheet's built-in sheet layer.
  // Gated on `isTabVisible` so hidden Keep-Alive tabs never hijack Back or Escape.
  useMobileBackLayer({
    id: `file-link-candidates-modal:${titleId}`,
    active: open && !isCompactMobile && isTabVisible,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => onCloseRef.current(),
  });

  useEffect(() => {
    if (!open || !isTabVisible || isCompactMobile || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, isTabVisible, isCompactMobile]);

  const hasMultipleWorkspaces = useMemo(() => {
    if (!state) return false;
    const unique = new Set(state.candidates.map((c) => c.projectPath));
    return unique.size > 1;
  }, [state]);

  if (!state || state.candidates.length === 0) return null;

  const lineTag = formatLineTag(state.link);
  const title = t("files.linkCandidatesTitle", {
    path: `${state.requestedPath}${lineTag}`,
  });

  const listContent = (
    <div className="space-y-2">
      <p className="text-xs text-fg-muted">
        {t("files.linkCandidatesSubtitle", { count: state.candidates.length })}
      </p>
      <div className="space-y-1.5" role="listbox" aria-label={title}>
        {state.candidates.map((candidate) => {
          const kind = classifyFileRefKind(candidate.filePath);
          const { dir, base } = splitDirAndBase(candidate.filePath);
          const key = `${candidate.projectPath}::${candidate.filePath}`;
          return (
            <button
              key={key}
              type="button"
              role="option"
              aria-selected={false}
              data-testid="file-link-candidate-item"
              data-candidate-path={candidate.filePath}
              data-workspace-name={candidate.projectName}
              onClick={() => onSelect(candidate, state.link)}
              className="w-full min-h-[44px] flex items-center gap-2.5 rounded-xl border border-line bg-surface-subtle hover:border-accent-line hover:bg-hover px-3 py-2 text-left transition cursor-pointer"
            >
              {renderKindIcon(kind)}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span className="font-mono text-xs text-fg truncate max-w-full">
                    {dir && <span className="text-fg-muted">{dir}</span>}
                    <span className="font-semibold text-fg">{base}</span>
                    {lineTag && (
                      <span className="text-accent-text font-normal tabular-nums">
                        {lineTag}
                      </span>
                    )}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-muted">
                  {(hasMultipleWorkspaces || !candidate.isPrimary) && (
                    <span className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface px-1.5 py-0.25 text-fg-secondary">
                      <FolderOpen className="h-3 w-3 shrink-0" />
                      <span className="truncate max-w-[180px]">{candidate.projectName}</span>
                    </span>
                  )}
                  {candidate.matchedContextHint && (
                    <span
                      data-testid="file-link-candidate-context-badge"
                      className="inline-flex items-center gap-0.5 rounded-md border border-accent-line/70 bg-accent-subtle/70 px-1.5 py-0.25 text-accent-text font-medium"
                    >
                      <Sparkles className="h-2.5 w-2.5 shrink-0" />
                      <span>{t("files.linkCandidatesContextHint")}</span>
                    </span>
                  )}
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );

  if (isCompactMobile) {
    return (
      <MobileBottomSheet
        open={open}
        title={title}
        closeAriaLabel={t("common.close")}
        testId="file-link-candidates-modal"
        onClose={onClose}
      >
        {listContent}
      </MobileBottomSheet>
    );
  }

  return (
    <div
      data-testid="file-link-candidates-modal-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/55 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="file-link-candidates-modal"
        className="w-full max-w-lg rounded-2xl border border-line bg-surface shadow-2xl flex flex-col max-h-[80dvh] overflow-hidden"
      >
        <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-line-subtle">
          <h2 id={titleId} className="text-sm font-semibold text-fg truncate">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg transition shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3">{listContent}</div>
      </div>
    </div>
  );
}
