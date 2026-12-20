import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";

const source = name => readFileSync(new URL("../src/lib/" + name, import.meta.url), "utf8");

test("the only script in a live frame is pinned in both browser policies", () => {
  const renderer = source("htmlFrame.js").replace(/\r\n/g, "\n");
  const hash = "sha256-" + createHash("sha256").update(renderer).digest("base64");
  const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert(config.app.security.csp.includes("'" + hash + "'"));
  assert(source("htmlLive.ts").includes('const hash = "' + hash + '"'));
  assert.doesNotMatch(source("htmlPage.ts") + source("htmlLive.ts"), /allow-same-origin|allow-forms|allow-popups/);
  assert.doesNotMatch(renderer, /innerHTML|outerHTML|eval\(|new Function|<\/script/i);
});

// Run the actual worker with Vite's raw imports and a private message sink.
async function preview(t, source) {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (!name.endsWith("?raw")) return next(name, context);
      const url = next(name.slice(0, -4), context).url;
      const value = readFileSync(new URL(url), "utf8");
      const module = "export default " + JSON.stringify(value);
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(module) };
    },
  });
  let reply;
  globalThis.self = { postMessage(value) { reply = value; } };
  t.after(() => { hooks.deregister(); delete globalThis.self; });
  await import("../src/lib/htmlWorker.ts?" + encodeURIComponent(t.name));
  const send = async data => {
    reply = undefined;
    await self.onmessage({ data });
    assert.notEqual(reply, undefined);
    return reply;
  };
  const initial = await send({ type: "ready", source, width: 360, height: 600 });
  return { initial, send };
}

test("inline scripts see a virtual document, clock and controls without host privileges", async t => {
  const { initial, send } = await preview(t, `
    <input id="box" type="checkbox" checked>
    <input type="radio" name="group" id="a" checked><input type="radio" name="group" id="b">
    <button id="trigger" onclick="box.checked = !box.checked; b.checked = true">Go</button>
    <output id="out"></output><p id="env"></p><p id="frame"></p>
    <script>
      const start = performance.now()
      env.textContent = [typeof fetch,typeof parent,typeof localStorage,typeof document.cookie,
        typeof __TAURI_INTERNALS__,typeof WebSocket,typeof self.postMessage].join(',')
      document.addEventListener("keydown", e => out.textContent = e.key + ':' + [box.checked,a.checked,b.checked])
      requestAnimationFrame(t => frame.textContent = t > start ? "advanced" : "stale")
      setTimeout(() => out.textContent = "elapsed", 500)
    </script>`);
  assert(initial.html.includes(Array(7).fill("undefined").join(",")));
  assert(initial.delay > 0 && initial.delay <= 500);
  assert.doesNotMatch(initial.html, /elapsed/);
  const id = initial.html.match(/<button[^>]*data-weft="(\d+)"/)[1];
  await send({ type: "click", id });
  const { html } = await send({ type: "keydown", key: "F" });
  assert.match(html, /F:false,false,true/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match((await send({ type: "tick" })).html, /advanced/);
});

test("the worker rejects oversized fragments even if a script replaces the serializer", async t => {
  const { initial } = await preview(t, `<script>
    __weft.snapshot = () => JSON.stringify({html: '<br>'.repeat(5000), delay: 0})
  </script>`);
  assert.equal(initial, null);
});

test("a runaway event handler is interrupted", async t => {
  const { initial, send } = await preview(t, '<script>addEventListener("keydown", () => { while (true) {} })</script>');
  assert(initial);
  assert.equal(await send({ type: "keydown", key: "x" }), null);
});
