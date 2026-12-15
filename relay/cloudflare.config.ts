import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.WEFT_WORKER || "weft-hub";

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-12-01",
    previewUrls: false,
    workersDev: true,
    entrypoint: "src/cloud.ts",
    env: {
      ROOMS: bindings.durableObject({ worker: name, exportName: "Room" }),
      HUB: bindings.durableObject({ worker: name, exportName: "CloudHub" }),
      WEFT_VERSION: bindings.text(process.env.WEFT_VERSION || "dev"),
    },
    exports: {
      Room: exports.durableObject({ storage: "sqlite" }),
      CloudHub: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
