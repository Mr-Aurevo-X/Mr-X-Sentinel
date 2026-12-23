import { defineConfig } from "vitest/config";

export default defineConfig({
  // Not their compiled copies in dist.
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
