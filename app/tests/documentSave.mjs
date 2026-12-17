import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

for (const platform of ["Windows", "macOS", "Android", "iOS"]) {
  test(platform + " saves the displayed offline blob, handles cancellation and releases failed writes", async (t) => {
    const vite = await createServer({
      configFile: false, envDir: false,
      server: { middlewareMode: true, watch: null, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true },
      plugins: [{
        name: "native-picker",
        load(id) {
          if (id.endsWith("/lib/device.ts")) return "export const android = " + (platform === "Android");
        },
      }],
    });
    t.after(() => { delete globalThis.window; return vite.close(); });
    const { saveDocument, suggestedName } = await vite.ssrLoadModule("/src/lib/documentSave.ts");
    assert.equal(suggestedName("C:\\docs\\CON.txt "), "_CON.txt");
    assert.equal(suggestedName(".."), "document");
    assert.equal(suggestedName("../a:b?.jpg"), "a_b_.jpg");
    const long = suggestedName("图".repeat(130) + ".JPEG");
    assert.ok(long.endsWith(".JPEG") && Buffer.byteLength(long) <= 240);
    const bytes = Buffer.alloc(5900000, "sample");
    const file = new Blob([bytes]);
    let cursor = 0, current, cancelled = false, accepted = true, fail = false;
    globalThis.window = { __TAURI_INTERNALS__: {} };
    window.__TAURI_INTERNALS__.invoke = async (command, args, options) => {
      if (command === "document_append") {
        const key = options.headers["x-weft-id"];
        if (!cursor) current = key;
        assert.equal(key, current);
        assert.equal(Number(options.headers["x-weft-offset"]), cursor);
        if (fail && cursor) throw Error("disk full");
        const part = platform === "Android" ? Buffer.from(args.base64, "base64") : Buffer.from(args);
        assert.ok(part.length <= 512 << 10);
        assert.deepEqual(part, bytes.subarray(cursor, cursor + part.length));
        cursor += part.length;
      } else if (command === "document_save") {
        if (cursor) assert.equal(args.id, current);
        assert.equal(args.name, "照片.jpg");
        assert.equal(args.bytes, cursor);
        cursor = 0;
        return accepted;
      } else {
        assert.equal(command, "document_cancel");
        assert.equal(current, args.id);
        cancelled = true;
        cursor = 0;
      }
    };
    const save = async (blob) => {
      let progress = 0;
      const result = await saveDocument(blob, "dir/照片.jpg", (n) => {
        assert.ok(progress <= n && n <= 100);
        progress = n;
      });
      assert.equal(progress, 100);
      return result;
    };
    assert.equal(await save(file), true);
    accepted = false;
    assert.equal(await save(file), false);
    assert.equal(await save(new Blob()), false);
    accepted = fail = true;
    await assert.rejects(save(file), /disk full/);
    assert.ok(cancelled);
    fail = false;
    assert.equal(await save(file), true);
    await assert.rejects(save({ size: (20 << 20) + 1 }), /large/);
  });
}
