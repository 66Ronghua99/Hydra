import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  FileText,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  ActionDeleteCoworkerSkill,
  ActionGetCoworkerSkill,
  ActionListCoworkerSkills,
  type CoworkerSkillDetail,
  type CoworkerSkillSummary,
  type CoworkerSummary,
  type DeleteCoworkerSkillResponse,
  type GetCoworkerSkillResponse,
  type HydraClient,
  type ListCoworkerSkillsResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { MarkdownContent } from "../MarkdownContent.js";
import { formatFileSize } from "../../utils/mediaPreview.js";
import { dispatchSignedCoworkerAction, formatRelativeTime } from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

const NOOP_FILE_LINK = () => {};

export interface CoworkerSkillsTabProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworkerId: string;
  scopeRoot: string;
  writesDisabled?: boolean;
  refreshSignal?: number;
  initialSkills?: ReadonlyArray<CoworkerSkillSummary>;
  initialSelectedDetail?: CoworkerSkillDetail | null;
  onOpenSetupChat: () => void;
  onSkillCountChanged?: (count: number) => void;
  onCoworkerSummaryUpdated?: (summary: CoworkerSummary) => void;
  onRequestUnlock: () => void;
}

function isMarkdownRelPath(relPath: string): boolean {
  const lower = relPath.trim().toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdx");
}

const LEADING_YAML_FRONTMATTER_RE =
  /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * Strips leading YAML frontmatter (`---\n...\n---`) from `SKILL.md` before
 * passing it to `MarkdownContent` so the closing `---` is never misinterpreted
 * as a Setext H2 heading underline.
 */
export function stripLeadingYamlFrontmatter(markdown: string): string {
  if (!markdown) return markdown;
  const match = LEADING_YAML_FRONTMATTER_RE.exec(markdown);
  if (!match) return markdown;
  const body = markdown.slice(match[0].length).replace(/^(?:\r?\n)+/, "");
  return body;
}

