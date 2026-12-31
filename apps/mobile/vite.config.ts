import { ramulusWorkbenchBootPlugin } from "@ramulus/workbench-ui/vite-boot";
import { workbenchBuildLimit } from "@ramulus/workbench-ui/vite-build-limit";
import { ramulusAssetPerfPlugin, ramulusManualChunks } from "@ramulus/workbench-ui/vite-perf";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import {
  checkMobileCode,
  checkMobilePluginModules,
  mobilePluginBuild,
  mobilePluginPolicy,
  mobileWebCode,
  pluginPolicyFile,
} from "./scripts/plugin-distribution.ts";

// A parent Host can itself run Nightly. Only explicit build inputs may enable direct delivery.
const directApk = process.env.RAMULUS_DIRECT_APK === "1";
export default defineConfig({
  define: mobilePluginBuild(directApk),
  base: "./",
  plugins: [
    workbenchBuildLimit(),
    ramulusAssetPerfPlugin(),
    react(),
    ramulusWorkbenchBootPlugin(),
    {
      name: "ramulus-plugin-distribution",
      generateBundle: {
        order: "post",
        handler(_, bundle) {
          for (const output of Object.values(bundle)) {
            if (output.type === "chunk") {
              checkMobilePluginModules(output.modules, output.fileName);
              checkMobileCode(Buffer.from(output.code), output.fileName, directApk);
            } else if (mobileWebCode.test(output.fileName)) {
              checkMobileCode(Buffer.from(output.source), output.fileName, directApk);
            }
          }
          this.emitFile({
            type: "asset",
            fileName: pluginPolicyFile,
            source: JSON.stringify(mobilePluginPolicy(directApk)),
          });
        },
      },
    },
  ],
  resolve: { dedupe: ["react", "react-dom"] },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: ramulusManualChunks,
      },
    },
  },
});
