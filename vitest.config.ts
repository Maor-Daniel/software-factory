import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    // Many tests start git or a server. The default 5 seconds is too tight when the machine is busy, and a test that hangs still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
