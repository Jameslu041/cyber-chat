import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@cyber-chat/protocol": path.resolve(__dirname, "packages/protocol/src/index.ts"),
      "@cyber-chat/core": path.resolve(__dirname, "packages/core/src/index.ts"),
    },
  },
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 20_000,
  },
});
