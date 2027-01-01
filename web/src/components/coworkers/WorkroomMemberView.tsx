import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, History, Info, RefreshCw, Send, SlidersHorizontal, Square, Star } from "lucide-react";
import {
  ActionAbortWorkroomMember,
  ActionPostWorkroomMessage,
  ActionRefreshWorkroomMember,
  type HydraClient,
  type MachineInfo,
  type ParsedFileLink,
  type PostWorkroomMessageRequest,
  type PostWorkroomMessageResponse,
  type PromptAttachment,
  type SessionSummary,
  type WriteSigner,
  type WorkroomMember,
  type WorkroomSummary,
  type WorkroomWorkspaceMount,
} from "@hydra/protocol";
import { SessionChatView } from "../../views/SessionChatView.js";
import {
  handleImeSafeFormInputKeyDown,
  useImeCompositionGuard,
} from "../../utils/composerKeyboard.js";
import {
  buildMemberSessionSummary,
  getHistoricalMemberSessions,
  getWorkroomPrimaryWorkspace,
} from "../../lib/workroomState.js";
import { Tooltip } from "../Tooltip.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { MemberOriginBadge } from "./WorkroomStaffingBadges.js";
import {
  contextHealthBadgeClass,
  dispatchSignedCoworkerAction,
  formatContextHealthBadgeText,
  formatContextHealthTooltip,
  formatRelativeTime,
  workroomMemberStatusDotClass,
} from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

const EMPTY_PINNED_SESSIONS: SessionSummary[] = [];
const NOOP_SESSION_CB = (_s: SessionSummary) => {};

export interface WorkroomMemberViewProps {
  client: HydraClient;
  vault: WriteSigner;
  activeMachine: MachineInfo | null;
  activeMachineId: string;
  isOnline: boolean;
  isReadOnly: boolean;
  writesDisabled: boolean;
  workroom: WorkroomSummary;
  inspectedMember: WorkroomMember | null;
  roomActionBusy: string | null;
  syncGeneration: number;
  onBackToFeed: () => void;
  onSelectMemberId: (memberId: string) => void;
  onRunLifecycleAction: (key: string, action: string, payload: unknown) => Promise<boolean>;
  onMessagePosted: (resp: PostWorkroomMessageResponse) => void;
  onReloadWorkroom: () => void;
  onRoomActionErr: (err: string) => void;
  onOpenFileLink: (link: ParsedFileLink) => void;
  onBrowseWorkspaceMount: (mount: WorkroomWorkspaceMount) => void;
  onOpenWorkspaceMountDiff: (mount: WorkroomWorkspaceMount) => void;
  onRequestUnlock: () => void;
  onOpenMobileRightRail?: () => void;
  showRightRailButton?: boolean;
  initialHistorySessionId?: string;
}

