import { describe, expect, it } from "vitest";
import {
  classifyFileRefKind,
  extractMessageFileReferences,
  isAbsoluteFilePath,
  isExternalFilePath,
  isHomeRelativeFilePath,
  isLikelySensitiveFilePath,
  parseInlineCodeFileLink,
  parseProjectFileLink,
} from "./index.js";

describe("isAbsoluteFilePath", () => {
  it("recognizes Unix and Windows drive absolute paths and rejects relative or protocol-relative paths", () => {
    expect(isAbsoluteFilePath("/Users/cory/demo/report.pdf")).toBe(true);
    expect(isAbsoluteFilePath("C:\\work\\hydra\\README.md")).toBe(true);
    expect(isAbsoluteFilePath("C:/work/hydra/README.md")).toBe(true);
    expect(isAbsoluteFilePath("d:\\a\\b.txt")).toBe(true);

    expect(isAbsoluteFilePath("src/App.tsx")).toBe(false);
    expect(isAbsoluteFilePath("./docs/spec.md")).toBe(false);
    expect(isAbsoluteFilePath("README.md")).toBe(false);
    expect(isAbsoluteFilePath("//example.com/a.md")).toBe(false);
    expect(isAbsoluteFilePath("")).toBe(false);
  });
});

describe("isLikelySensitiveFilePath", () => {
  it("blocks .env, keys, certs, ssh identities, credentials, rc files, and sqlite DBs", () => {
    const blocked = [
      ".env",
      ".env.local",
      "config/.env.production",
      "certs/server.key",
      "/etc/ssl/private/cert.pem",
      "keystore.p12",
      "bundle.pfx",
      "store.jks",
      "vault.kdbx",
      "id_rsa",
      "/Users/cory/.ssh/id_rsa.pub",
      "id_ed25519",
      "id_ecdsa",
      "authorized_keys",
      "known_hosts",
      "machine.key",
      "credentials.json",
      "secrets.yaml",
      "secrets.yml",
      ".npmrc",
      ".netrc",
      ".pypirc",
      "data/state.db",
      "data/app.sqlite",
      "data/app.sqlite3",
      "certs/server.key:12",
      ".env#L1-L5",
    ];
    for (const p of blocked) {
      expect(isLikelySensitiveFilePath(p), `expected sensitive for ${p}`).toBe(true);
    }

    const safe = [
      "src/App.tsx",
      "docs/spec.md",
      "/Users/cory/demo/report.pdf",
      "package.json",
      "config/settings.yaml",
      "README.md",
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.dist",
      ".env.schema",
      "deploy/.env.example",
    ];
    for (const p of safe) {
      expect(isLikelySensitiveFilePath(p), `expected safe for ${p}`).toBe(false);
    }
  });
});

