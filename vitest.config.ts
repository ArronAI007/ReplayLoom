import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@replayloom/core": pkg("core"),
      "@replayloom/contracts": pkg("contracts"),
      "@replayloom/policy": pkg("policy"),
      "@replayloom/artifact-store": pkg("artifact-store"),
      "@replayloom/evidence": pkg("evidence"),
      "@replayloom/sandbox": pkg("sandbox"),
      "@replayloom/agent-adapters": pkg("agent-adapters"),
      "@replayloom/verifiers": pkg("verifiers"),
      "@replayloom/task-runtime": pkg("task-runtime"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 45_000,
    hookTimeout: 45_000,
    fileParallelism: false,
  },
});
