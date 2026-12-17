import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("test/stubs/cloudflare-workers.ts", import.meta.url)) } },
  test: {
    exclude: ["**/node_modules/**", ".claude/**", ".archify/**"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text-summary", "text"],
      thresholds: { 100: true },
    },
  },
});
