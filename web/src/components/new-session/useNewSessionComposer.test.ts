import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranslateFn } from "../../i18n/index.js";
import * as imageAttachment from "../../utils/imageAttachment.js";
import {
  useNewSessionComposer,
  type UseNewSessionComposerParams,
} from "./useNewSessionComposer.js";

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{
    deps?: unknown[];
    fn?: () => void | (() => void);
    cleanup?: () => void;
  }>,
  effectCursor: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function" ? (next as (prev: unknown) => unknown)(prev) : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useRef = ((init: unknown) => {
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as { value: unknown; deps?: unknown[] } | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      const value = fn();
      hookState.slots[idx] = { value, deps };
      return value;
    }
    return prev.value;
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useCallback = ((fn: unknown) => fn) as unknown as typeof actual.useCallback;

  return {
    ...actual,
    useState,
    useRef,
    useMemo,
    useEffect,
    useCallback,
  };
});

function renderComposerHook(params: UseNewSessionComposerParams) {
  let result!: ReturnType<typeof useNewSessionComposer>;
  for (let pass = 0; pass < 8; pass++) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    result = useNewSessionComposer(params);
    for (const eff of hookState.effects) {
      if (eff.fn) {
        const fn = eff.fn;
        eff.fn = undefined;
        eff.cleanup?.();
        const cleanup = fn();
        if (typeof cleanup === "function") eff.cleanup = cleanup;
      }
    }
    if (!hookState.dirty) break;
  }
  return result;
}

function unmountComposerHook() {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.slots = [];
  hookState.cursor = 0;
  hookState.dirty = false;
  hookState.effects = [];
  hookState.effectCursor = 0;
}

const fakeT = ((key: string, params?: Record<string, string | number>) =>
  params ? `${key}:${JSON.stringify(params)}` : key) as unknown as TranslateFn;

afterEach(() => {
  unmountComposerHook();
  vi.restoreAllMocks();
});

describe("useNewSessionComposer", () => {
  it("deduplicates slash and @file trigger detection across change, click, and navigation keyUp", () => {
    const params: UseNewSessionComposerParams = {
      machineId: "m-1",
      projectPath: "/srv/repo",
      nativeSupported: true,
      supportsImages: true,
      supportsFiles: true,
      supportsSlashCommands: true,
      allowDollarSkill: true,
      t: fakeT,
      onError: vi.fn(),
    };

    let state = renderComposerHook(params);

    // Typing a slash command activates activeSlash and clears activeMention.
    state.handlePromptChange({
      target: { value: "/rev", selectionStart: 4 },
    } as unknown as React.ChangeEvent<HTMLTextAreaElement>);
    state = renderComposerHook(params);
    expect(state.activeSlash).toEqual(expect.objectContaining({ trigger: "/", query: "rev" }));
    expect(state.activeMention).toBeNull();

    // Clicking onto an @mention token switches to activeMention and clears activeSlash.
    state.handlePromptClick({
      currentTarget: { value: "check @src/app", selectionStart: 14 },
    } as unknown as React.MouseEvent<HTMLTextAreaElement>);
    state = renderComposerHook(params);
    expect(state.activeSlash).toBeNull();
    expect(state.activeMention).toEqual(expect.objectContaining({ query: "src/app" }));

    // Non-navigation keyUp does not alter activeMention.
    state.handlePromptKeyUp({
      key: "a",
      currentTarget: { value: "plain text", selectionStart: 5 },
    } as unknown as React.KeyboardEvent<HTMLTextAreaElement>);
    state = renderComposerHook(params);
    expect(state.activeMention).toEqual(expect.objectContaining({ query: "src/app" }));

    // ArrowLeft keyUp syncs triggers at the new caret position.
    state.handlePromptKeyUp({
      key: "ArrowLeft",
      currentTarget: { value: "plain text", selectionStart: 5 },
    } as unknown as React.KeyboardEvent<HTMLTextAreaElement>);
    state = renderComposerHook(params);
    expect(state.activeMention).toBeNull();
    expect(state.activeSlash).toBeNull();
  });

  it("enforces MAX_PROMPT_IMAGES and revokes object URLs on capability drop and unmount", async () => {
    let seq = 0;
    const processSpy = vi
      .spyOn(imageAttachment, "processImageFile")
      .mockImplementation(async (file) => ({
        id: `img-${++seq}`,
        name: file.name,
        mimeType: "image/png",
        dataBase64: "AA==",
        previewUrl: `blob:img-${seq}`,
        sizeBytes: 1024,
      }));
    const revokeOneSpy = vi
      .spyOn(imageAttachment, "revokeImageDraft")
      .mockImplementation(() => {});
    const revokeManySpy = vi
      .spyOn(imageAttachment, "revokeImageDrafts")
      .mockImplementation(() => {});

    const onError = vi.fn();
    const baseParams: UseNewSessionComposerParams = {
      machineId: "m-1",
      projectPath: "/srv/repo",
      nativeSupported: true,
      supportsImages: true,
      supportsFiles: true,
      supportsSlashCommands: false,
      allowDollarSkill: false,
      t: fakeT,
      onError,
    };

    let state = renderComposerHook(baseParams);
    const files = Array.from({ length: imageAttachment.MAX_PROMPT_IMAGES + 1 }, (_, i) => ({
      name: `pic-${i}.png`,
    })) as unknown as File[];

    await state.addImageFiles(files);
    state = renderComposerHook(baseParams);

    expect(processSpy).toHaveBeenCalledTimes(imageAttachment.MAX_PROMPT_IMAGES + 1);
    expect(state.attachedImages).toHaveLength(imageAttachment.MAX_PROMPT_IMAGES);
    expect(revokeOneSpy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      `newSession.errMaxImages:${JSON.stringify({ max: imageAttachment.MAX_PROMPT_IMAGES })}`
    );

    // Dropping supportsImages revokes and clears all attached images.
    state = renderComposerHook({ ...baseParams, supportsImages: false });
    expect(state.attachedImages).toHaveLength(0);
    expect(revokeManySpy).toHaveBeenCalledTimes(1);

    // Re-attach one image under supportsImages=true, then unmount -> revokes remaining draft.
    state = renderComposerHook(baseParams);
    await state.addImageFiles([{ name: "final.png" } as unknown as File]);
    state = renderComposerHook(baseParams);
    expect(state.attachedImages).toHaveLength(1);

    unmountComposerHook();
    expect(revokeManySpy).toHaveBeenCalledTimes(2);
  });

  it("clears attached files and popovers when machineId or projectPath changes", () => {
    const baseParams: UseNewSessionComposerParams = {
      machineId: "m-1",
      projectPath: "/srv/repo-a",
      nativeSupported: true,
      supportsImages: true,
      supportsFiles: true,
      supportsSlashCommands: true,
      allowDollarSkill: false,
      t: fakeT,
      onError: vi.fn(),
    };

    let state = renderComposerHook(baseParams);
    state.handleSelectMention({
      name: "index.ts",
      path: "src/index.ts",
      is_dir: false,
      size: 120,
    });
    state = renderComposerHook(baseParams);
    expect(state.attachedFiles).toHaveLength(1);
    expect(state.attachedFilePathSet.has("src/index.ts")).toBe(true);

    // Changing projectPath clears attached files.
    state = renderComposerHook({ ...baseParams, projectPath: "/srv/repo-b" });
    expect(state.attachedFiles).toHaveLength(0);
    expect(state.activeMention).toBeNull();
    expect(state.activeSlash).toBeNull();
  });
});
