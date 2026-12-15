import { bindings, defineConfig, exports, triggers } from "cf/config";

const name = process.env.WEFT_WORKER || "weft-hub";

const domain = process.env.WEFT_DOMAIN || "";
const prefix = process.env.WEFT_PREFIX || "";
const staged = !!domain && process.env.WEFT_ALONGSIDE === "1";

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-12-01",
    previewUrls: false,
    workersDev: !domain,
    domains: domain && !staged ? [domain] : [],
    triggers: staged ? [triggers.fetch({ pattern: domain + "/" + prefix + "/*" })] : [],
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
