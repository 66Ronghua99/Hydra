import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HydraClient, SessionConfigState } from "@hydra/protocol";
import {
  SessionChatComposerDock,
  type SessionChatComposerDockProps,
} from "./SessionChatComposerDock.js";
import { EMPTY_PROMPT_QUEUE_STATE, getComposerQueuePresentation } from "../../utils/promptQueue.js";
import { computeStallState } from "../../utils/stallDetection.js";
import { TabVisibilityContext } from "../../workbench/tabVisibilityContext.js";

const mockClient = {
  rpc: async () => ({ type: "rpc_response", payload: {} }),
  subscribeEvent: () => () => {},
} as unknown as HydraClient;

const defaultConfig: SessionConfigState = {
  permission_mode: "default",
  allow_full_access: false,
  available_models: [],
  available_efforts: [],
  available_agent_modes: [],
  runtime_active: true,
};

function findElements(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (n === null || n === undefined || typeof n === "boolean") return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (predicate(n)) out.push(n);
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return out;
}

function makeProps(
  overrides: Partial<SessionChatComposerDockProps> = {}
): SessionChatComposerDockProps {
  const isActiveTurn = overrides.isActiveTurn ?? false;
  return {
    client: mockClient,
    machineId: "m-1",
    projectPath: "/tmp/Hydra",
    controlMode: "native",
    isNativeControl: true,
    isActiveTurn,
    effectiveStatus: isActiveTurn ? "running" : "idle",
    liveConfig: defaultConfig,
    liveActivity: null,
    lastOutcome: null,
    streamTruncated: false,
    streamDegraded: false,
    showTerminalError: false,
    effectiveErrorMsg: "",
    dismissBusy: false,
    stallState: computeStallState({
      status: isActiveTurn ? "running" : "idle",
      hasPendingInteractions: false,
      lastSignalAtSec: 0,
      nowSec: 0,
    }),
    abortBusy: false,
    pendingInteractions: [],
    submittingInteractionId: null,
    promptQueue: EMPTY_PROMPT_QUEUE_STATE,
    queueBusyIds: new Set(),
    queueActionsDisabled: false,
    configBusy: false,
    takeoverBusy: false,
    sending: false,
    rewindBusy: false,
    err: "",
    ctrlNotice: "",
    pendingRewind: null,
    undoRestoreCheckpointId: null,
    input: "",
    attachedImages: [],
    attachedFiles: [],
    attachedFilePathSet: new Set(),
    processingImages: false,
    dragActive: false,
    activeMention: null,
    activeSlash: null,
    slashCommands: [],
    supportsImages: true,
    supportsFileContext: true,
    supportsSlashCommands: false,
    allowDollarSkill: false,
    attachmentsDisabled: false,
    composerDisabled: false,
    composerCanSubmit: false,
    composerQueue: getComposerQueuePresentation({
      isActiveTurn,
      hasPendingInteractions: false,
      controlMode: "native",
      supportsSlashCommands: false,
      allowDollarSkill: false,
      supportsFileContext: true,
      queuePaused: false,
      locale: "en",
    }),
    composerKeyboard: {
      onCompositionStart: vi.fn(),
      onCompositionEnd: vi.fn(),
      onBlur: vi.fn(),
      onKeyDown: vi.fn(),
    },
    imageInputRef: { current: null },
    textareaRef: { current: null },
    mentionPopoverRef: { current: null },
    slashPopoverRef: { current: null },
    onDragActiveChange: vi.fn(),
    onAddImageFiles: vi.fn(),
    onError: vi.fn(),
    onClearError: vi.fn(),
    onDismissCtrlNotice: vi.fn(),
    onCancelPendingRewind: vi.fn(),
    onUndoWorkspaceRestore: vi.fn(),
    onDismissUndoRestore: vi.fn(),
    onRecoverContinue: vi.fn(),
    onDismissError: vi.fn(),
    onAbort: vi.fn(),
    onRespondInteraction: vi.fn(),
    onInsertQueuedPrompt: vi.fn(),
    onCancelQueuedPrompt: vi.fn(),
    onUpdateConfig: vi.fn(),
    onTakeoverNative: vi.fn(),
    onRemoveImage: vi.fn(),
    onRemoveFile: vi.fn(),
    onSelectSlash: vi.fn(),
    onCloseSlash: vi.fn(),
    onSelectMention: vi.fn(),
    onCloseMention: vi.fn(),
    onTriggerSlashMenu: vi.fn(),
    onTriggerAtMention: vi.fn(),
    onInputChange: vi.fn(),
    onSyncTriggers: vi.fn(),
    onSubmit: vi.fn(),
    ...overrides,
  };
}

