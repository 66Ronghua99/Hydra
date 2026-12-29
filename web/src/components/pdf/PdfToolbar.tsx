import React from "react";
import { Download, ExternalLink, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useTranslation } from "../../i18n/index.js";
import {
  PDF_ZOOM_DEFAULT,
  PDF_ZOOM_MAX,
  PDF_ZOOM_MIN,
  formatPdfZoomPercent,
} from "./pdfViewerState.js";

export interface PdfToolbarProps {
  basename: string;
  formattedSize: string;
  activePage: number;
  numPages: number;
  zoomScale: number;
  controlsDisabled: boolean;
  canDownload: boolean;
  showOpenNewTab: boolean;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onZoomIn: () => void;
  onOpenNewTab: () => void;
  onDownload: () => void;
}

export function PdfToolbar({
  basename,
  formattedSize,
  activePage,
  numPages,
  zoomScale,
  controlsDisabled,
  canDownload,
  showOpenNewTab,
  onZoomOut,
  onZoomReset,
  onZoomIn,
  onOpenNewTab,
  onDownload,
}: PdfToolbarProps) {
  const { t } = useTranslation();

  return (
    <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 py-1.5 text-[11px]">
      <div className="flex items-center gap-2 min-w-0 text-fg-muted tabular-nums">
        {numPages > 0 && (
          <span data-testid="pdf-page-indicator" className="font-medium text-fg-secondary shrink-0">
            {activePage} / {numPages}
          </span>
        )}
        {numPages > 0 && (
          <span aria-hidden="true" className="hidden sm:inline">
            ·
          </span>
        )}
        <span className="hidden sm:inline shrink-0">{formattedSize}</span>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <div
          role="group"
          aria-label={t("media.pdfZoomControlsAria")}
          className="inline-flex items-center rounded-md border border-line bg-surface p-0.5"
        >
          <button
            type="button"
            data-testid="pdf-zoom-out-btn"
            disabled={controlsDisabled || zoomScale <= PDF_ZOOM_MIN}
            onClick={onZoomOut}
            title={t("media.pdfZoomOutTitle")}
            aria-label={t("media.pdfZoomOutAria")}
            className="h-5 w-6 inline-flex items-center justify-center rounded text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
          >
            <ZoomOut className="h-3 w-3" />
          </button>
          <button
            type="button"
            data-testid="pdf-zoom-reset-btn"
            disabled={controlsDisabled}
            onClick={onZoomReset}
            title={t("media.pdfFitWidthTitle")}
            aria-label={t("media.pdfFitWidthAria")}
            className="h-5 inline-flex items-center gap-1 rounded px-1.5 text-[11px] tabular-nums text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
          >
            <span>{formatPdfZoomPercent(zoomScale)}</span>
            {zoomScale !== PDF_ZOOM_DEFAULT && <RotateCcw className="h-2.5 w-2.5" />}
          </button>
          <button
            type="button"
            data-testid="pdf-zoom-in-btn"
            disabled={controlsDisabled || zoomScale >= PDF_ZOOM_MAX}
            onClick={onZoomIn}
            title={t("media.pdfZoomInTitle")}
            aria-label={t("media.pdfZoomInAria")}
            className="h-5 w-6 inline-flex items-center justify-center rounded text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40 transition"
          >
            <ZoomIn className="h-3 w-3" />
          </button>
        </div>

        {showOpenNewTab && (
          <button
            type="button"
            data-testid="pdf-open-new-tab-btn"
            disabled={!canDownload}
            onClick={onOpenNewTab}
            title={t("media.openPdfNewTabTitle")}
            className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            <ExternalLink className="h-3 w-3" />
            <span className="hidden sm:inline">{t("media.openInNewTab")}</span>
          </button>
        )}

        <button
          type="button"
          data-testid="pdf-download-btn"
          disabled={!canDownload}
          onClick={onDownload}
          title={t("media.downloadTitle", { name: basename })}
          className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
        >
          <Download className="h-3 w-3" />
          <span>{t("media.download")}</span>
        </button>
      </div>
    </div>
  );
}
