import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default defineConfig((env) =>
  mergeConfig(
    typeof viteConfig === "function" ? viteConfig(env) : viteConfig,
    defineConfig({
      test: {
        environment: "jsdom",
        include: ["src/**/*.test.{ts,tsx}"],
        setupFiles: ["./src/test/setup.ts"],
        restoreMocks: true,
        clearMocks: true,
      },
    }),
  ),
);
