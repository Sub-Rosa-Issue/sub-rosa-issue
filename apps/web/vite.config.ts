// Copyright (c) 2026 Sub Rosa contributors
import react from "@vitejs/plugin-react";
import inject from "@rollup/plugin-inject";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { productionConnectSrc } from "./src/lib/csp";

const require = createRequire(import.meta.url);
// Load `.env` files from this app even when Vite is invoked from the repo root.
const appRoot = fileURLToPath(new URL(".", import.meta.url));

/**
 * Source-map policy: every build mode is map-free by default, and
 * `WEB_BUILD_SOURCEMAP` opts into hidden maps for controlled debugging.
 * `serve` keeps maps enabled.
 */
export function resolveBuildSourcemap(
  command: "build" | "serve",
  _mode: string,
  env: Record<string, string | undefined> = process.env,
): boolean | "hidden" {
  if (command !== "build") return true;
  const value = env.WEB_BUILD_SOURCEMAP?.trim().toLowerCase();
  return value === "true" || value === "1" || value === "hidden" ? "hidden" : false;
}

export default defineConfig(({ command, mode }) => {
  const isProductionBuild = command === "build";
  const env = loadEnv(mode, appRoot, "");
  const plugins: Plugin[] = [
    react(),
    {
      ...inject({
        process: "process/browser",
        Buffer: ["buffer", "Buffer"],
      }),
      enforce: "post",
    },
  ];

  if (isProductionBuild) {
    const connectSrc = productionConnectSrc(env);
    plugins.push({
      name: "production-connect-src-csp",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          return {
            html,
            tags: [{
              tag: "meta",
              attrs: {
                "http-equiv": "Content-Security-Policy",
                content: `connect-src ${connectSrc};`,
              },
              injectTo: "head",
            }],
          };
        },
      },
    });
  }

  return {
    plugins,
    resolve: {
      alias: {
        buffer: require.resolve("buffer/"),
        crypto: require.resolve("crypto-browserify"),
        stream: require.resolve("stream-browserify"),
        events: require.resolve("events/"),
        // `@rollup/plugin-inject` rewrites `process` in every module it sees,
        // including the `@sub-rosa/logging` CJS entry. Resolve the polyfill from
        // the app so the import does not have to exist inside each workspace
        // package that mentions `process`.
        "process/browser": require.resolve("process/browser"),
        "node:crypto": require.resolve("crypto-browserify"),
        "node:buffer": require.resolve("buffer/"),
      },
    },
    define: {
      global: "globalThis",
      "process.env": "{}",
      "process.version": JSON.stringify("v22.0.0"),
    },
    optimizeDeps: {
      include: ["buffer", "crypto-browserify", "stream-browserify", "process/browser", "events"],
    },
    build: {
      sourcemap: resolveBuildSourcemap(command, mode),
    },
    server: {
      port: 5173,
      fs: {
        allow: ["..", "../..", "../../..", "../../../.."],
      },
    },
  };
});
