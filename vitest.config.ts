import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "docs/reviews/NS-012-B01-R02-NEON-evidence/**",
    ],
  },
});
