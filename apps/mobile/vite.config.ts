import { ramulusWorkbenchBootPlugin } from "@ramulus/workbench-ui/vite-boot";
import { workbenchBuildLimit } from "@ramulus/workbench-ui/vite-build-limit";
import { ramulusAssetPerfPlugin, ramulusManualChunks } from "@ramulus/workbench-ui/vite-perf";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [workbenchBuildLimit(), ramulusAssetPerfPlugin(), react(), ramulusWorkbenchBootPlugin()],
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
