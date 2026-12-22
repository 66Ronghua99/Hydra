import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, "../internal/hub/webui/dist");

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
  plugins: [react(), tailwindcss(), preserveGitkeep(outDir)],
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
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Deduplicate KaTeX (imported by both katexLoader and mermaid) into a single shared chunk.
          if (id.includes("/node_modules/katex/") || id.includes("/node_modules/.pnpm/katex@")) {
            return "katex-vendor";
          }
          if (
            id.includes("/node_modules/react-markdown/") ||
            id.includes("/node_modules/remark-") ||
            id.includes("/node_modules/micromark") ||
            id.includes("/node_modules/mdast-") ||
            id.includes("/node_modules/hast-") ||
            id.includes("/node_modules/unified/")
          ) {
            return "markdown-vendor";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8080",
      "/ws": { target: "ws://127.0.0.1:8080", ws: true },
    },
  },
});
