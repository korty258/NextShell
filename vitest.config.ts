import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/target/**",
      // These suites use node:test and run separately from Vitest.
      "scripts/vm/**/*.test.mjs",
      "docs/reviews/NS-012-B01-R02-NEON-evidence/**",
    ],
  },
});
