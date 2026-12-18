import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

// Use the installed plugin against a local stand-in for the native bridge.
async function device(t, platform, agent = "") {
  const sent = [], channels = [], selected = [];
  const vite = await createServer({
    configFile: false, envDir: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const bridge = {
    transformCallback: () => 1,
    async invoke(action, config) {
      if (action === "plugin:notification|create_channel") channels.push(config);
      if (action === "plugin:notification|register_listener") bridge.listener = config.handler;
    },
  };
  globalThis.window = {
    __TAURI_INTERNALS__: bridge,
    matchMedia: () => ({}),
    Notification: class {
      static permission = "granted";
      constructor(title, options) { sent.push(options); }
    },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform, userAgent: agent } });
  const api = await vite.ssrLoadModule("/src/lib/notify.ts");
  api.followNotifications((id) => selected.push(id));
  const send = (current = () => true) => api.notify({ tag: "ab123456", title: "Weft", body: "Ready" }, current);
  return { channels, sent, selected, bridge, send, test: api.testNotification };
}

for (const [name, platform, agent, sound] of [
  ["macOS", "MacIntel", "", "Purr"],
  ["Windows", "Win32", "", "Default"],
  ["iOS", "iPhone", "iPhone", "default"],
  ["Android", "Linux", "Android", undefined],
]) {
  test(name + " uses native notification sound and keeps test taps separate", async (t) => {
    const { sent, channels, send, bridge, selected, test } = await device(t, platform, agent);
    await Promise.all([send(), test()]);
    const normal = sent.find((n) => n.extra);
    const preview = sent.find((n) => !n.extra);
    assert.ok(normal.id > 0);
    assert.equal(preview.id, 0);
    assert.equal(normal.sound, sound);
    assert.equal(preview.sound, sound);
    if (name === "Android") {
      assert.equal(channels.length, 1);
      assert.equal(channels[0].importance, 3);
      assert.equal(channels[0].visibility, 0);
      assert.equal(channels[0].id, normal.channelId);
      assert.equal(normal.channelId, preview.channelId);
    } else assert.equal(channels.length, 0);
    bridge.listener.onmessage({ notification: preview });
    bridge.listener.onmessage({ notification: { id: normal.id } });
    assert.deepEqual(selected, ["ab123456"]);
    await send(() => false);
    window.Notification.permission = "denied";
    await send();
    assert.equal(sent.length, 2);
  });
}

test("Android rechecks the unread state after creating its notification channel", async (t) => {
  const { send, channels, sent } = await device(t, "Linux", "Android");
  await send(() => !channels.length);
  assert.equal(channels.length, 1);
  assert.equal(sent.length, 0);
});