function CoworkerSkillsTabInner({
  client,
  vault,
  machineId,
  coworkerId,
  scopeRoot,
  writesDisabled = false,
  refreshSignal = 0,
  initialSkills,
  initialSelectedDetail = null,
  onOpenSetupChat,
  onSkillCountChanged,
  onCoworkerSummaryUpdated,
  onRequestUnlock,
}: CoworkerSkillsTabProps) {
  const { t, locale } = useTranslation();
  const [skills, setSkills] = useState<CoworkerSkillSummary[]>(() =>
    initialSkills ? [...initialSkills] : []
  );
  const [skillsDir, setSkillsDir] = useState<string>("");
  const [loadingList, setLoadingList] = useState<boolean>(!initialSkills);
  const [selectedSkillSlug, setSelectedSkillSlug] = useState<string>(
    () => initialSelectedDetail?.summary.dir_name ?? initialSkills?.[0]?.dir_name ?? ""
  );
  const [selectedRelPath, setSelectedRelPath] = useState<string>(
    () => initialSelectedDetail?.rel_path ?? "SKILL.md"
  );
  const [skillDetail, setSkillDetail] = useState<CoworkerSkillDetail | null>(
    initialSelectedDetail
  );
  const [loadingFile, setLoadingFile] = useState(false);
  const [deletingSlug, setDeletingSlug] = useState<string | null>(null);
  const [pendingDeleteSkill, setPendingDeleteSkill] =
    useState<CoworkerSkillSummary | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const listSeqRef = useRef(0);
  const fileSeqRef = useRef(0);
  const targetKey = `${machineId}::${scopeRoot}::${coworkerId}`;
  const prevTargetKeyRef = useRef(targetKey);
  const onSkillCountChangedRef = useRef(onSkillCountChanged);
  onSkillCountChangedRef.current = onSkillCountChanged;

  const loadSkillFile = useCallback(
    async (skillSlug: string, relPath = "SKILL.md") => {
      if (!machineId || !skillSlug || typeof client.rpc !== "function") return;
      const reqId = ++fileSeqRef.current;
      setSelectedSkillSlug(skillSlug);
      setSelectedRelPath(relPath);
      setLoadingFile(true);
      setError("");
      try {
        const resp = await client.rpc<GetCoworkerSkillResponse>(
          machineId,
          ActionGetCoworkerSkill,
          {
            id: coworkerId,
            scope_root: scopeRoot || undefined,
            skill_name: skillSlug,
            rel_path: relPath,
          }
        );
        if (fileSeqRef.current !== reqId) return;
        if (resp.error) {
          setSkillDetail(null);
          setError(resp.error.message || t("skillsTab.errReadFile"));
          return;
        }
        if (resp.payload?.skill) {
          setSkillDetail(resp.payload.skill);
        } else {
          setSkillDetail(null);
          setError(t("skillsTab.errReadFile"));
        }
      } catch (e) {
        if (fileSeqRef.current !== reqId) return;
        setSkillDetail(null);
        setError(e instanceof Error ? e.message : t("skillsTab.errReadFile"));
      } finally {
        if (fileSeqRef.current === reqId) {
          setLoadingFile(false);
        }
      }
    },
    [client, machineId, coworkerId, scopeRoot, t]
  );

  const loadSkillsList = useCallback(
    async (keepSelectionSlug?: string) => {
      if (!machineId || typeof client.rpc !== "function") {
        setLoadingList(false);
        return;
      }
      const reqId = ++listSeqRef.current;
      setLoadingList(true);
      setError("");
      try {
        const resp = await client.rpc<ListCoworkerSkillsResponse>(
          machineId,
          ActionListCoworkerSkills,
          {
            id: coworkerId,
            scope_root: scopeRoot || undefined,
          }
        );
        if (listSeqRef.current !== reqId) return;
        if (resp.error) {
          setError(resp.error.message || t("skillsTab.errLoad"));
          return;
        }
        const nextSkills = resp.payload?.skills ?? [];
        setSkills(nextSkills);
        setSkillsDir(resp.payload?.skills_dir ?? "");
        onSkillCountChangedRef.current?.(nextSkills.length);

        if (nextSkills.length === 0) {
          setSelectedSkillSlug("");
          setSkillDetail(null);
          return;
        }
        const preferred =
          keepSelectionSlug && nextSkills.some((s) => s.dir_name === keepSelectionSlug)
            ? keepSelectionSlug
            : nextSkills[0]!.dir_name;
        void loadSkillFile(preferred, "SKILL.md");
      } catch (e) {
        if (listSeqRef.current !== reqId) return;
        setError(e instanceof Error ? e.message : t("skillsTab.errLoad"));
      } finally {
        if (listSeqRef.current === reqId) {
          setLoadingList(false);
        }
      }
    },
    [client, machineId, coworkerId, scopeRoot, loadSkillFile, t]
  );

  useEffect(() => {
    const switchedTarget = prevTargetKeyRef.current !== targetKey;
    prevTargetKeyRef.current = targetKey;

    setPendingDeleteSkill(null);
    setDeletingSlug(null);
    setNotice("");

    if (switchedTarget && !initialSkills) {
      listSeqRef.current += 1;
      fileSeqRef.current += 1;
      setSkills([]);
      setSkillsDir("");
      setSelectedSkillSlug("");
      setSelectedRelPath("SKILL.md");
      setSkillDetail(null);
      setLoadingFile(false);
      setError("");
    }

    if (initialSkills && refreshSignal === 0) {
      return;
    }
    void loadSkillsList();

    return () => {
      listSeqRef.current += 1;
      fileSeqRef.current += 1;
    };
  }, [targetKey, refreshSignal, loadSkillsList, initialSkills]);

  const handleConfirmDelete = async () => {
    const target = pendingDeleteSkill;
    if (!target || deletingSlug) return;
    setDeletingSlug(target.dir_name);
    setError("");
    setNotice("");
    const res = await dispatchSignedCoworkerAction<DeleteCoworkerSkillResponse>({
      client,
      vault,
      machineId,
      action: ActionDeleteCoworkerSkill,
      payload: {
        id: coworkerId,
        scope_root: scopeRoot || undefined,
        skill_name: target.dir_name,
      },
      onRequestUnlock,
    });
    setDeletingSlug(null);
    setPendingDeleteSkill(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("skillsTab.errDelete"));
      return;
    }
    if (res.payload?.coworker) {
      onCoworkerSummaryUpdated?.(res.payload.coworker);
    }
    setNotice(t("skillsTab.deletedNotice", { name: target.name || target.dir_name }));
    const nextKeep =
      selectedSkillSlug === target.dir_name ? undefined : selectedSkillSlug;
    void loadSkillsList(nextKeep);
  };

  const selectedSummary =
    skills.find((s) => s.dir_name === selectedSkillSlug) ??
    skillDetail?.summary ??
    null;

  const skillFiles: string[] = (() => {
    const raw = selectedSummary?.files ?? [];
    if (raw.length === 0) return ["SKILL.md"];
    const hasSkillMd = raw.some((f) => f === "SKILL.md");
    return hasSkillMd ? raw : ["SKILL.md", ...raw];
  })();

  return (
    <div
      data-testid="coworker-skills-tab"
      className="flex flex-col gap-3 min-w-0"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Sparkles className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <h3 className="text-xs font-semibold text-fg">
              {t("skillsTab.title")}
            </h3>
            <span className="rounded-full border border-line bg-elevated px-1.5 py-0.25 text-[10px] font-medium text-fg-secondary tabular-nums">
              {skills.length}
            </span>
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            {t("skillsTab.subtitle")}
          </p>
          {skillsDir && (
            <p
              className="font-mono text-[10px] text-fg-faint truncate mt-0.5"
              title={skillsDir}
            >
              {skillsDir}
            </p>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="coworker-skills-refresh-btn"
            disabled={loadingList}
            onClick={() => void loadSkillsList(selectedSkillSlug || undefined)}
            className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition"
          >
            <RefreshCw className={`h-3 w-3 ${loadingList ? "animate-spin" : ""}`} />
            <span>{t("skillsTab.refreshBtn")}</span>
          </button>
          <button
            type="button"
            data-testid="coworker-skills-header-setup-btn"
            onClick={onOpenSetupChat}
            className="inline-flex items-center gap-1 rounded-lg border border-accent-line bg-accent-subtle hover:opacity-90 px-2.5 py-1 text-[11px] font-medium text-accent-text transition"
          >
            <MessageSquarePlus className="h-3 w-3" />
            <span>{t("skillsTab.openSetupChatCta")}</span>
          </button>
        </div>
      </div>

      {writesDisabled && (
        <div className="rounded-lg border border-line bg-surface-subtle px-3 py-1.5 text-[11px] text-fg-muted">
          {t("skillsTab.readOnlyHint")}
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="coworker-skills-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="break-words">{error}</span>
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 text-xs text-success flex items-center gap-2">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {loadingList && skills.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-10 text-xs text-fg-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("skillsTab.loading")}</span>
        </div>
      ) : skills.length === 0 ? (
        <div
          data-testid="coworker-skills-empty"
          className="rounded-xl border border-dashed border-line bg-canvas p-6 flex flex-col items-center text-center gap-2.5"
        >
          <div className="h-10 w-10 rounded-xl border border-line bg-surface-subtle flex items-center justify-center">
            <FolderOpen className="h-5 w-5 text-fg-muted" />
          </div>
          <h4 className="text-xs font-semibold text-fg">
            {t("skillsTab.emptyTitle")}
          </h4>
          <p className="text-[11px] text-fg-muted max-w-md leading-relaxed">
            {t("skillsTab.emptyDesc")}
          </p>
          <button
            type="button"
            data-testid="coworker-skills-open-setup-btn"
            onClick={onOpenSetupChat}
            className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg transition"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>{t("skillsTab.openSetupChatCta")}</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)] gap-3 min-w-0">
          {/* Skills list */}
          <div
            data-testid="coworker-skills-list"
            className="flex flex-col gap-1.5 min-w-0"
          >
            {skills.map((skill) => {
              const isSelected = skill.dir_name === selectedSkillSlug;
              const fileCountLabel =
                skill.file_count === 1
                  ? t("skillsTab.fileCount", { count: skill.file_count })
                  : t("skillsTab.fileCountPlural", { count: skill.file_count });
              return (
                <div
                  key={skill.dir_name}
                  data-testid={`coworker-skill-item-${skill.dir_name}`}
                  className={`rounded-xl border p-2.5 transition flex flex-col gap-1.5 min-w-0 ${
                    isSelected
                      ? "border-accent-line bg-accent-subtle/35"
                      : "border-line bg-canvas hover:bg-hover"
                  }`}
                >
                  <div className="flex items-start justify-between gap-1.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => void loadSkillFile(skill.dir_name, "SKILL.md")}
                      className="text-left min-w-0 flex-1"
                    >
                      <div className="text-xs font-semibold text-fg truncate">
                        {skill.name || skill.dir_name}
                      </div>
                      <div className="font-mono text-[10px] text-fg-muted truncate">
                        {skill.dir_name}
                      </div>
                    </button>

                    <button
                      type="button"
                      data-testid={`coworker-skill-delete-${skill.dir_name}`}
                      disabled={writesDisabled || deletingSlug === skill.dir_name}
                      aria-label={t("skillsTab.deleteAria", {
                        name: skill.name || skill.dir_name,
                      })}
                      title={t("skillsTab.deleteBtn")}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingDeleteSkill(skill);
                      }}
                      className="h-6 w-6 inline-flex items-center justify-center rounded-md border border-transparent hover:border-danger-line hover:bg-danger-subtle text-fg-muted hover:text-danger disabled:opacity-40 transition shrink-0"
                    >
                      {deletingSlug === skill.dir_name ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                    </button>
                  </div>

                  {skill.description && (
                    <p
                      onClick={() => void loadSkillFile(skill.dir_name, "SKILL.md")}
                      className="text-[11px] text-fg-secondary line-clamp-2 leading-snug cursor-pointer"
                    >
                      {skill.description}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-fg-muted">
                    <span>{fileCountLabel}</span>
                    <span>·</span>
                    <span className="tabular-nums">{formatFileSize(skill.total_bytes)}</span>
                    {skill.updated_at > 0 && (
                      <>
                        <span>·</span>
                        <span>{formatRelativeTime(skill.updated_at, Date.now(), locale)}</span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Skill preview pane */}
          <div
            data-testid="coworker-skill-preview"
            className="rounded-xl border border-line bg-canvas overflow-hidden flex flex-col min-w-0"
          >
            {selectedSummary ? (
              <>
                <div className="px-3 py-2 border-b border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-fg truncate">
                      {selectedSummary.name || selectedSummary.dir_name}
                    </div>
                    <div className="font-mono text-[10.5px] text-fg-muted truncate">
                      skills/{selectedSummary.dir_name}/{selectedRelPath}
                    </div>
                  </div>
                </div>

                {/* Helper files strip */}
                {skillFiles.length > 0 && (
                  <div
                    data-testid="coworker-skill-files-strip"
                    aria-label={t("skillsTab.filesHeading")}
                    className="px-3 py-1.5 border-b border-line-subtle bg-surface/50 flex flex-wrap items-center gap-1"
                  >
                    {skillFiles.map((relPath) => {
                      const active = relPath === selectedRelPath;
                      const isMd = isMarkdownRelPath(relPath);
                      return (
                        <button
                          key={relPath}
                          type="button"
                          data-testid={`coworker-skill-file-btn-${relPath}`}
                          onClick={() =>
                            void loadSkillFile(selectedSummary.dir_name, relPath)
                          }
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition max-w-full ${
                            active
                              ? "border-accent-line bg-accent-subtle text-accent-text font-medium"
                              : "border-line-subtle bg-canvas text-fg-secondary hover:bg-hover hover:text-fg"
                          }`}
                        >
                          {isMd ? (
                            <FileText className="h-3 w-3 shrink-0" />
                          ) : (
                            <FileCode2 className="h-3 w-3 shrink-0" />
                          )}
                          <span className="truncate">{relPath}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="p-3.5 max-h-[420px] overflow-y-auto min-w-0">
                  {loadingFile ? (
                    <div className="flex items-center justify-center gap-2 py-8 text-xs text-fg-muted">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>{t("skillsTab.previewLoading")}</span>
                    </div>
                  ) : skillDetail ? (
                    isMarkdownRelPath(skillDetail.rel_path) ? (
                      <MarkdownContent
                        markdown={
                          skillDetail.rel_path === "SKILL.md"
                            ? stripLeadingYamlFrontmatter(skillDetail.content)
                            : skillDetail.content
                        }
                        projectPath={scopeRoot || ""}
                        enableInlineFileLinks={false}
                        onOpenFileLink={NOOP_FILE_LINK}
                      />
                    ) : (
                      <pre className="rounded-lg border border-line-subtle bg-code p-3 font-mono text-[11.5px] leading-relaxed text-code-fg overflow-x-auto whitespace-pre-wrap break-words">
                        {skillDetail.content}
                      </pre>
                    )
                  ) : (
                    <p className="text-xs text-fg-muted text-center py-8">
                      {t("skillsTab.previewSelectHint")}
                    </p>
                  )}
                </div>
              </>
            ) : (
              <div className="p-6 text-center text-xs text-fg-muted">
                {t("skillsTab.previewSelectHint")}
              </div>
            )}
          </div>
        </div>
      )}

      <ConfirmActionModal
        open={Boolean(pendingDeleteSkill)}
        title={t("skillsTab.deleteConfirmTitle", {
          name: pendingDeleteSkill?.name || pendingDeleteSkill?.dir_name || "",
        })}
        description={t("skillsTab.deleteConfirmDesc", {
          dirName: pendingDeleteSkill?.dir_name || "",
        })}
        confirmLabel={t("skillsTab.deleteConfirmBtn")}
        tone="danger"
        busy={Boolean(deletingSlug)}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          if (!deletingSlug) setPendingDeleteSkill(null);
        }}
      />
    </div>
  );
}

export const CoworkerSkillsTab = React.memo(CoworkerSkillsTabInner);
