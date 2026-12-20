import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPOSER_TEXTAREA_MAX_HEIGHT,
  canSubmitComposerDraft,
  syncComposerTextareaSize,
  useSessionComposerDraft,
  type UseSessionComposerDraftParams,
  type UseSessionComposerDraftResult,
} from "./useSessionComposerDraft.js";
import * as imageAttachment from "../../utils/imageAttachment.js";

const hookHarness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { val: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as { fn: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;
  return {
    ...actual,
    default: { ...actual, useState, useRef, useMemo, useCallback, useEffect },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderHook(params: UseSessionComposerDraftParams): UseSessionComposerDraftResult {
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = useSessionComposerDraft(params);
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function unmountHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

function makeParams(
  overrides: Partial<UseSessionComposerDraftParams> = {}
): UseSessionComposerDraftParams {
  return {
    sessionKey: "m1:agy:s1",
    isNativeControl: true,
    supportsImages: true,
    supportsFileContext: true,
    supportsSlashCommands: true,
    allowDollarSkill: false,
    onError: vi.fn(),
    ...overrides,
  };
}

function makeImageDraft(id: string, sizeBytes = 1024): imageAttachment.ComposerImageDraft {
  return {
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    dataBase64: "AAAA",
    previewUrl: `blob:${id}`,
    sizeBytes,
  };
}

afterEach(() => {
  unmountHarness();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("syncComposerTextareaSize", () => {
  it("grows to content height and clamps with overflow-y auto above max height", () => {
    const el = {
      style: { height: "", overflowY: "" } as CSSStyleDeclaration,
      scrollHeight: 64,
    };
    expect(syncComposerTextareaSize(el)).toEqual({ height: 64, overflowing: false });
    expect(el.style.height).toBe("64px");
    expect(el.style.overflowY).toBe("hidden");

    el.scrollHeight = COMPOSER_TEXTAREA_MAX_HEIGHT + 40;
    expect(syncComposerTextareaSize(el)).toEqual({
      height: COMPOSER_TEXTAREA_MAX_HEIGHT,
      overflowing: true,
    });
    expect(el.style.height).toBe(`${COMPOSER_TEXTAREA_MAX_HEIGHT}px`);
    expect(el.style.overflowY).toBe("auto");
  });
});

describe("useSessionComposerDraft", () => {
  it("clears only sent drafts, preserves newer edits/attachments, and revokes sent image URLs", async () => {
    const revokeSpy = vi.spyOn(imageAttachment, "revokeImageDraft").mockImplementation(() => {});
    const processSpy = vi
      .spyOn(imageAttachment, "processImageFile")
      .mockResolvedValueOnce(makeImageDraft("img-1"))
      .mockResolvedValueOnce(makeImageDraft("img-2"));

    const params = makeParams();
    let state = renderHook(params);

    await state.addImageFiles([new File(["a"], "a.png", { type: "image/png" })]);
    state.addProjectFile("src/a.ts");
    state.setInput("send me");
    state.syncComposerTriggers("/help", 5);
    state = renderHook(params);
    expect(state.attachedImages.map((i) => i.id)).toEqual(["img-1"]);
    expect(state.attachedFiles.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(state.activeSlash).not.toBeNull();

    // User adds another image and file while send is in flight.
    await state.addImageFiles([new File(["b"], "b.png", { type: "image/png" })]);
    state.addProjectFile("src/b.ts");
    state = renderHook(params);

    // Clear only what was sent ("send me", img-1, src/a.ts).
    state.clearSentDraft("send me", new Set(["img-1"]), new Set([imageAttachment.fileDraftKey("src/a.ts")]));
    state = renderHook(params);

    expect(processSpy).toHaveBeenCalledTimes(2);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith(expect.objectContaining({ id: "img-1" }));
    expect(state.input).toBe("");
    expect(state.attachedImages.map((i) => i.id)).toEqual(["img-2"]);
    expect(state.attachedFiles.map((f) => f.path)).toEqual(["src/b.ts"]);
    expect(state.activeSlash).toBeNull();
    expect(state.activeMention).toBeNull();

    // If user typed something new before clearSentDraft runs, keep the new text.
    state.setInput("new draft");
    state = renderHook(params);
    state.clearSentDraft("older text", new Set(), new Set());
    state = renderHook(params);
    expect(state.input).toBe("new draft");
  });

  it("enforces image count/byte limits and revokes overflow drafts", async () => {
    const revokeSpy = vi.spyOn(imageAttachment, "revokeImageDraft").mockImplementation(() => {});
    const onError = vi.fn();
    let idx = 0;
    vi.spyOn(imageAttachment, "processImageFile").mockImplementation(async () => {
      idx += 1;
      return makeImageDraft(`img-${idx}`, 1024);
    });

    const params = makeParams({ onError });
    let state = renderHook(params);

    const files = Array.from(
      { length: imageAttachment.MAX_PROMPT_IMAGES + 1 },
      (_, i) => new File(["x"], `f${i}.png`, { type: "image/png" })
    );
    await state.addImageFiles(files);
    state = renderHook(params);

    expect(state.attachedImages).toHaveLength(imageAttachment.MAX_PROMPT_IMAGES);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: `img-${imageAttachment.MAX_PROMPT_IMAGES + 1}` })
    );
    expect(onError).toHaveBeenCalledWith(expect.stringContaining(`${imageAttachment.MAX_PROMPT_IMAGES}`));
  });

  it("resets attachments and triggers on sessionKey change while preserving input, and revokes on unmount", async () => {
    const revokeAllSpy = vi.spyOn(imageAttachment, "revokeImageDrafts").mockImplementation(() => {});
    vi.spyOn(imageAttachment, "processImageFile").mockResolvedValue(makeImageDraft("img-keep"));

    const params = makeParams({ sessionKey: "m1:agy:s1" });
    let state = renderHook(params);

    state.setInput("draft survives switch");
    state.setDragActive(true);
    state.addProjectFile("README.md");
    await state.addImageFiles([new File(["a"], "a.png", { type: "image/png" })]);
    state = renderHook(params);
    expect(state.attachedImages).toHaveLength(1);
    expect(state.attachedFiles).toHaveLength(1);

    // Switch sessionKey -> effect resets attachments/triggers & revokes, re-render observes state.
    renderHook({ ...params, sessionKey: "m1:agy:s2" });
    state = renderHook({ ...params, sessionKey: "m1:agy:s2" });
    expect(state.input).toBe("draft survives switch");
    expect(state.attachedImages).toHaveLength(0);
    expect(state.attachedFiles).toHaveLength(0);
    expect(state.dragActive).toBe(false);
    expect(revokeAllSpy).toHaveBeenCalledWith([expect.objectContaining({ id: "img-keep" })]);

    // Add another image then unmount -> revoked on unmount.
    await state.addImageFiles([new File(["b"], "b.png", { type: "image/png" })]);
    state = renderHook({ ...params, sessionKey: "m1:agy:s2" });
    revokeAllSpy.mockClear();
    unmountHarness();
    expect(revokeAllSpy).toHaveBeenCalledWith([expect.objectContaining({ id: "img-keep" })]);
  });

  it("consumes pendingExternalFile once per id and enforces MAX_PROMPT_FILES", () => {
    const onConsumeExternalFile = vi.fn();
    const onError = vi.fn();
    const ext = { id: 7, path: "web/src/App.tsx", startLine: 10, endLine: 20 };

    const params = makeParams({
      pendingExternalFile: ext,
      onConsumeExternalFile,
      onError,
    });
    let state = renderHook(params);
    state = renderHook(params);

    expect(onConsumeExternalFile).toHaveBeenCalledTimes(1);
    expect(state.attachedFiles).toHaveLength(1);
    expect(state.attachedFiles[0]).toMatchObject({
      path: "web/src/App.tsx",
      startLine: 10,
      endLine: 20,
    });

    for (let i = 0; i < imageAttachment.MAX_PROMPT_FILES; i += 1) {
      state.addProjectFile(`src/file-${i}.ts`);
    }
    state = renderHook(params);
    expect(state.attachedFiles).toHaveLength(imageAttachment.MAX_PROMPT_FILES);
    expect(onError).toHaveBeenCalled();
  });

  it("executes zero-arg control slash commands on execute mode and inserts on complete mode", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    const onExecuteControlSlashCommand = vi.fn().mockResolvedValue({ clearInput: true });
    const params = makeParams({ onExecuteControlSlashCommand });
    let state = renderHook(params);

    state.setInput("/pi");
    state.syncComposerTriggers("/pi", 3);
    state = renderHook(params);
    expect(state.activeSlash).not.toBeNull();

    const pinCmd = { name: "pin", description: "Pin session", kind: "control" as const };
    state.handleSelectSlash(pinCmd, "execute");
    await Promise.resolve();
    state = renderHook(params);

    expect(onExecuteControlSlashCommand).toHaveBeenCalledTimes(1);
    expect(onExecuteControlSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ name: "pin", args: "" })
    );
    expect(state.input).toBe("");
    expect(state.activeSlash).toBeNull();

    // Complete mode inserts the command instead of executing it immediately.
    onExecuteControlSlashCommand.mockClear();
    state.setInput("/pi");
    state.syncComposerTriggers("/pi", 3);
    state = renderHook(params);
    state.handleSelectSlash(pinCmd, "complete");
    state = renderHook(params);

    expect(onExecuteControlSlashCommand).not.toHaveBeenCalled();
    expect(state.input).toBe("/pin ");
  });

  it("intercepts control slash commands on submit only when enabled and without attachments", async () => {
    const onExecuteControlSlashCommand = vi.fn().mockResolvedValue({ clearInput: true });
    const params = makeParams({ onExecuteControlSlashCommand });
    let state = renderHook(params);

    state.setInput("/rename New Session Title");
    state.syncComposerTriggers("/rename", 7);
    state = renderHook(params);
    expect(state.isControlCommandInput).toBe(true);

    // With attachments, control slash interception is skipped.
    expect(await state.tryExecuteControlSlashCommand("/rename New Session Title", true)).toBe(
      false
    );
    expect(onExecuteControlSlashCommand).not.toHaveBeenCalled();

    // Without attachments, control slash command is intercepted and input cleared.
    expect(await state.tryExecuteControlSlashCommand("/rename New Session Title", false)).toBe(
      true
    );
    state = renderHook(params);
    expect(onExecuteControlSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ name: "rename", args: "New Session Title" })
    );
    expect(state.input).toBe("");
    expect(state.activeSlash).toBeNull();

    // Non-control slash command is not intercepted.
    onExecuteControlSlashCommand.mockClear();
    expect(await state.tryExecuteControlSlashCommand("/compact", false)).toBe(false);
    expect(onExecuteControlSlashCommand).not.toHaveBeenCalled();

    // Without onExecuteControlSlashCommand (e.g. custom send mode), interception is disabled.
    const customParams = makeParams({ onExecuteControlSlashCommand: undefined });
    state = renderHook(customParams);
    state.setInput("/rename Ignored");
    state = renderHook(customParams);
    expect(state.isControlCommandInput).toBe(false);
    expect(await state.tryExecuteControlSlashCommand("/rename Ignored", false)).toBe(false);
  });

  it("allows submitting control commands in readonly mode while still blocking when offline", () => {
    expect(
      canSubmitComposerDraft({
        hasSendableContent: true,
        sending: false,
        processingImages: false,
        queueActionsDisabled: true,
        isControlCommandInput: true,
        machineOffline: false,
        composerDisabled: false,
        hasPendingInteractions: false,
      })
    ).toBe(true);

    expect(
      canSubmitComposerDraft({
        hasSendableContent: true,
        sending: false,
        processingImages: false,
        queueActionsDisabled: true,
        isControlCommandInput: false,
        machineOffline: false,
        composerDisabled: false,
        hasPendingInteractions: false,
      })
    ).toBe(false);

    expect(
      canSubmitComposerDraft({
        hasSendableContent: true,
        sending: false,
        processingImages: false,
        queueActionsDisabled: true,
        isControlCommandInput: true,
        machineOffline: true,
        composerDisabled: false,
        hasPendingInteractions: false,
      })
    ).toBe(false);
  });
});
