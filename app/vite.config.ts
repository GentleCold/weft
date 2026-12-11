import { defineConfig } from "vite";
import solid from "@solidjs/vite-plugin";

// Port 1420 is the one `tauri dev` loads; see src-tauri/tauri.conf.json.
export default defineConfig({
  plugins: [solid()],
  base: "./",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "es2022" },
});
