import { bindings, defineConfig, exports } from "cf/config";

const name = process.env.WEFT_WORKER || "weft-hub";

const domain = process.env.WEFT_DOMAIN || "";
const prefix = process.env.WEFT_PREFIX || "";

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-12-01",
    previewUrls: false,
    workersDev: false,
    entrypoint: "src/cloud.ts",
    env: {
      ROOMS: bindings.durableObject({ worker: name, exportName: "Room" }),
      HUB: bindings.durableObject({ worker: name, exportName: "CloudHub" }),
      HUB_PREFIX: bindings.text(prefix),
      WEFT_DOMAIN: bindings.text(domain),
      WEFT_DEPLOYMENT: bindings.text(process.env.WEFT_DEPLOYMENT || "local"),
      WEFT_VERSION: bindings.text(process.env.WEFT_VERSION || "dev"),
    },
    exports: {
      Room: exports.durableObject({ storage: "sqlite" }),
      CloudHub: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
