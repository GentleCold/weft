import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";

const woff2Only: Plugin = {
  name: "woff2-only",
  enforce: "pre",
  transform(source, id) {
    if (!/[/\\]katex(?:\.min)?\.css$/.test(id)) return;
    return source.replace(/,\s*url\([^)]*KaTeX_[^)]*\.(woff|ttf)\)\s*format\([^)]+\)/g, "");
  },
};

// Port 1420 is the one `tauri dev` loads; see src-tauri/tauri.conf.json.
export default defineConfig({
  plugins: [solid(), woff2Only],
  base: "./",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "es2022" },
});