describe("classifyFileRefKind", () => {
  it("classifies pdf, safe raster images (excluding .svg), markdown, code, and text", () => {
    expect(classifyFileRefKind("/Users/cory/demo/report.pdf")).toBe("pdf");
    for (const ext of [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif"]) {
      expect(classifyFileRefKind(`assets/pic${ext}`), `ext ${ext}`).toBe("image");
    }
    // Strictly exclude .svg from image to match backend 8-MIME safe media allowlist.
    expect(classifyFileRefKind("assets/diagram.svg")).not.toBe("image");
    expect(classifyFileRefKind("assets/diagram.svg")).toBe("text");

    for (const ext of [".mp4", ".m4v", ".webm", ".mov"]) {
      expect(classifyFileRefKind(`renders/final${ext}`), `video ext ${ext}`).toBe("video");
      expect(parseInlineCodeFileLink(`final${ext}`, "/proj")).toEqual({ path: `final${ext}` });
    }
    expect(classifyFileRefKind("renders/raw.mkv")).not.toBe("video");

    expect(classifyFileRefKind("docs/spec.md")).toBe("markdown");
    expect(classifyFileRefKind("docs/guide.mdx")).toBe("markdown");

    expect(classifyFileRefKind("src/App.tsx")).toBe("code");
    expect(classifyFileRefKind("internal/agent/main.go")).toBe("code");
    expect(classifyFileRefKind("docker/Dockerfile")).toBe("code");
    expect(classifyFileRefKind("Makefile")).toBe("code");

    expect(classifyFileRefKind("notes.txt")).toBe("text");
    expect(classifyFileRefKind("package.json")).toBe("text");
    expect(classifyFileRefKind("config.yaml")).toBe("text");
    expect(classifyFileRefKind("LICENSE")).toBe("text");
  });
});

describe("parseProjectFileLink (Windows & traversal enhancements)", () => {
  it("supports Windows drive paths, file:///C:/ URLs, line ranges, and case-insensitive prefix stripping", () => {
    expect(parseProjectFileLink("C:\\work\\hydra\\README.md", "")).toEqual({
      path: "C:\\work\\hydra\\README.md",
      isExternal: true,
    });
    expect(parseProjectFileLink("C:/work/hydra/spec.md:12-20", "")).toEqual({
      path: "C:/work/hydra/spec.md",
      startLine: 12,
      endLine: 20,
      isExternal: true,
    });
    expect(
      parseProjectFileLink("file:///C:/work/hydra/docs/spec.md#L10-L20", "c:\\work\\hydra")
    ).toEqual({
      path: "docs/spec.md",
      startLine: 10,
      endLine: 20,
    });
    expect(
      parseProjectFileLink("file:///C:/work/a.pdf", "")
    ).toEqual({
      path: "C:/work/a.pdf",
      isExternal: true,
    });
    expect(
      parseProjectFileLink("C:\\WORK\\Hydra\\src\\main.go:42", "C:/work/hydra")
    ).toEqual({
      path: "src/main.go",
      startLine: 42,
      endLine: 42,
    });
  });

  it("recognizes ~/... home-relative paths as external home paths in markdown links and inline code", () => {
    expect(isHomeRelativeFilePath("~/.gemini/plan.md")).toBe(true);
    expect(isHomeRelativeFilePath("~\\notes\\todo.md")).toBe(true);
    expect(isHomeRelativeFilePath("~/")).toBe(false);
    expect(isHomeRelativeFilePath("~user/file.md")).toBe(false);
    expect(isExternalFilePath("~/.gemini/plan.md")).toBe(true);
    expect(isExternalFilePath("/Users/cory/report.pdf")).toBe(true);
    expect(isExternalFilePath("src/App.tsx")).toBe(false);

    expect(
      parseProjectFileLink("~/.gemini/antigravity/plan.md#L10-L25", "/Users/cory/codes/Hydra")
    ).toEqual({
      path: "~/.gemini/antigravity/plan.md",
      startLine: 10,
      endLine: 25,
      isHomeRelative: true,
      isExternal: true,
    });

    expect(
      parseInlineCodeFileLink("~/.gemini/plan.md:42", "/Users/cory/codes/Hydra")
    ).toEqual({
      path: "~/.gemini/plan.md",
      startLine: 42,
      endLine: 42,
      isHomeRelative: true,
      isExternal: true,
    });

    expect(
      parseInlineCodeFileLink("~/docs/spec.md", "", { allowRelative: false })
    ).toEqual({
      path: "~/docs/spec.md",
      isHomeRelative: true,
      isExternal: true,
    });

    // Traversal inside ~/... is still rejected
    expect(parseProjectFileLink("~/../etc/passwd", "/Users/cory/codes/Hydra")).toBeNull();
    expect(parseInlineCodeFileLink("~/../etc/passwd", "/Users/cory/codes/Hydra")).toBeNull();
  });

  it("rejects path traversal segments (raw or percent-encoded) and control characters", () => {
    const unsafe = [
      "../../etc/passwd",
      "src/../../../etc/passwd",
      "file:///Users/cory/../../etc/passwd",
      "file://evil.com/share/a.pdf",
      "docs/%2e%2e/secret.txt",
      "C:\\work\\..\\secret.txt",
      "docs/bad\x00file.md",
      "docs/bad%00file.md",
    ];
    for (const href of unsafe) {
      expect(parseProjectFileLink(href, "/Users/cory/proj"), `expected null for ${href}`).toBeNull();
    }
  });
});

describe("parseInlineCodeFileLink", () => {
  const proj = "/Users/cory/codes/Hydra";

  it("matches positive cases: relative paths + lines, absolute PDF/images, Windows paths, and well-known root files", () => {
    expect(parseInlineCodeFileLink("src/App.tsx:42-60", proj)).toEqual({
      path: "src/App.tsx",
      startLine: 42,
      endLine: 60,
    });
    expect(parseInlineCodeFileLink("./docs/spec.md#L10", proj)).toEqual({
      path: "docs/spec.md",
      startLine: 10,
      endLine: 10,
    });
    expect(parseInlineCodeFileLink("/Users/cory/demo/report.pdf", proj)).toEqual({
      path: "/Users/cory/demo/report.pdf",
      isExternal: true,
    });
    expect(parseInlineCodeFileLink("/Users/cory/codes/Hydra/docs/plan.md#L5-L12", proj)).toEqual({
      path: "docs/plan.md",
      startLine: 5,
      endLine: 12,
    });
    expect(parseInlineCodeFileLink("C:\\work\\hydra\\README.md", "")).toEqual({
      path: "C:\\work\\hydra\\README.md",
      isExternal: true,
    });
    expect(parseInlineCodeFileLink("file:///C:/work/a.pdf", "")).toEqual({
      path: "C:/work/a.pdf",
      isExternal: true,
    });
    expect(parseInlineCodeFileLink("docker/Dockerfile", proj)).toEqual({
      path: "docker/Dockerfile",
    });

    // Well-known root files and high-confidence standalone filenames (including allowed multi-dot suffixes)
    for (const f of [
      "README.md",
      "package.json",
      "go.mod",
      "AGENTS.md",
      "Cargo.toml",
      "report.pdf",
      "App.test.tsx",
      "types.d.ts",
      "vite.config.ts",
      "Button.module.css",
      "Card.stories.tsx",
      "设计文档.md",
    ]) {
      expect(parseInlineCodeFileLink(f, proj), `expected match for ${f}`).toEqual({
        path: f,
      });
    }
  });

  it("respects allowRelative: false for workrooms without mounted workspaces", () => {
    expect(parseInlineCodeFileLink("README.md", "", { allowRelative: false })).toBeNull();
    expect(parseInlineCodeFileLink("src/App.tsx:42", "", { allowRelative: false })).toBeNull();
    expect(
      parseInlineCodeFileLink("/Users/cory/demo/report.pdf", "", { allowRelative: false })
    ).toEqual({ path: "/Users/cory/demo/report.pdf", isExternal: true });
    expect(
      parseInlineCodeFileLink("C:\\work\\hydra\\README.md", "", { allowRelative: false })
    ).toEqual({ path: "C:\\work\\hydra\\README.md", isExternal: true });
  });

  it("rejects CLI commands, API routes, single-segment root paths, versions, domains, code symbols, and sensitive files", () => {
    const negatives = [
      // CLI commands
      "go test ./...",
      "git status -sb",
      "pnpm --dir web test",
      "npm run build",
      // API routes & root-level paths
      "/api/machines/rpc",
      "/v1/coworker/send",
      "/ws/client",
      "/etc/hosts",
      "/a.txt",
      "C:\\a.txt",
      "C:/a.txt",
      // Code symbols, versions, domains, flags, mentions
      "m.roster.Create",
      "v1.2.3",
      "0.1.0",
      "hydra.locale",
      "cli_policies.agy",
      "task.updated",
      "dev.code",
      "example.com",
      "foo.bar()",
      "pkg.sub.go",
      "@swarm",
      "--json",
      "https://example.com/report.pdf",
      "mailto:owner@example.com",
      // Invalid line numbers / fragments
      "src/App.tsx:0",
      "src/App.tsx#L0",
      "src/App.tsx:60-42",
      "docs/spec.md#section-1",
      // Sensitive files & traversal (raw and percent-encoded)
      ".env",
      ".env.local",
      "certs/server.key",
      "../../etc/passwd",
      "docs/%2e%2e/secret.txt",
      "docs/%2e%2e/%2e%2e/etc/passwd.txt",
      "docs/bad%00file.txt",
      "docs/%2eenv.local",
      "id_rsa",
      "data/state.db",
    ];
    for (const input of negatives) {
      expect(
        parseInlineCodeFileLink(input, proj),
        `expected null for ${input}`
      ).toBeNull();
    }

    // Legitimate filename with literal '%' still parses normally.
    expect(parseInlineCodeFileLink("docs/100%_report.md", proj)).toEqual({
      path: "docs/100%_report.md",
    });
  });
});

describe("extractMessageFileReferences", () => {
  const proj = "/Users/cory/codes/Hydra";

  it("strips fenced code blocks (backticks and tildes) so fake paths in examples are ignored", () => {
    const md = [
      "Here is an example:",
      "```ts",
      'const p = "/Users/cory/fake.pdf";',
      "// see `src/Fake.tsx:10` and [fake](docs/fake.md)",
      "```",
      "~~~bash",
      "cat /Users/cory/also-fake.png",
      "~~~",
      "No real file refs here.",
    ].join("\n");
    expect(extractMessageFileReferences(md, proj)).toEqual([]);
  });

  it("extracts explicit Markdown links, inline code, and bare paths in document order with Chinese punctuation stripping", () => {
    const md = [
      "请查看 [设计稿](docs/design.md#L15) 和 `src/App.tsx:42-60`，",
      "截图在 /Users/cory/img/arch.png。还有 C:\\work\\hydra\\report.pdf！",
      "忽略外部链接 https://example.com/docs/ignored.md 和命令 `go test ./...`。",
      "忽略敏感文件 `.env`、`certs/server.key`、`docs/%2eenv.local` 和 [secret](.env.local)。",
      "忽略编码穿越 `docs/%2e%2e/secret.txt`、docs/%2e%2e/%2e%2e/etc/passwd.txt 和 `docs/bad%00file.txt`。",
    ].join("\n");

    const refs = extractMessageFileReferences(md, proj);
    expect(refs).toEqual([
      {
        link: { path: "docs/design.md", startLine: 15, endLine: 15 },
        displayName: "design.md",
        dirHint: "docs",
        mediaKind: "markdown",
        isAbsolute: false,
      },
      {
        link: { path: "src/App.tsx", startLine: 42, endLine: 60 },
        displayName: "App.tsx",
        dirHint: "src",
        mediaKind: "code",
        isAbsolute: false,
      },
      {
        link: { path: "/Users/cory/img/arch.png", isExternal: true },
        displayName: "arch.png",
        dirHint: ".../cory/img",
        mediaKind: "image",
        isAbsolute: true,
        isExternal: true,
      },
      {
        link: { path: "C:\\work\\hydra\\report.pdf", isExternal: true },
        displayName: "report.pdf",
        dirHint: "C:/work/hydra",
        mediaKind: "pdf",
        isAbsolute: true,
        isExternal: true,
      },
    ]);

    // Home-relative ~/... references are extracted with isHomeRelative + isExternal flags.
    const homeMd = "请看 [计划](~/.gemini/antigravity/plan.md#L5) 和 `~/notes/todo.md`。";
    expect(extractMessageFileReferences(homeMd, proj)).toEqual([
      {
        link: {
          path: "~/.gemini/antigravity/plan.md",
          startLine: 5,
          endLine: 5,
          isHomeRelative: true,
          isExternal: true,
        },
        displayName: "plan.md",
        dirHint: "~/.gemini/antigravity",
        mediaKind: "markdown",
        isAbsolute: false,
        isHomeRelative: true,
        isExternal: true,
      },
      {
        link: {
          path: "~/notes/todo.md",
          isHomeRelative: true,
          isExternal: true,
        },
        displayName: "todo.md",
        dirHint: "~/notes",
        mediaKind: "markdown",
        isAbsolute: false,
        isHomeRelative: true,
        isExternal: true,
      },
    ]);
  });

  it("deduplicates preserving first-appearance order and upgrades line numbers when later occurrence has lines", () => {
    const md = [
      "First mention `README.md`, then `src/App.tsx`, then `docs/spec.md`.",
      "Later mention `src/App.tsx:100-120` and `./README.md#L8`.",
    ].join("\n");

    const refs = extractMessageFileReferences(md, proj);
    expect(refs.map((r) => r.link)).toEqual([
      { path: "README.md", startLine: 8, endLine: 8 },
      { path: "src/App.tsx", startLine: 100, endLine: 120 },
      { path: "docs/spec.md" },
    ]);
    expect(refs[0].dirHint).toBe("");

    // Deduplicates Windows slash/case variants and strips adjacent Chinese text cleanly.
    const winMd =
      "详见C:\\work\\hydra\\spec.md，行号见 [spec](file:///c:/work/hydra/spec.md#L12-L20) 与请看/Users/cory/demo/report.pdf。";
    const winRefs = extractMessageFileReferences(winMd, "");
    expect(winRefs.map((r) => r.link)).toEqual([
      { path: "c:/work/hydra/spec.md", startLine: 12, endLine: 20, isExternal: true },
      { path: "/Users/cory/demo/report.pdf", isExternal: true },
    ]);
  });

  it("respects allowRelative: false by dropping relative links/inline/bare paths and keeping only external paths", () => {
    const md =
      "Check [readme](README.md), `src/App.tsx:10`, ./docs/a.md, ~/.gemini/plan.md, and /Users/cory/demo/report.pdf.";
    const refs = extractMessageFileReferences(md, "", { allowRelative: false });
    expect(refs).toEqual([
      {
        link: { path: "~/.gemini/plan.md", isHomeRelative: true, isExternal: true },
        displayName: "plan.md",
        dirHint: "~/.gemini",
        mediaKind: "markdown",
        isAbsolute: false,
        isHomeRelative: true,
        isExternal: true,
      },
      {
        link: { path: "/Users/cory/demo/report.pdf", isExternal: true },
        displayName: "report.pdf",
        dirHint: ".../cory/demo",
        mediaKind: "pdf",
        isAbsolute: true,
        isExternal: true,
      },
    ]);
  });

  it("enforces fast-path early exit, maxRefs cap (default 32), and 64 KiB scan bound", () => {
    // Fast-path early exit on prose without '/', '\', '.', or ']('.
    expect(extractMessageFileReferences("纯文本讨论没有任何路径或链接", proj)).toEqual([]);

    // Default maxRefs=32 cap on a message mentioning 50 distinct files.
    const manyFiles = Array.from({ length: 50 }, (_, i) => `src/file_${i}.ts`).join(" ");
    const capped = extractMessageFileReferences(manyFiles, proj);
    expect(capped).toHaveLength(32);
    expect(capped[0].displayName).toBe("file_0.ts");
    expect(capped[31].displayName).toBe("file_31.ts");

    // Custom maxRefs override.
    expect(extractMessageFileReferences(manyFiles, proj, { maxRefs: 5 })).toHaveLength(5);

    // Bounded scan: path appended past 64 KiB log dump does not trigger full-log scan.
    const hugeLog = "log line without paths\n".repeat(3500) + "\nsrc/after_cap.ts\n";
    expect(hugeLog.length).toBeGreaterThan(64 * 1024);
    expect(extractMessageFileReferences(hugeLog, proj)).toEqual([]);
  });

  it("stays strictly linear (anti-ReDoS) across 200 long messages and 100 KB adversarial inputs", () => {
    const realisticMsg = [
      "### PR Summary",
      "Updated `packages/protocol-ts/src/markdownLinks.ts:120-160` and [spec](docs/design.md#L15).",
      "Screenshot at /Users/cory/demo/screenshot.png，PDF report at C:\\work\\hydra\\report.pdf。",
      "```ts",
      'const fake = "/Users/cory/fake.pdf";',
      "```",
      "Verified `go test ./...` and https://example.com/docs/ignored.md (v1.2.3, m.roster.Create).",
    ].join("\n");

    const adversarialInputs = [
      "/".repeat(100_000),
      "/a".repeat(50_000),
      "a".repeat(100_000),
      "[".repeat(100_000),
      "`".repeat(100_000),
      "`a``b".repeat(20_000),
      "foo/bar/".repeat(15_000),
      "src/a.ts:".repeat(12_000),
      "[](a ".repeat(12_800),
      "[](<".repeat(16_000),
    ];

    // Warm up JIT once before measuring so shared CI runner cold-compile noise does not flake.
    expect(extractMessageFileReferences(realisticMsg, proj)).toHaveLength(4);

    let totalRealisticRefs = 0;
    const start = performance.now();
    for (let i = 0; i < 200; i++) {
      totalRealisticRefs += extractMessageFileReferences(realisticMsg, proj).length;
    }
    for (const bad of adversarialInputs) {
      if (!Array.isArray(extractMessageFileReferences(bad, proj))) {
        throw new Error("expected array result");
      }
    }
    const elapsedMs = performance.now() - start;
    expect(totalRealisticRefs).toBe(800);
    // Linear O(n) completes in ~10-40ms locally and ~40-80ms on shared 2-vCPU CI runners;
    // any O(n^2) regression on these 64-100KB payloads exceeds 500ms-2000ms.
    expect(elapsedMs).toBeLessThan(250);
  });
});
