import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionCreateProjectDir,
  type DirListResponse,
  type HydraClient,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  buildBreadcrumbs,
  DirectoryPicker,
  isFilesystemRootPath,
  isPathWithinAnyRoot,
  UnrestrictedRootWarningBanner,
  validateNewProjectName,
} from "./DirectoryPicker.js";

const stateHook = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<() => void>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const idx = stateHook.cursor++;
    if (idx >= stateHook.slots.length) {
      stateHook.slots.push(typeof init === "function" ? (init as () => unknown)() : init);
    }
    const setState = (next: unknown) => {
      stateHook.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(stateHook.slots[idx])
          : next;
    };
    return [stateHook.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => ({ current: init })) as unknown as typeof actual.useRef;
  const useCallback = ((fn: unknown) => fn) as unknown as typeof actual.useCallback;
  const useMemo = ((fn: () => unknown) => fn()) as unknown as typeof actual.useMemo;
  const useEffect = ((fn: () => void) => {
    stateHook.effects.push(fn);
  }) as unknown as typeof actual.useEffect;
  return {
    ...actual,
    default: { ...actual, useState, useRef, useCallback, useMemo, useEffect },
    useState,
    useRef,
    useCallback,
    useMemo,
    useEffect,
  };
});

function findDismissButton(
  node: React.ReactNode
): React.ReactElement<{ onClick?: () => void }> | undefined {
  let found: React.ReactElement<{ onClick?: () => void }> | undefined;
  const walk = (n: React.ReactNode) => {
    if (n === null || n === undefined || typeof n === "boolean" || found) return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (
      React.isValidElement<{
        children?: React.ReactNode;
        "aria-label"?: string;
        onClick?: () => void;
        onDismiss?: () => void;
      }>(n)
    ) {
      if (n.type === UnrestrictedRootWarningBanner && n.props.onDismiss) {
        walk(UnrestrictedRootWarningBanner({ onDismiss: n.props.onDismiss }));
        return;
      }
      if (n.type === "button" && n.props["aria-label"] === "Dismiss unrestricted root warning") {
        found = n;
        return;
      }
      walk(n.props.children);
    }
  };
  walk(node);
  return found;
}

