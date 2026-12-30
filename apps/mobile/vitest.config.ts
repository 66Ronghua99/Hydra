import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      expo: path.resolve(__dirname, "src/test/expoStub.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "modules/**/*.test.ts"],
  },
});
