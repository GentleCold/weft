import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const solid = new URL("solid.js", import.meta.resolve("solid-js"));
const { flush } = await import(solid);
const vite = await createServer({
  configFile: false, envDir: false,
  server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { "solid-js": fileURLToPath(solid) } },
  plugins: [{
    name: "offline-client",
    load(id) {
      if (id.endsWith("/lib/device.ts")) return "export const inTauri = true";
      if (id.endsWith("/state/hub.ts")) return `
        import { createSignal } from "solid-js";
        const [read, write] = createSignal(null);
        export const hub = { machines: [], get release() { return read() }, set release(value) { write(value) } };
      `;
    },
  }],
});
after(() => { delete globalThis.window; delete globalThis.document; return vite.close(); });

const bridge = { invoke: async (cmd) => { assert.equal(cmd, "plugin:app|version"); return "0.1.9"; } };
globalThis.window = { __TAURI_INTERNALS__: bridge };
globalThis.document = { body: { inert: false } };
const { clientVersion, install } = await vite.ssrLoadModule("/src/lib/update.ts");
const { checkClient, appUpdate, behind } = await vite.ssrLoadModule("/src/state/update.ts");
const { hub } = await vite.ssrLoadModule("/src/state/hub.ts");

test("a direct check works before pairing, skips versions and leaves server upgrades alone", async () => {
  assert.equal(await clientVersion, "0.1.9");
  let latest = "0.1.8";
  let pinned = "", requested = [], unavailable = [], invalid = [];
  bridge.invoke = async (cmd, { announced }) => {
    assert.equal(cmd, "check_app_update");
    requested = announced;
    if (latest === "") throw Error("offline");
    return [pinned && announced.includes(pinned) ? pinned : latest, unavailable, invalid];
  };
  await assert.rejects(checkClient(), /Stale/);
  latest = "0.1.9";
  await checkClient();
  flush();
  assert.equal(appUpdate(), "");
  hub.release = { version: "0.1.10" };
  flush();
  unavailable = ["0.1.10"];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), "0.1.10");
  unavailable = [];
  await checkClient();
  flush();
  assert.equal(appUpdate(), "");
  unavailable = ["0.1.10"];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), "");
  unavailable = [];
  hub.version = "0.1.19";
  hub.release = { version: "0.1.19" };
  flush();
  latest = "0.1.18";
  unavailable = [hub.version];
  await assert.rejects(checkClient(), /Stale/);
  flush();
  assert.equal(appUpdate(), hub.version);
  unavailable = [];
  await assert.rejects(checkClient(), /Stale/);
  assert(requested.includes(hub.version));
  flush();
  assert.equal(appUpdate(), "");
  latest = "0.1.32";
  await checkClient();
  flush();
  assert.equal(appUpdate(), latest);
  hub.release = { version: "0.1.20" };
  flush();
  hub.machines.push({ endpoint: true, version: "0.1.20" });
  assert.deepEqual(behind(), []);
  latest = "0.1.19";
  pinned = "0.1.32";
  await checkClient();
  flush();
  assert(requested.includes(pinned));
  assert.equal(appUpdate(), pinned);
  unavailable = [pinned];
  pinned = "";
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), "0.1.32");
  unavailable = [];
  latest = "";
  await assert.rejects(checkClient(), /offline/);
  assert.equal(appUpdate(), "0.1.32");
  hub.release = { version: "0.2.0" };
  flush();
  assert.equal(appUpdate(), "0.2.0");
  assert.equal(behind().length, 1);
  hub.release = { version: "0.1.20" };
  flush();
  assert.equal(appUpdate(), "0.2.0");
  assert.equal(behind().length, 0);
  hub.version = "0.2.1";
  assert.equal(appUpdate(), "");
  pinned = hub.version;
  latest = "0.1.32";
  await checkClient();
  flush();
  assert.equal(appUpdate(), hub.version);
  hub.release = { version: "0.2.2" };
  flush();
  assert.equal(appUpdate(), "0.2.2");
  hub.release = { version: "99.0.0" };
  flush();
  pinned = "0.2.2";
  await checkClient();
  flush();
  assert.equal(appUpdate(), "0.2.2");
  pinned = "";
  latest = "0.2.1";
  await checkClient();
  flush();
  assert.equal(appUpdate(), latest);
  hub.release = { version: "99.0.0" };
  flush();
  assert.equal(appUpdate(), latest);
  await checkClient();
  flush();
  assert.equal(appUpdate(), latest);
  assert(requested.includes("99.0.0"));
  pinned = "99.0.0";
  await checkClient();
  flush();
  assert(requested.includes(pinned));
  assert.equal(appUpdate(), pinned);
  pinned = "";
  await checkClient();
  flush();
  assert.equal(appUpdate(), latest);

  hub.release = { version: "0.2.3" };
  latest = "0.2.4";
  await checkClient();
  flush();
  latest = hub.version;
  unavailable = ["0.2.4"];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), "0.2.4");
  unavailable = ["0.2.3"];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), hub.version);

  hub.release = { version: "0.2.5" };
  flush();
  unavailable = [];
  invalid = ["0.2.5", hub.version];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), hub.version);
  invalid = [];

  // The latest endpoint can fail independently of each tagged manifest.
  hub.release = { version: "0.2.7" };
  flush();
  assert.equal(appUpdate(), "0.2.7");
  latest = null;
  unavailable = [hub.version, "0.2.7"];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), hub.version);
  unavailable = [hub.version];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), hub.version);
  unavailable = [];
  await assert.rejects(checkClient(), /Incomplete/);
  flush();
  assert.equal(appUpdate(), "");
});

test("installation pins the displayed version, rechecks edits and releases input after failures", async () => {
  const version = "0.1.32";
  let installs = 0, result = false, progress;
  bridge.transformCallback = () => 1;
  bridge.invoke = async (cmd, args) => {
    assert.equal(args.version, version);
    if (cmd === "download_update") {
      assert.equal(document.body.inert, false);
      progress = args.progress;
      progress.onmessage(0.75);
      return true;
    }
    assert.equal(cmd, "install_update");
    installs++;
    assert.equal(document.body.inert, true);
    if (result instanceof Error) throw result;
    return result;
  };
  const download = (ready = () => {}) => install(version, (share) => assert.equal(share, 0.75), ready);
  await assert.rejects(download(() => { throw Error("new draft"); }), /new draft/);
  assert.equal(installs, 0);
  progress.onmessage(1);
  assert.equal(await download(), "permission");
  assert.equal(document.body.inert, false);
  result = Error("cancelled");
  await assert.rejects(download(), /cancelled/);
  assert.equal(document.body.inert, false);
  result = true;
  assert.equal(await download(), "installing");
  assert.equal(installs, 3);
});