describe("DirectoryPicker unrestricted_root_warning banner", () => {
  afterEach(() => {
    stateHook.slots = [];
    stateHook.cursor = 0;
    stateHook.effects = [];
  });

  it("UnrestrictedRootWarningBanner advises narrowing allowed_roots in ~/.hydra/config.yaml and invokes onDismiss", () => {
    const onDismiss = vi.fn();
    const html = renderToStaticMarkup(<UnrestrictedRootWarningBanner onDismiss={onDismiss} />);
    expect(html).toContain('data-testid="unrestricted-root-warning"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("allowed_roots");
    expect(html).toContain("~/.hydra/config.yaml");

    const tree = UnrestrictedRootWarningBanner({ onDismiss });
    const btn = findDismissButton(tree);
    expect(btn).toBeDefined();
    btn?.props.onClick?.();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("shows dismissible warning banner when list_dirs returns unrestricted_root_warning=true", async () => {
    const payload: DirListResponse = {
      current_path: "/Users/dev/code",
      parent_path: "/Users/dev",
      home_path: "/Users/dev",
      allowed_roots: ["/"],
      entries: [{ name: "hydra", path: "/Users/dev/code/hydra", is_git_repo: true }],
      unrestricted_root_warning: true,
    };
    const client = {
      rpc: vi.fn(async () => ({ type: "rpc_response", payload })),
    } as unknown as HydraClient;

    const props = {
      client,
      machineId: "m-1",
      selectedPath: "/Users/dev/code",
      recentPaths: [],
      onSelectPath: vi.fn(),
    };

    // Initial render registers mount effect that calls list_dirs
    stateHook.cursor = 0;
    DirectoryPicker(props);
    for (const eff of stateHook.effects.splice(0)) {
      eff();
    }
    await vi.waitFor(() => {
      expect(client.rpc).toHaveBeenCalledWith("m-1", "list_dirs", {
        path: "/Users/dev/code",
        show_hidden: false,
      });
    });

    // Re-render with updated state from list_dirs response
    stateHook.cursor = 0;
    const loadedTree = DirectoryPicker(props);
    const loadedHtml = renderToStaticMarkup(loadedTree);
    expect(loadedHtml).toContain('data-testid="unrestricted-root-warning"');
    expect(loadedHtml).toContain("~/.hydra/config.yaml");

    // Dismiss the banner and re-render
    const dismissBtn = findDismissButton(loadedTree);
    expect(dismissBtn).toBeDefined();
    dismissBtn?.props.onClick?.();

    stateHook.cursor = 0;
    const dismissedTree = DirectoryPicker(props);
    const dismissedHtml = renderToStaticMarkup(dismissedTree);
    expect(dismissedHtml).not.toContain('data-testid="unrestricted-root-warning"');
  });

  it("does not show warning banner when unrestricted_root_warning is false", async () => {
    const payload: DirListResponse = {
      current_path: "/Users/dev/code",
      parent_path: "/Users/dev",
      home_path: "/Users/dev",
      allowed_roots: ["/Users/dev/code"],
      entries: [],
      unrestricted_root_warning: false,
    };
    const client = {
      rpc: vi.fn(async () => ({ type: "rpc_response", payload })),
    } as unknown as HydraClient;

    const props = {
      client,
      machineId: "m-1",
      selectedPath: "/Users/dev/code",
      recentPaths: [],
      onSelectPath: vi.fn(),
    };

    stateHook.cursor = 0;
    DirectoryPicker(props);
    for (const eff of stateHook.effects.splice(0)) {
      eff();
    }
    await vi.waitFor(() => {
      expect(client.rpc).toHaveBeenCalledTimes(1);
    });

    stateHook.cursor = 0;
    const loadedHtml = renderToStaticMarkup(DirectoryPicker(props));
    expect(loadedHtml).not.toContain('data-testid="unrestricted-root-warning"');
  });

  it("renders Windows drive breadcrumbs without leading '/' and enables crumbs inside allowed_roots", async () => {
    expect(buildBreadcrumbs("C:\\Users\\alice\\codes\\proj")).toEqual([
      { label: "C:\\", path: "C:\\" },
      { label: "Users", path: "C:\\Users" },
      { label: "alice", path: "C:\\Users\\alice" },
      { label: "codes", path: "C:\\Users\\alice\\codes" },
      { label: "proj", path: "C:\\Users\\alice\\codes\\proj" },
    ]);
    expect(
      isPathWithinAnyRoot("c:\\users\\alice\\codes\\proj", ["C:\\Users\\alice\\codes"])
    ).toBe(true);
    expect(isPathWithinAnyRoot("C:\\Users\\alice", ["C:\\Users\\alice\\codes"])).toBe(false);

    const payload: DirListResponse = {
      current_path: "C:\\Users\\alice\\codes\\proj",
      parent_path: "C:\\Users\\alice\\codes",
      home_path: "C:\\Users\\alice",
      allowed_roots: ["C:\\Users\\alice\\codes"],
      entries: [{ name: "web", path: "C:\\Users\\alice\\codes\\proj\\web", is_git_repo: true }],
      unrestricted_root_warning: false,
    };
    const client = {
      rpc: vi.fn(async () => ({ type: "rpc_response", payload })),
    } as unknown as HydraClient;

    const props = {
      client,
      machineId: "m-win",
      selectedPath: "C:\\Users\\alice\\codes\\proj",
      recentPaths: ["C:\\Users\\alice\\codes\\other"],
      onSelectPath: vi.fn(),
    };

    stateHook.cursor = 0;
    DirectoryPicker(props);
    for (const eff of stateHook.effects.splice(0)) {
      eff();
    }
    await vi.waitFor(() => {
      expect(client.rpc).toHaveBeenCalledTimes(1);
    });

    stateHook.cursor = 0;
    const loadedHtml = renderToStaticMarkup(DirectoryPicker(props));
    expect(loadedHtml).toContain("C:\\");
    expect(loadedHtml).not.toContain("/C:\\");
    expect(loadedHtml).toContain("codes");
    expect(loadedHtml).toContain("proj");
    expect(loadedHtml).toContain("other");
  });
});

function findByTestId(
  node: React.ReactNode,
  testId: string
): React.ReactElement<Record<string, unknown>> | undefined {
  let found: React.ReactElement<Record<string, unknown>> | undefined;
  const walk = (n: React.ReactNode) => {
    if (n === null || n === undefined || typeof n === "boolean" || found) return;
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (React.isValidElement<Record<string, unknown>>(n)) {
      if (n.props["data-testid"] === testId) {
        found = n;
        return;
      }
      walk(n.props.children as React.ReactNode);
    }
  };
  walk(node);
  return found;
}

describe("DirectoryPicker inline + New Project", () => {
  afterEach(() => {
    stateHook.slots = [];
    stateHook.cursor = 0;
    stateHook.effects = [];
  });

  it("validates project folder names and filesystem root detection", () => {
    expect(isFilesystemRootPath("/")).toBe(true);
    expect(isFilesystemRootPath("C:\\")).toBe(true);
    expect(isFilesystemRootPath("D:/")).toBe(true);
    expect(isFilesystemRootPath("/Users/dev/codes")).toBe(false);

    expect(validateNewProjectName("")).toBe("empty");
    expect(validateNewProjectName("   ")).toBe("empty");
    expect(validateNewProjectName("my-app")).toBeNull();
    expect(validateNewProjectName("a/b")).toBe("invalid");
    expect(validateNewProjectName("a\\b")).toBe("invalid");
    expect(validateNewProjectName("..")).toBe("invalid");
    expect(validateNewProjectName(".git")).toBe("invalid");
    expect(validateNewProjectName(".hydra")).toBe("invalid");
    expect(validateNewProjectName("CON")).toBe("invalid");
  });

  it("disables + New Project at filesystem root or readonly mode and hides it when allowCreateProject=false", async () => {
    const rootPayload: DirListResponse = {
      current_path: "/",
      parent_path: "",
      home_path: "/Users/dev",
      allowed_roots: ["/"],
      entries: [],
      unrestricted_root_warning: true,
    };
    const client = {
      rpc: vi.fn(async () => ({ type: "rpc_response", payload: rootPayload })),
    } as unknown as HydraClient;
    const vault = { isUnlocked: () => true } as unknown as VaultKeyManager;

    const props = {
      client,
      machineId: "m-1",
      selectedPath: "/",
      recentPaths: [],
      vault,
      onSelectPath: vi.fn(),
    };

    stateHook.cursor = 0;
    DirectoryPicker(props);
    for (const eff of stateHook.effects.splice(0)) eff();
    await vi.waitFor(() => expect(client.rpc).toHaveBeenCalledTimes(1));

    stateHook.cursor = 0;
    const atRootHtml = renderToStaticMarkup(DirectoryPicker(props));
    expect(atRootHtml).toMatch(/data-testid="dir-picker-new-project-btn"[^>]*disabled=""/);

    stateHook.cursor = 0;
    const roHtml = renderToStaticMarkup(
      DirectoryPicker({ ...props, machineReadOnly: true })
    );
    expect(roHtml).toMatch(/data-testid="dir-picker-new-project-btn"[^>]*disabled=""/);

    stateHook.cursor = 0;
    const hiddenHtml = renderToStaticMarkup(
      DirectoryPicker({ ...props, allowCreateProject: false })
    );
    expect(hiddenHtml).not.toContain('data-testid="dir-picker-new-project-btn"');
  });

  it("creates a project directory with signed create_project_dir, selects it, surfaces git_init_error, and handles ERR_CONFLICT inline", async () => {
    const dirPayload: DirListResponse = {
      current_path: "/Users/dev/codes",
      parent_path: "/Users/dev",
      home_path: "/Users/dev",
      allowed_roots: ["/Users/dev/codes"],
      entries: [],
      unrestricted_root_warning: false,
    };
    let rpcMode: "conflict" | "ok_with_git_warn" = "conflict";
    const rpc = vi.fn(async (_m: string, action: string) => {
      if (action === "list_dirs") {
        return { type: "rpc_response", payload: dirPayload };
      }
      if (action === ActionCreateProjectDir) {
        if (rpcMode === "conflict") {
          return {
            type: "rpc_response",
            error: { code: "ERR_CONFLICT", message: "already exists" },
          };
        }
        return {
          type: "rpc_response",
          payload: {
            path: "/Users/dev/codes/fresh-app",
            name: "fresh-app",
            parent_path: "/Users/dev/codes",
            is_git_repo: false,
            git_init_error: "git executable not found",
          },
        };
      }
      return { type: "rpc_response", payload: {} };
    });
    const client = { rpc } as unknown as HydraClient;
    const vault = {
      isUnlocked: () => true,
      signWriteEnvelope: vi.fn(async (_m: string, _a: string, payload: unknown) => ({
        payload,
        signature: "sig",
      })),
    } as unknown as VaultKeyManager;
    const onSelectPath = vi.fn();
    const onClose = vi.fn();
    const onGitInitWarning = vi.fn();

    const props = {
      client,
      machineId: "m-1",
      selectedPath: "/Users/dev/codes",
      recentPaths: [],
      vault,
      onSelectPath,
      onClose,
      onGitInitWarning,
    };

    stateHook.cursor = 0;
    DirectoryPicker(props);
    for (const eff of stateHook.effects.splice(0)) eff();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));

    // Open inline form
    stateHook.cursor = 0;
    let tree = DirectoryPicker(props);
    const newBtn = findByTestId(tree, "dir-picker-new-project-btn")!;
    (newBtn.props.onClick as () => void)();

    stateHook.cursor = 0;
    tree = DirectoryPicker(props);
    const nameInput = findByTestId(tree, "dir-picker-new-project-name")!;
    (nameInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "fresh-app" },
    });
    const gitCheck = findByTestId(tree, "dir-picker-new-project-git")!;
    (gitCheck.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: true },
    });

    // 1. Submit -> ERR_CONFLICT displays inline error without losing user input
    stateHook.cursor = 0;
    tree = DirectoryPicker(props);
    const submitBtn = findByTestId(tree, "dir-picker-new-project-submit")!;
    (submitBtn.props.onClick as () => void)();
    await vi.waitFor(() =>
      expect(rpc).toHaveBeenCalledWith(
        "m-1",
        ActionCreateProjectDir,
        expect.objectContaining({
          payload: {
            parent_path: "/Users/dev/codes",
            name: "fresh-app",
            init_git: true,
          },
        })
      )
    );

    stateHook.cursor = 0;
    tree = DirectoryPicker(props);
    const errHtml = renderToStaticMarkup(tree);
    expect(errHtml).toContain('data-testid="dir-picker-new-project-error"');
    expect(errHtml).toContain("already exists");
    expect(findByTestId(tree, "dir-picker-new-project-name")!.props.value).toBe("fresh-app");

    // 2. Retry -> succeeds with non-blocking git_init_error warning and auto-selects path
    rpcMode = "ok_with_git_warn";
    const submitBtn2 = findByTestId(tree, "dir-picker-new-project-submit")!;
    (submitBtn2.props.onClick as () => void)();
    await vi.waitFor(() =>
      expect(onSelectPath).toHaveBeenCalledWith("/Users/dev/codes/fresh-app")
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onGitInitWarning).toHaveBeenCalledWith(
      expect.stringContaining("git executable not found")
    );
  });
});
