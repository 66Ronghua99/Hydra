import { describe, expect, it } from "vitest";
import {
  buildPathBreadcrumbs,
  isAbsolutePath,
  isPathWithinAnyRoot,
  isPathWithinRoot,
  normalizeDirPath,
  pathBaseName,
  pathParentDir,
  shortenHomePath,
  shortenPathTail,
} from "./pathUtils.js";

describe("cross-platform pathUtils (Unix & Windows)", () => {
  it("validates Unix and Windows local absolute paths while rejecting relative and UNC paths", () => {
    expect(isAbsolutePath("/Users/alice/projects")).toBe(true);
    expect(isAbsolutePath("/")).toBe(true);
    expect(isAbsolutePath("C:\\Users\\alice\\codes\\proj")).toBe(true);
    expect(isAbsolutePath("D:/work/Hydra")).toBe(true);
    expect(isAbsolutePath("c:\\")).toBe(true);

    expect(isAbsolutePath("")).toBe(false);
    expect(isAbsolutePath("relative/path")).toBe(false);
    expect(isAbsolutePath("C:relative")).toBe(false);
    expect(isAbsolutePath("\\\\server\\share\\proj")).toBe(false);
    expect(isAbsolutePath("//server/share/proj")).toBe(false);
    expect(isAbsolutePath("\\/server\\share")).toBe(false);
    expect(isAbsolutePath("\\??\\C:\\Windows")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\n")).toBe(false);
    // MF-2: Reject NTFS ADS, reserved DOS device names, and trailing dot/space Windows segments
    expect(isAbsolutePath("C:\\Users\\alice\\file.txt:stream")).toBe(false);
    expect(isAbsolutePath("C:\\foo::$DATA")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\\CON")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\\NUL.txt")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\\COM1")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\\CON .txt")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\\bad.")).toBe(false);
    expect(isAbsolutePath("C:\\Users\\alice\\bad \\sub")).toBe(false);
  });

  it("builds Windows breadcrumbs starting at drive root without prepending '/'", () => {
    expect(buildPathBreadcrumbs("C:\\Users\\alice\\codes\\proj")).toEqual([
      { label: "C:\\", path: "C:\\" },
      { label: "Users", path: "C:\\Users" },
      { label: "alice", path: "C:\\Users\\alice" },
      { label: "codes", path: "C:\\Users\\alice\\codes" },
      { label: "proj", path: "C:\\Users\\alice\\codes\\proj" },
    ]);
    expect(buildPathBreadcrumbs("D:/work/app/")).toEqual([
      { label: "D:\\", path: "D:\\" },
      { label: "work", path: "D:\\work" },
      { label: "app", path: "D:\\work\\app" },
    ]);
    expect(buildPathBreadcrumbs("/Users/alice/codes")).toEqual([
      { label: "/", path: "/" },
      { label: "Users", path: "/Users" },
      { label: "alice", path: "/Users/alice" },
      { label: "codes", path: "/Users/alice/codes" },
    ]);
  });

  it("checks root containment across Windows case/separators and Unix roots without prefix confusion", () => {
    expect(
      isPathWithinRoot("c:\\users\\alice\\codes\\proj", "C:\\Users\\alice\\codes")
    ).toBe(true);
    expect(
      isPathWithinRoot("C:/Users/alice/codes/proj", "C:\\Users\\alice\\codes\\")
    ).toBe(true);
    expect(
      isPathWithinRoot("C:\\Users\\alice\\codes-other", "C:\\Users\\alice\\codes")
    ).toBe(false);
    expect(isPathWithinRoot("D:\\Users\\alice", "C:\\")).toBe(false);
    expect(isPathWithinRoot("C:\\Users\\alice", "/")).toBe(false);
    expect(
      isPathWithinAnyRoot("C:\\Users\\alice\\codes\\proj", [
        "D:\\work",
        "C:\\Users\\alice\\codes",
      ])
    ).toBe(true);
    expect(isPathWithinAnyRoot("/Users/alice/codes", ["/"])).toBe(true);
    expect(isPathWithinAnyRoot("/Users/alice/codes-2", ["/Users/alice/codes"])).toBe(false);

    // MF-2: Fold `..` traversal escapes and reject ADS / UNC / control chars upfront
    expect(
      isPathWithinRoot("C:\\Users\\alice\\codes\\..\\secret", "C:\\Users\\alice\\codes")
    ).toBe(false);
    expect(
      isPathWithinRoot("/Users/alice/codes/../secret", "/Users/alice/codes")
    ).toBe(false);
    expect(
      isPathWithinRoot("C:\\Users\\alice\\codes\\sub\\..\\proj", "C:\\Users\\alice\\codes")
    ).toBe(true);
    expect(
      isPathWithinRoot("/Users/alice/codes/./sub/../proj", "/Users/alice/codes")
    ).toBe(true);
    expect(
      isPathWithinRoot("C:\\Users\\alice\\codes\\file.txt:stream", "C:\\Users\\alice\\codes")
    ).toBe(false);
    expect(
      isPathWithinRoot("\\\\server\\share\\proj", "\\\\server\\share")
    ).toBe(false);
    expect(
      isPathWithinRoot("/Users/alice/codes\n", "/Users/alice/codes")
    ).toBe(false);
  });

  it("extracts basenames, parent dirs, normalized paths, and shortened home/tail paths", () => {
    expect(pathBaseName("C:\\Users\\alice\\codes\\proj")).toBe("proj");
    expect(pathBaseName("C:\\Users\\alice\\codes\\proj\\")).toBe("proj");
    expect(pathBaseName("C:\\")).toBe("C:\\");
    expect(pathBaseName("/Users/alice/codes/proj/")).toBe("proj");
    expect(pathBaseName("/")).toBe("/");

    expect(pathParentDir("C:\\Users\\alice\\codes\\proj")).toBe("C:\\Users\\alice\\codes");
    expect(pathParentDir("C:\\Users")).toBe("C:\\");
    expect(pathParentDir("C:\\")).toBe("C:\\");
    expect(pathParentDir("/Users/alice")).toBe("/Users");
    expect(pathParentDir("/Users")).toBe("/");

    expect(normalizeDirPath("C:/Users/alice/proj/")).toBe("C:\\Users\\alice\\proj");
    expect(normalizeDirPath("C:\\Users\\alice\\codes\\..\\secret")).toBe("C:\\Users\\alice\\secret");
    expect(normalizeDirPath("C:\\..\\..\\foo")).toBe("C:\\foo");
    expect(normalizeDirPath("C:\\")).toBe("C:\\");
    expect(normalizeDirPath("/Users/alice/")).toBe("/Users/alice");
    expect(normalizeDirPath("/Users/alice/codes/../secret")).toBe("/Users/alice/secret");
    expect(normalizeDirPath("/../../../etc")).toBe("/etc");
    expect(buildPathBreadcrumbs("C:\\Users\\alice\\codes\\..\\proj")).toEqual([
      { label: "C:\\", path: "C:\\" },
      { label: "Users", path: "C:\\Users" },
      { label: "alice", path: "C:\\Users\\alice" },
      { label: "proj", path: "C:\\Users\\alice\\proj" },
    ]);

    expect(shortenHomePath("C:\\Users\\alice\\codes\\proj")).toBe("~\\codes\\proj");
    expect(shortenHomePath("C:\\Users\\alice")).toBe("~");
    expect(shortenHomePath("/Users/alice/codes/proj")).toBe("~/codes/proj");
    expect(shortenHomePath("/home/bob/work")).toBe("~/work");

    expect(shortenPathTail("C:\\Users\\alice\\codes\\proj")).toBe("…\\codes\\proj");
    expect(shortenPathTail("/Users/alice/codes/proj")).toBe("…/codes/proj");
  });
});