describe("SessionChatComposerDock", () => {
  it("renders inline error, pendingRewind, and undoRestoreCheckpointId banners and wires actions", () => {
    const onClearError = vi.fn();
    const onCancelPendingRewind = vi.fn();
    const onUndoWorkspaceRestore = vi.fn();
    const onDismissUndoRestore = vi.fn();

    const props = makeProps({
      err: "ERR_TEST: something failed",
      pendingRewind: { beforeSeq: 3, prompt: "retry me" },
      undoRestoreCheckpointId: "cp-42",
      onClearError,
      onCancelPendingRewind,
      onUndoWorkspaceRestore,
      onDismissUndoRestore,
    });

    const html = renderToStaticMarkup(<SessionChatComposerDock {...props} />);
    expect(html).toContain("ERR_TEST: something failed");
    expect(html).toContain("Cancel");
    expect(html).toContain("Undo restore");

    const tree = SessionChatComposerDock(props) as React.ReactElement;
    const buttons = findElements(tree, (el) => el.type === "button");
    const cancelBtn = buttons.find((b) => b.props.children === "Cancel");
    const undoBtn = buttons.find((b) => b.props.children === "Undo restore");
    const dismissBtns = buttons.filter((b) => b.props.children === "Dismiss");

    (cancelBtn?.props.onClick as () => void)();
    (undoBtn?.props.onClick as () => void)();
    (dismissBtns[0]?.props.onClick as () => void)();
    (dismissBtns[1]?.props.onClick as () => void)();

    expect(onCancelPendingRewind).toHaveBeenCalledTimes(1);
    expect(onUndoWorkspaceRestore).toHaveBeenCalledTimes(1);
    expect(onClearError).toHaveBeenCalledTimes(1);
    expect(onDismissUndoRestore).toHaveBeenCalledTimes(1);
  });

  it("gates drag-and-drop and image paste by sending / attachmentsDisabled / supportsImages", () => {
    const onDragActiveChange = vi.fn();
    const onAddImageFiles = vi.fn();
    const onError = vi.fn();

    // Enabled path: drop image calls onAddImageFiles; drop non-image calls onError.
    const enabledTree = SessionChatComposerDock(
      makeProps({ onDragActiveChange, onAddImageFiles, onError })
    ) as React.ReactElement<Record<string, unknown>>;

    const imgFile = new File(["png"], "pic.png", { type: "image/png" });
    const txtFile = new File(["txt"], "note.txt", { type: "text/plain" });

    const preventDefault = vi.fn();
    (enabledTree.props.onDrop as (e: unknown) => void)({
      dataTransfer: { types: ["Files"], files: [imgFile] },
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onDragActiveChange).toHaveBeenCalledWith(false);
    expect(onAddImageFiles).toHaveBeenCalledWith([imgFile]);

    (enabledTree.props.onDrop as (e: unknown) => void)({
      dataTransfer: { types: ["Files"], files: [txtFile] },
      preventDefault: vi.fn(),
    });
    expect(onError).toHaveBeenCalledTimes(1);

    // Paste image on textarea calls onAddImageFiles.
    const textareas = findElements(enabledTree, (el) => el.type === "textarea");
    expect(textareas).toHaveLength(1);
    const pastePrevent = vi.fn();
    (textareas[0].props.onPaste as (e: unknown) => void)({
      clipboardData: { files: [imgFile] },
      preventDefault: pastePrevent,
    });
    expect(pastePrevent).toHaveBeenCalledTimes(1);
    expect(onAddImageFiles).toHaveBeenCalledTimes(2);

    // Disabled path: attachmentsDisabled blocks both drop and paste.
    onAddImageFiles.mockClear();
    const disabledTree = SessionChatComposerDock(
      makeProps({ attachmentsDisabled: true, onAddImageFiles })
    ) as React.ReactElement<Record<string, unknown>>;
    (disabledTree.props.onDrop as (e: unknown) => void)({
      dataTransfer: { types: ["Files"], files: [imgFile] },
      preventDefault: vi.fn(),
    });
    const disabledTextarea = findElements(disabledTree, (el) => el.type === "textarea")[0];
    (disabledTextarea.props.onPaste as (e: unknown) => void)({
      clipboardData: { files: [imgFile] },
      preventDefault: vi.fn(),
    });
    expect(onAddImageFiles).not.toHaveBeenCalled();
  });

  it("preserves submit button data-testid, queue label, and disabled state", () => {
    const onSubmit = vi.fn();
    const tree = SessionChatComposerDock(
      makeProps({
        isActiveTurn: true,
        input: "queued prompt",
        composerCanSubmit: true,
        onSubmit,
      })
    ) as React.ReactElement;

    const submitBtn = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-testid"] === "composer-submit-button"
    )[0];
    expect(submitBtn).toBeDefined();
    expect(submitBtn.props.disabled).toBe(false);
    (submitBtn.props.onClick as () => void)();
    expect(onSubmit).toHaveBeenCalledTimes(1);

    const html = renderToStaticMarkup(
      <SessionChatComposerDock
        {...makeProps({
          isActiveTurn: true,
          input: "queued prompt",
          composerCanSubmit: true,
        })}
      />
    );
    expect(html).toContain('data-testid="composer-submit-button"');
    expect(html).toContain("Queue");
  });

  it("renders session-control-notice banner and dismisses it, and respects composerCanSubmit in readonly mode", () => {
    const onDismissCtrlNotice = vi.fn();
    const props = makeProps({
      ctrlNotice: "Session renamed to Auth Refactor",
      onDismissCtrlNotice,
      queueActionsDisabled: true,
      composerCanSubmit: true,
    });

    const html = renderToStaticMarkup(<SessionChatComposerDock {...props} />);
    expect(html).toContain('data-testid="session-control-notice"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Session renamed to Auth Refactor");

    const tree = SessionChatComposerDock(props) as React.ReactElement;
    const noticeDiv = findElements(
      tree,
      (el) => el.props["data-testid"] === "session-control-notice"
    )[0];
    expect(noticeDiv).toBeDefined();
    const dismissBtn = findElements(noticeDiv, (el) => el.type === "button")[0];
    (dismissBtn.props.onClick as () => void)();
    expect(onDismissCtrlNotice).toHaveBeenCalledTimes(1);

    // Submit button is driven by composerCanSubmit even when queueActionsDisabled is true.
    const submitBtn = findElements(
      tree,
      (el) => el.type === "button" && el.props["data-testid"] === "composer-submit-button"
    )[0];
    expect(submitBtn.props.disabled).toBe(false);

    const disabledTree = SessionChatComposerDock(
      makeProps({
        queueActionsDisabled: true,
        composerCanSubmit: false,
      })
    ) as React.ReactElement;
    const disabledSubmitBtn = findElements(
      disabledTree,
      (el) => el.type === "button" && el.props["data-testid"] === "composer-submit-button"
    )[0];
    expect(disabledSubmitBtn.props.disabled).toBe(true);
  });

  it("renders direct overlay <input type=file accept=image/*> inside desktop toolbar without DOM id/htmlFor coupling across keep-alive instances", () => {
    const html = renderToStaticMarkup(
      <>
        <SessionChatComposerDock {...makeProps({ machineId: "m-1" })} />
        <SessionChatComposerDock {...makeProps({ machineId: "m-1" })} />
      </>
    );

    const directContainers = Array.from(
      html.matchAll(/<div[^>]*data-testid="session-attach-image-btn"[^>]*>/g)
    );
    const directInputs = Array.from(
      html.matchAll(
        /<input[^>]*type="file"[^>]*data-testid="session-image-input"[^>]*accept="image\/\*"[^>]*multiple=""[^>]*aria-label="Attach image"[^>]*title=""[^>]*>/g
      )
    );

    expect(directContainers).toHaveLength(2);
    expect(directInputs).toHaveLength(2);
    // Tooltip forwards data-tooltip onto the DirectImageFileInput container cleanly.
    expect(html).toContain('data-tooltip="Attach image (0/4)"');
    expect(html).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    // No cross-layer htmlFor or hidden/sr-only/aria-hidden file inputs across instances.
    expect(html).not.toMatch(/<input[^>]*data-testid="session-image-input"[^>]*sr-only/);
    expect(html).not.toMatch(/<input[^>]*data-testid="session-image-input"[^>]*aria-hidden="true"/);
    expect(html).not.toMatch(/<input[^>]*data-testid="session-image-input"[^>]*class="hidden"/);
    expect(html).not.toContain("hydra-session-image-input-");
  });

  it("renders mobile compact + button (40x40), blurs textarea on + tap, and uses direct overlay <input type=file accept=image/*> inside MobileBottomSheet", () => {
    const blurSpy = vi.fn();
    const mobileTree = SessionChatComposerDock(
      makeProps({
        forceMobile: true,
        textareaRef: { current: { blur: blurSpy } as unknown as HTMLTextAreaElement },
      })
    ) as React.ReactElement;
    const plusBtn = findElements(
      mobileTree,
      (el) => el.type === "button" && el.props["data-testid"] === "mobile-session-plus-btn"
    )[0];
    expect(plusBtn).toBeDefined();
    (plusBtn.props.onClick as () => void)();
    expect(blurSpy).toHaveBeenCalledTimes(1);

    const html = renderToStaticMarkup(
      <SessionChatComposerDock
        {...makeProps({
          forceMobile: true,
          initialActionsSheetOpen: true,
          supportsImages: true,
          supportsFileContext: true,
          supportsSlashCommands: true,
        })}
      />
    );

    // Compact mobile single + button replaces desktop 3 left action buttons
    expect(html).toContain('data-testid="mobile-session-plus-btn"');
    expect(html).toContain("h-10 w-10");
    expect(html).not.toContain('aria-label="Slash commands and skills"');
    // Textarea uses 16px on mobile + short placeholder
    expect(html).toContain("text-[16px] md:text-sm");
    expect(html).toContain('placeholder="Message..."');
    // Single-row mobile config trigger rendered inside dock
    expect(html).toContain('data-testid="mobile-session-config-trigger"');

    // Actions BottomSheet renders 3 >=44px actions and uses direct overlay <input type="file" accept="image/*">
    expect(html).toContain('data-testid="mobile-session-actions-sheet"');
    expect(html).toContain('data-testid="mobile-session-attach-image-label"');
    expect(html).toContain('data-testid="mobile-session-attach-file-btn"');
    expect(html).toContain('data-testid="mobile-session-slash-btn"');
    expect(html).toMatch(
      /<input[^>]*type="file"[^>]*data-testid="session-image-input"[^>]*accept="image\/\*"[^>]*multiple=""/
    );
    expect(html).toContain("absolute inset-0 z-10 h-full w-full opacity-0");
    expect(html).not.toMatch(/<input[^>]*data-testid="session-image-input"[^>]*sr-only/);
    expect(html).not.toMatch(/<input[^>]*data-testid="session-image-input"[^>]*aria-hidden="true"/);
    expect(html).not.toMatch(/<label[^>]*data-testid="mobile-session-attach-image-label"/);
  });

  it("disables mobile sheet direct image input and container when supportsImages=false or attachmentsDisabled=true", () => {
    const unsupportedHtml = renderToStaticMarkup(
      <SessionChatComposerDock
        {...makeProps({
          forceMobile: true,
          initialActionsSheetOpen: true,
          supportsImages: false,
          attachmentsDisabled: false,
        })}
      />
    );
    expect(unsupportedHtml).toMatch(
      /<input[^>]*data-testid="session-image-input"[^>]*disabled=""/
    );
    expect(unsupportedHtml).toMatch(
      /<div[^>]*data-testid="mobile-session-attach-image-label"[^>]*aria-disabled="true"/
    );

    const readonlyHtml = renderToStaticMarkup(
      <SessionChatComposerDock
        {...makeProps({
          forceMobile: true,
          initialActionsSheetOpen: true,
          supportsImages: true,
          attachmentsDisabled: true,
        })}
      />
    );
    expect(readonlyHtml).toMatch(
      /<div[^>]*data-testid="mobile-session-attach-image-label"[^>]*aria-disabled="true"/
    );
    expect(readonlyHtml).toMatch(
      /<input[^>]*data-testid="session-image-input"[^>]*disabled=""/
    );
    expect(readonlyHtml).toMatch(
      /<button[^>]*data-testid="mobile-session-attach-file-btn"[^>]*disabled=""/
    );
  });

  it("auto-suppresses mobile actions sheet when tab is hidden, composerDisabled=true, or pendingInteractions is active", () => {
    const hiddenTabHtml = renderToStaticMarkup(
      <TabVisibilityContext.Provider value={false}>
        <SessionChatComposerDock
          {...makeProps({
            sessionKey: "m-1:s-1",
            forceMobile: true,
            initialActionsSheetOpen: true,
          })}
        />
      </TabVisibilityContext.Provider>
    );
    expect(hiddenTabHtml).not.toContain('data-testid="mobile-session-actions-sheet"');

    const disabledComposerHtml = renderToStaticMarkup(
      <SessionChatComposerDock
        {...makeProps({
          sessionKey: "m-1:s-1",
          forceMobile: true,
          initialActionsSheetOpen: true,
          composerDisabled: true,
        })}
      />
    );
    expect(disabledComposerHtml).not.toContain('data-testid="mobile-session-actions-sheet"');

    const pendingApprovalHtml = renderToStaticMarkup(
      <SessionChatComposerDock
        {...makeProps({
          sessionKey: "m-1:s-1",
          forceMobile: true,
          initialActionsSheetOpen: true,
          pendingInteractions: [
            {
              interaction_id: "int-1",
              machine_id: "m-1",
              agent_type: "agy",
              session_id: "s-1",
              kind: "approval",
              title: "Allow shell command?",
              options: [{ id: "allow_once", label: "Allow once" }],
              created_at: 1000,
            },
          ],
        })}
      />
    );
    expect(pendingApprovalHtml).not.toContain('data-testid="mobile-session-actions-sheet"');
  });
});
