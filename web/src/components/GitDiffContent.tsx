import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { RefreshCw } from "lucide-react";
import { ActionGitDiff, type GitDiffResponse, type HydraClient } from "@hydra/protocol";
import { shortenPath } from "../views/sorting.js";
import { useTranslation } from "../i18n/index.js";
import { useTabVisibility } from "../workbench/tabVisibilityContext.js";

/**
 * Computes the vertical offset (in px) of `listEl` inside `scrollEl`'s
 * scrollable coordinate space so TanStack Virtual's `scrollMargin` accounts for
 * variable-height sections rendered above the virtualized diff list
 * (`git status --short`, `git diff --stat`).
 */
export function computeDiffScrollMargin(
  scrollEl: Pick<HTMLElement, "getBoundingClientRect" | "scrollTop"> | null,
  listEl: Pick<HTMLElement, "getBoundingClientRect"> | null
): number {
  if (!scrollEl || !listEl) return 0;
  const raw =
    listEl.getBoundingClientRect().top -
    scrollEl.getBoundingClientRect().top +
    scrollEl.scrollTop;
  return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
}

interface Props {
  client: HydraClient;
  machineId: string;
  projectPath: string;
}

export function GitDiffContent({ client, machineId, projectPath }: Props) {
  const { t } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [data, setData] = useState<GitDiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const reqSeqRef = useRef(0);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const headerSectionsRef = useRef<HTMLDivElement | null>(null);
  const diffListRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const diffLines = useMemo(
    () => (data?.unified_diff ? data.unified_diff.split("\n") : []),
    [data?.unified_diff]
  );

  const syncScrollMargin = useCallback(() => {
    const next = computeDiffScrollMargin(scrollContainerRef.current, diffListRef.current);
    setScrollMargin((prev) => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    if (!isTabVisible) return;
    syncScrollMargin();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      syncScrollMargin();
    });
    if (scrollContainerRef.current) ro.observe(scrollContainerRef.current);
    if (headerSectionsRef.current) ro.observe(headerSectionsRef.current);
    return () => {
      ro.disconnect();
    };
  }, [data, isTabVisible, syncScrollMargin]);

  const diffVirtualizer = useVirtualizer({
    count: diffLines.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 20,
    overscan: 25,
    scrollMargin,
    initialRect: { width: 900, height: 700 },
  });

  const loadDiff = useCallback(async () => {
    const reqId = ++reqSeqRef.current;
    setLoading(true);
    setErr("");
    try {
      const resp = await client.rpc<GitDiffResponse>(machineId, ActionGitDiff, {
        project_path: projectPath,
      });
      if (reqId !== reqSeqRef.current) return;
      if (resp.error) {
        setData(null);
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else if (resp.payload) {
        setData(resp.payload);
      }
    } catch (e) {
      if (reqId !== reqSeqRef.current) return;
      setData(null);
      setErr(e instanceof Error ? e.message : t("diff.loadFailed"));
    } finally {
      if (reqId === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client, machineId, projectPath, t]);

  useEffect(() => {
    setData(null);
    void loadDiff();
  }, [loadDiff]);

  return (
    <div className="flex flex-col h-full bg-canvas">
      <div className="h-9 shrink-0 flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 text-[11px]">
        <span className="font-mono text-fg-muted truncate" title={projectPath}>
          git diff · {shortenPath(projectPath)}
        </span>
        <button
          type="button"
          disabled={loading}
          onClick={() => void loadDiff()}
          className="h-6 inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 text-[11px] text-fg-secondary hover:text-fg disabled:opacity-40 transition"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          <span>{t("common.refresh")}</span>
        </button>
      </div>

      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-auto p-4 space-y-4 font-mono text-xs"
      >
        {err && (
          <div
            role="alert"
            className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-warning"
          >
            {err}
          </div>
        )}
        {loading && !data && !err && <p className="text-fg-muted">{t("diff.loading")}</p>}
        {data && (
          <>
            <div ref={headerSectionsRef} className="space-y-4">
              <section>
                <h3 className="text-fg-muted mb-1.5 text-[11px]">git status --short</h3>
                <pre className="rounded-lg border border-line-subtle bg-code p-3 overflow-x-auto text-code-fg">
                  {data.status_short || t("diff.workingTreeClean")}
                </pre>
              </section>
              {data.diff_stat && (
                <section>
                  <h3 className="text-fg-muted mb-1.5 text-[11px]">git diff --stat</h3>
                  <pre className="rounded-lg border border-line-subtle bg-code p-3 overflow-x-auto text-code-fg">
                    {data.diff_stat}
                  </pre>
                </section>
              )}
            </div>
            {diffLines.length > 0 && (
              <section>
                <h3 className="text-fg-muted mb-1.5 text-[11px]">git diff</h3>
                <div className="rounded-lg border border-line-subtle bg-code p-3 overflow-x-auto leading-5">
                  <div
                    ref={diffListRef}
                    style={{
                      height: `${diffVirtualizer.getTotalSize()}px`,
                      minWidth: "100%",
                      width: "max-content",
                      position: "relative",
                      flexShrink: 0,
                    }}
                  >
                    {diffVirtualizer.getVirtualItems().map((vRow) => {
                      const line = diffLines[vRow.index] ?? "";
                      return (
                        <div
                          key={vRow.key}
                          data-index={vRow.index}
                          ref={diffVirtualizer.measureElement}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            minWidth: "100%",
                            width: "max-content",
                            transform: `translateY(${vRow.start - diffVirtualizer.options.scrollMargin}px)`,
                          }}
                          className={`whitespace-pre ${
                            line.startsWith("+") && !line.startsWith("+++")
                              ? "text-diff-add bg-diff-add-bg px-1 -mx-1 rounded-xs"
                              : line.startsWith("-") && !line.startsWith("---")
                                ? "text-diff-del bg-diff-del-bg px-1 -mx-1 rounded-xs"
                                : line.startsWith("@@")
                                  ? "text-diff-hunk bg-diff-hunk-bg px-1 -mx-1 rounded-xs"
                                  : "text-code-fg"
                          }`}
                        >
                          {line || " "}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