export function WorkroomMemberView({
  client,
  vault,
  activeMachine,
  activeMachineId,
  isOnline,
  isReadOnly,
  writesDisabled,
  workroom,
  inspectedMember,
  roomActionBusy,
  syncGeneration,
  onBackToFeed,
  onSelectMemberId,
  onRunLifecycleAction,
  onMessagePosted,
  onReloadWorkroom,
  onRoomActionErr,
  onOpenFileLink,
  onBrowseWorkspaceMount,
  onOpenWorkspaceMountDiff,
  onRequestUnlock,
  onOpenMobileRightRail,
  showRightRailButton,
  initialHistorySessionId = "live",
}: WorkroomMemberViewProps) {
  const { t, locale } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [selectedHistorySessionId, setSelectedHistorySessionId] =
    useState<string>(initialHistorySessionId);
  const [memberWakeDraft, setMemberWakeDraft] = useState("");
  const [memberWakeSending, setMemberWakeSending] = useState(false);
  const memberWakeSendingRef = useRef(false);
  const wakeIme = useImeCompositionGuard();
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: "abort_member"; memberId: string; memberName: string }
    | { kind: "refresh_member"; memberId: string; memberName: string }
    | null
  >(null);

  const inspectedMemberCoworkerId = inspectedMember?.coworker_id ?? null;

  // Reset history selector, wake draft, and pending confirm when switching inspected member, room, or machine
  useEffect(() => {
    setSelectedHistorySessionId("live");
    setMemberWakeDraft("");
    setPendingConfirm(null);
  }, [workroom.id, activeMachineId, inspectedMemberCoworkerId]);

  useEffect(() => {
    if (!isTabVisible || workroom.status === "archived" || writesDisabled) {
      setPendingConfirm(null);
    }
  }, [isTabVisible, workroom.status, writesDisabled]);

  useEffect(() => {
    if (!pendingConfirm) return;
    const targetMember = workroom.members.find((m) => m.coworker_id === pendingConfirm.memberId);
    if (!targetMember) {
      setPendingConfirm(null);
      return;
    }
    if (
      pendingConfirm.kind === "abort_member" &&
      targetMember.status !== "running" &&
      targetMember.status !== "waiting_input"
    ) {
      setPendingConfirm(null);
    }
  }, [pendingConfirm, workroom.members]);

  const historicalMemberSessions = useMemo(
    () => getHistoricalMemberSessions(inspectedMember),
    [inspectedMember]
  );

  const selectedHistoricalSession = useMemo(() => {
    if (!inspectedMember || selectedHistorySessionId === "live") return null;
    return (
      historicalMemberSessions.find((item) => item.session.session_id === selectedHistorySessionId)
        ?.session ?? null
    );
  }, [inspectedMember, historicalMemberSessions, selectedHistorySessionId]);

  const workroomRef = useRef(workroom);
  workroomRef.current = workroom;
  const onBrowseWorkspaceMountRef = useRef(onBrowseWorkspaceMount);
  onBrowseWorkspaceMountRef.current = onBrowseWorkspaceMount;
  const onOpenWorkspaceMountDiffRef = useRef(onOpenWorkspaceMountDiff);
  onOpenWorkspaceMountDiffRef.current = onOpenWorkspaceMountDiff;

  const primaryWs = getWorkroomPrimaryWorkspace(workroom);
  const primaryWsKey = primaryWs
    ? `${primaryWs.id}|${primaryWs.label}|${primaryWs.path}|${primaryWs.git_worktree?.enabled ? "1" : "0"}|${primaryWs.git_worktree?.worktree_path ?? ""}`
    : "";

  // Stabilize last_active_at while the live member is actively running so periodic
  // heartbeats / workroom.updated_at ticks never churn memberSessionSummary (#805).
  const isLiveMemberRunning =
    !selectedHistoricalSession &&
    (inspectedMember?.status === "running" || inspectedMember?.status === "waiting_input");
  const stableMemberLastActiveAt = isLiveMemberRunning
    ? 0
    : (inspectedMember?.last_active_at ?? 0);

  const memberSessionSummary = useMemo(() => {
    if (!activeMachineId || !inspectedMember) return null;
    return buildMemberSessionSummary({
      machineId: activeMachineId,
      workroom: workroomRef.current,
      member: inspectedMember,
      historicalSession: selectedHistoricalSession,
    });
  }, [
    activeMachineId,
    workroom.id,
    workroom.title,
    primaryWsKey,
    inspectedMember?.coworker_id,
    inspectedMember?.display_name,
    inspectedMember?.session_id,
    inspectedMember?.session_agent_type,
    inspectedMember?.status,
    inspectedMember?.last_error,
    stableMemberLastActiveAt,
    selectedHistoricalSession,
  ]);

  const handleOpenFilesPanel = useCallback(() => {
    const primary = getWorkroomPrimaryWorkspace(workroomRef.current);
    if (primary) onBrowseWorkspaceMountRef.current(primary);
  }, []);

  const handleOpenDiffTab = useCallback(() => {
    const primary = getWorkroomPrimaryWorkspace(workroomRef.current);
    if (primary) onOpenWorkspaceMountDiffRef.current(primary);
  }, []);

  const handleSendToInspectedMember = useCallback(
    async (
      text: string,
      attachments?: PromptAttachment[]
    ): Promise<{ ok: boolean; error?: string; locked?: boolean }> => {
      if (!activeMachineId || !inspectedMember) {
        return { ok: false, error: t("memberView.errNoMember") };
      }
      const payload: PostWorkroomMessageRequest = {
        room_id: workroom.id,
        recipients: [inspectedMember.coworker_id],
        body_md: text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      };
      const res = await dispatchSignedCoworkerAction<PostWorkroomMessageResponse>({
        client,
        vault,
        machineId: activeMachineId,
        action: ActionPostWorkroomMessage,
        payload,
        onRequestUnlock,
      });
      if (res.ok && res.payload) {
        onMessagePosted(res.payload);
      }
      return { ok: res.ok, error: res.error, locked: res.locked };
    },
    [
      activeMachineId,
      workroom.id,
      inspectedMember,
      client,
      vault,
      onRequestUnlock,
      onMessagePosted,
      t,
    ]
  );

  return (
    <div
      data-testid="coworkers-member-view"
      className="flex-1 min-h-0 flex flex-col overflow-hidden"
    >
      {/* Member View Control Bar */}
      {inspectedMember && (
        <div
          data-testid="member-view-control-bar"
          className="shrink-0 h-11 md:h-auto border-b border-line-subtle bg-surface-subtle px-2 md:px-3 md:py-2 flex flex-nowrap md:flex-wrap items-center justify-between gap-1.5 md:gap-2"
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <button
              type="button"
              data-testid="member-view-back-btn"
              onClick={onBackToFeed}
              aria-label={t("memberView.backToFeed")}
              title={t("memberView.backToFeed")}
              className="h-8 w-8 sm:w-auto sm:px-2 shrink-0 inline-flex items-center justify-center gap-1 rounded-md border border-line bg-surface hover:bg-hover text-[11px] font-medium text-fg-secondary transition"
            >
              <ArrowLeft className="h-3.5 w-3.5 sm:h-3 sm:w-3 shrink-0" />
              <span className="hidden sm:inline">{t("memberView.backToFeed")}</span>
            </button>

            <span
              className={`h-2 w-2 rounded-full shrink-0 ${workroomMemberStatusDotClass(
                inspectedMember.status
              )}`}
            />
            <select
              aria-label={t("memberView.inspectMemberAria")}
              value={inspectedMember.coworker_id}
              onChange={(e) => onSelectMemberId(e.target.value)}
              className="min-w-0 flex-1 max-w-[160px] sm:max-w-none h-8 truncate rounded-lg border border-line bg-input px-2 text-xs font-medium text-fg focus:outline-none"
            >
              {workroom.members.map((m) => (
                <option key={m.coworker_id} value={m.coworker_id}>
                  @{m.coworker_id} ({m.display_name || m.coworker_id})
                </option>
              ))}
            </select>

            {workroom.lead_coworker_id === inspectedMember.coworker_id && (
              <span
                title={t("rightRail.leadBadge")}
                aria-label={t("rightRail.leadBadge")}
                className="shrink-0 inline-flex items-center justify-center gap-0.5 rounded border border-warning-line bg-warning-subtle px-1 sm:px-1.5 py-0.5 text-[10px] font-medium text-warning"
              >
                <Star className="h-2.5 w-2.5 fill-current" />
                <span className="hidden sm:inline">{t("rightRail.leadBadge")}</span>
              </span>
            )}

            <MemberOriginBadge
              ephemeral={inspectedMember.ephemeral}
              createdBy={inspectedMember.created_by}
              testId={`member-view-origin-badge-${inspectedMember.coworker_id}`}
              className="hidden sm:inline-flex"
              t={t}
            />

            {inspectedMember.session_id &&
              inspectedMember.context_health &&
              (() => {
                const tooltipText = formatContextHealthTooltip(
                  inspectedMember.context_health,
                  locale
                );
                return (
                  <Tooltip content={tooltipText} side="bottom">
                    <span
                      data-testid={`member-view-context-health-${inspectedMember.coworker_id}`}
                      aria-label={tooltipText}
                      className={`hidden md:inline-flex items-center shrink-0 whitespace-nowrap tabular-nums rounded border px-1.5 py-0.5 text-[10px] font-medium ${contextHealthBadgeClass(
                        inspectedMember.context_health.level
                      )}`}
                    >
                      {formatContextHealthBadgeText(inspectedMember.context_health, locale)}
                    </span>
                  </Tooltip>
                );
              })()}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {/* Session History Selector for Pre-Refresh Sessions */}
            {historicalMemberSessions.length > 0 && (
              <label className="inline-flex items-center gap-1 text-[11px] text-fg-muted shrink-0">
                <History className="hidden sm:block h-3 w-3 shrink-0" />
                <select
                  aria-label={t("memberView.historySelectAria")}
                  data-testid="member-session-history-select"
                  value={selectedHistorySessionId}
                  onChange={(e) => setSelectedHistorySessionId(e.target.value)}
                  className="h-8 max-w-[78px] sm:max-w-none truncate rounded-md border border-line bg-input px-1.5 sm:px-2 text-[11px] text-fg focus:outline-none"
                >
                  <option value="live">{t("memberView.currentLiveSession")}</option>
                  {historicalMemberSessions.map(({ session: s, sessionNumber }) => (
                    <option key={s.session_id} value={s.session_id}>
                      {t("memberView.sessionOption", {
                        num: sessionNumber,
                        time: formatRelativeTime(s.ended_at || s.started_at, Date.now(), locale),
                      })}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {(inspectedMember.status === "running" ||
              inspectedMember.status === "waiting_input") && (
              <button
                type="button"
                data-testid="member-view-abort-btn"
                disabled={roomActionBusy !== null || writesDisabled}
                onClick={() =>
                  setPendingConfirm({
                    kind: "abort_member",
                    memberId: inspectedMember.coworker_id,
                    memberName: inspectedMember.display_name || inspectedMember.coworker_id,
                  })
                }
                className="h-8 shrink-0 inline-flex items-center gap-1 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-2 text-[11px] font-medium text-danger transition"
              >
                <Square className="h-3 w-3 shrink-0" />
                <span>{t("rightRail.abort")}</span>
              </button>
            )}

            {workroom.status !== "archived" && (
              <button
                type="button"
                data-testid="member-view-refresh-btn"
                disabled={roomActionBusy !== null || writesDisabled}
                onClick={() =>
                  setPendingConfirm({
                    kind: "refresh_member",
                    memberId: inspectedMember.coworker_id,
                    memberName: inspectedMember.display_name || inspectedMember.coworker_id,
                  })
                }
                aria-label={t("rightRail.refreshContext")}
                title={t("rightRail.refreshContextTitle")}
                className="h-8 w-8 sm:w-auto sm:px-2 shrink-0 inline-flex items-center justify-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary transition"
              >
                <RefreshCw className="h-3.5 w-3.5 sm:h-3 sm:w-3 shrink-0" />
                <span className="hidden sm:inline">{t("rightRail.refreshContext")}</span>
              </button>
            )}

            {onOpenMobileRightRail && showRightRailButton !== false && (
              <button
                type="button"
                data-testid="member-view-right-rail-btn"
                onClick={onOpenMobileRightRail}
                aria-label={t("workroom.openRightRailAria")}
                title={t("workroom.openRightRailAria")}
                className={`${
                  showRightRailButton === true ? "inline-flex" : "lg:hidden inline-flex"
                } h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface hover:bg-hover text-fg-secondary transition`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Historical Handoff Summary Banner */}
      {selectedHistoricalSession && (
        <div className="shrink-0 border-b border-info-line bg-info-subtle px-3 py-1.5 text-[11px] text-info flex items-center gap-2">
          <Info className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {selectedHistoricalSession.handoff_summary
              ? t("memberView.viewingHistoryWithHandoff", {
                  summary: selectedHistoricalSession.handoff_summary,
                })
              : t("memberView.viewingHistory")}
          </span>
        </div>
      )}

      {/* Live SessionChatView or Pending-Start Prompt */}
      {memberSessionSummary ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <SessionChatView
            key={`${memberSessionSummary.machine_id}:${memberSessionSummary.agent_type}:${memberSessionSummary.session_id}`}
            client={client}
            vault={vault}
            session={memberSessionSummary}
            machine={activeMachine}
            pinnedSessions={EMPTY_PINNED_SESSIONS}
            embeddedInTab={true}
            hideAbortButton={true}
            hidePinButton={true}
            onBack={onBackToFeed}
            onSelectSession={NOOP_SESSION_CB}
            onTogglePin={NOOP_SESSION_CB}
            onRequestUnlock={onRequestUnlock}
            onSessionChanged={onReloadWorkroom}
            syncGeneration={syncGeneration}
            onOpenFileLinkTab={onOpenFileLink}
            delegateFileLinkResolution={true}
            onOpenFilesPanel={handleOpenFilesPanel}
            onOpenDiffTab={handleOpenDiffTab}
            onCustomSendPrompt={handleSendToInspectedMember}
            customSendSupportsAttachments={true}
            composerDisabled={
              Boolean(selectedHistoricalSession) ||
              workroom.status === "archived" ||
              writesDisabled
            }
            composerPlaceholder={
              selectedHistoricalSession
                ? t("memberView.placeholderHistory")
                : workroom.status === "archived"
                  ? t("memberView.placeholderArchived")
                  : !isOnline
                    ? t("memberView.placeholderOffline")
                    : isReadOnly
                      ? t("memberView.placeholderReadOnly")
                      : t("memberView.placeholderActive", {
                          id: inspectedMember?.coworker_id ?? "member",
                        })
            }
          />
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-line bg-surface p-5 space-y-3">
            <p className="text-xs font-semibold text-fg">
              {t("memberView.notStartedTitle", { id: inspectedMember?.coworker_id ?? "" })}
            </p>
            <p className="text-[11px] text-fg-muted">
              {t("memberView.notStartedDesc", { id: inspectedMember?.coworker_id ?? "" })}
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!memberWakeDraft.trim() || memberWakeSendingRef.current) return;
                memberWakeSendingRef.current = true;
                setMemberWakeSending(true);
                void handleSendToInspectedMember(memberWakeDraft.trim())
                  .then((res) => {
                    if (res.ok) {
                      setMemberWakeDraft("");
                    } else if (res.error) {
                      onRoomActionErr(res.error);
                    }
                  })
                  .finally(() => {
                    memberWakeSendingRef.current = false;
                    setMemberWakeSending(false);
                  });
              }}
              className="flex gap-2"
            >
              <input
                type="text"
                value={memberWakeDraft}
                onChange={(e) => setMemberWakeDraft(e.target.value)}
                onCompositionStart={wakeIme.onCompositionStart}
                onCompositionEnd={wakeIme.onCompositionEnd}
                onBlur={wakeIme.onBlur}
                onKeyDown={(e) => {
                  handleImeSafeFormInputKeyDown(e, wakeIme.stateRef.current);
                }}
                disabled={workroom.status === "archived" || writesDisabled}
                placeholder={t("memberView.wakePlaceholder", {
                  id: inspectedMember?.coworker_id ?? "",
                })}
                className="flex-1 rounded-lg border border-line bg-input px-3 py-1.5 text-xs text-fg focus:outline-none focus:border-line-strong"
              />
              <button
                type="submit"
                disabled={
                  !memberWakeDraft.trim() ||
                  memberWakeSending ||
                  workroom.status === "archived" ||
                  writesDisabled
                }
                className="inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{t("common.send")}</span>
              </button>
            </form>
          </div>
        </div>
      )}

      {pendingConfirm &&
        (() => {
          const spec = buildWorkroomConfirmation(pendingConfirm, t);
          return (
            <ConfirmActionModal
              open={true}
              title={spec.title}
              description={spec.description}
              confirmLabel={spec.confirmLabel}
              tone={spec.tone}
              busy={roomActionBusy !== null}
              onCancel={() => setPendingConfirm(null)}
              onConfirm={() => {
                const action = pendingConfirm;
                setPendingConfirm(null);
                if (action.kind === "abort_member") {
                  void onRunLifecycleAction(
                    `abort:${action.memberId}`,
                    ActionAbortWorkroomMember,
                    {
                      room_id: workroom.id,
                      coworker_id: action.memberId,
                    }
                  );
                } else {
                  void onRunLifecycleAction(
                    `refresh:${action.memberId}`,
                    ActionRefreshWorkroomMember,
                    {
                      room_id: workroom.id,
                      coworker_id: action.memberId,
                      mode: "graceful",
                    }
                  );
                }
              }}
            />
          );
        })()}
    </div>
  );
}
