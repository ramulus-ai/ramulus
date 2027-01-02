import { ramulusWorkbenchBootPlugin } from "@ramulus/workbench-ui/vite-boot";
import { workbenchBuildLimit } from "@ramulus/workbench-ui/vite-build-limit";
import { ramulusAssetPerfPlugin, ramulusManualChunks } from "@ramulus/workbench-ui/vite-perf";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import {
  checkMobilePluginModules,
  createMobileCodeCheck,
  mobilePluginBuild,
  mobilePluginPolicy,
  mobileWebCode,
  pluginPolicyFile,
  remotePluginVersion,
} from "./scripts/plugin-distribution.ts";

// A parent Host can itself run Nightly. Only explicit build inputs may enable direct delivery.
const directApk = process.env.RAMULUS_DIRECT_APK === "1";
const nightlyVersion = remotePluginVersion(process.env);
export default defineConfig({
  define: mobilePluginBuild(directApk, nightlyVersion),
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
          const web = createMobileCodeCheck(directApk, "web", nightlyVersion);
          for (const output of Object.values(bundle)) {
            if (output.type === "chunk") {
              checkMobilePluginModules(output.modules, output.fileName);
              web.scan(Buffer.from(output.code), output.fileName);
            } else if (mobileWebCode.test(output.fileName)) {
              web.scan(Buffer.from(output.source), output.fileName);
            }
          }
          web.finish();
          this.emitFile({
            type: "asset",
            fileName: pluginPolicyFile,
            source: JSON.stringify(mobilePluginPolicy(directApk, nightlyVersion)),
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
