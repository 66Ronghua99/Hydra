import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, "../internal/hub/webui/dist");
const pdfJsRoot = path.resolve(__dirname, "node_modules/pdfjs-dist");

function copyPdfJsAssets(targetDir: string): Plugin {
  const staticDirs = ["cmaps", "standard_fonts"] as const;
  return {
    name: "copy-pdfjs-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        for (const dirName of staticDirs) {
          const prefix = `/${dirName}/`;
          if (!reqPath.startsWith(prefix)) continue;
          const rel = reqPath.slice(prefix.length);
          if (!rel || rel.includes("..") || rel.includes("\\") || rel.includes("\0")) {
            res.statusCode = 400;
            res.end();
            return;
          }
          const srcBase = path.resolve(pdfJsRoot, dirName);
          const candidate = path.resolve(srcBase, rel);
          let isFile = false;
          try {
            isFile = fs.statSync(candidate).isFile();
          } catch {
            isFile = false;
          }
          if (!candidate.startsWith(srcBase + path.sep) || !isFile) {
            res.statusCode = 404;
            res.end();
            return;
          }
          if (candidate.endsWith(".bcmap")) {
            res.setHeader("Content-Type", "application/octet-stream");
          } else if (candidate.endsWith(".pfb") || candidate.endsWith(".ttf")) {
            res.setHeader("Content-Type", "application/octet-stream");
          }
          fs.createReadStream(candidate).pipe(res);
          return;
        }
        next();
      });
    },
    closeBundle() {
      fs.mkdirSync(targetDir, { recursive: true });
      for (const dirName of staticDirs) {
        const src = path.join(pdfJsRoot, dirName);
        if (!fs.existsSync(src)) continue;
        const dst = path.join(targetDir, dirName);
        fs.rmSync(dst, { recursive: true, force: true });
        fs.cpSync(src, dst, { recursive: true });
      }
    },
  };
}

function preserveGitkeep(targetDir: string): Plugin {
  return {
    name: "preserve-gitkeep",
    closeBundle() {
      fs.mkdirSync(targetDir, { recursive: true });
      const gitkeepPath = path.join(targetDir, ".gitkeep");
      if (!fs.existsSync(gitkeepPath)) {
        fs.writeFileSync(gitkeepPath, "");
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), copyPdfJsAssets(outDir), preserveGitkeep(outDir)],
  resolve: {
    alias: {
      "@hydra/protocol": path.resolve(__dirname, "../packages/protocol-ts/src/index.ts"),
      // Deduplicate KaTeX (mermaid depends on katex@0.16 while web uses katex@0.19).
      katex: path.resolve(__dirname, "node_modules/katex"),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8080",
      "/ws": { target: "ws://127.0.0.1:8080", ws: true },
    },
  },
});
