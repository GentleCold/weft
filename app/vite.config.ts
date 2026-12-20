import { defineConfig, normalizePath, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";

const woff2Only: Plugin = {
  name: "woff2-only",
  enforce: "pre",
  transform(source, id) {
    if (!/[/\\]katex(?:\.min)?\.css$/.test(id)) return;
    return source.replace(/,\s*url\([^)]*KaTeX_[^)]*\.(woff|ttf)\)\s*format\([^)]+\)/g, "");
  },
};

const webNotices = "THIRD-PARTY-NOTICES.md";
const workerModules = new Map<string, string[]>();

// Vite's license collector sees workers as assets. Save their modules before that conversion.
function workerLicenses(): Plugin {
  return {
    name: "weft-worker-licenses",
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "chunk") workerModules.set(chunk.fileName, chunk.moduleIds);
      }
    },
  };
}

// Keep the full notices in the offline package, outside the startup JS.
const licenses: Plugin = {
  name: "weft-licenses",
  apply: "build",
  async buildStart() {
    const { root, env } = this.environment.config;
    const include = async (file: string, fileName: string) => {
      this.emitFile({ type: "asset", fileName, source: await this.fs.readFile(`${root}/../${file}`) });
    };
    await include("LICENSE", "WEFT-LICENSE.txt");
    if (env.VITE_NATIVE_NOTICES) await include("NATIVE-NOTICES.txt", "NATIVE-NOTICES.txt");
  },
  generateBundle: {
    order: "post",
    async handler(_, bundle) {
      const notices = bundle[webNotices];
      if (notices?.type !== "asset" || typeof notices.source !== "string") this.error(`Missing ${webNotices}`);

      // Only include worker chunks that survived tree shaking in the client.
      const packageRoot = (id: string) => normalizePath(id).match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0];
      const roots = new Set<string>();
      for (const [file, ids] of workerModules) {
        if (!bundle[file]) continue;
        for (const id of ids) {
          if (id.startsWith("\0")) continue;
          const root = packageRoot(id);
          if (root) roots.add(root);
        }
      }
      // LinkeDOM's single-file worker embeds its dependencies as source.
      // Resolve from each package to include nested versions as well.
      const bundled = new Set([...roots].filter(root => root.endsWith("/node_modules/linkedom")));
      for (const root of bundled) {
        const manifest = root + "/package.json";
        const { dependencies } = JSON.parse(await this.fs.readFile(manifest, { encoding: "utf8" }));
        for (const name of Object.keys(dependencies ?? {})) {
          const module = await this.resolve(name, manifest);
          const child = module && packageRoot(module.id);
          if (!child) this.error(`Missing bundled dependency ${name}`);
          bundled.add(child);
          roots.add(child);
        }
      }
      for (const root of [...roots].sort()) {
        const read = (file: string) => this.fs.readFile(`${root}/${file}`, { encoding: "utf8" });
        const { name, version, license } = JSON.parse(await read("package.json"));
        const heading = `## ${name} - ${version}${license ? ` (${license.trim()})` : ""}`;
        if (notices.source.includes(`\n${heading}\n`)) continue;
        const file = (await this.fs.readdir(root)).find((file) => /^(licen[cs]e|copying)/i.test(file));
        const text = file && (await read(file)).trim();
        if (!text) this.error(`Missing license for ${name} ${version}`);
        notices.source += `\n${heading}\n\n${text}\n`;
      }
    },
  },
};

// Port 1420 is the one `tauri dev` loads; see src-tauri/tauri.conf.json.
export default defineConfig({
  plugins: [solid(), woff2Only, licenses],
  base: "./",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  worker: { format: "es", plugins: () => [workerLicenses()] },
  build: { target: "es2022", license: { fileName: webNotices } },
});
