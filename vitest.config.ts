import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    // Many tests start git or a server. The default 5 seconds is too tight when the machine is busy, and a test that hangs still fails.
    // A machine where every program takes a quarter of a second to start (security software checking each one) needs more: FACTORY_TEST_TIMEOUT_MS=300000 npm test
    testTimeout: Number(process.env.FACTORY_TEST_TIMEOUT_MS) || 30_000,
    hookTimeout: Number(process.env.FACTORY_TEST_TIMEOUT_MS) || 30_000,
  },
});
