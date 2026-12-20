// Only this worker owns the interpreter. Never pass host functions or
// JS objects to a guest. All messages across the VM boundary are strings.
import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext } from "quickjs-emscripten-core";
import dom from "linkedom/worker?raw";
import boot from "./htmlBoot.js?raw";
import guest from "./htmlGuest.js?raw";

let vm: QuickJSContext;
let deadline = 0;
function run(source: string, mode?: "module" | "read") {
  const result = vm.evalCode(source, "preview", { type: mode === "module" ? "module" : "global" });
  if (result.error) {
    result.error.dispose();
    throw new Error();
  }
  return result.value.consume(value => mode === "read" && vm.typeof(value) === "string" ? vm.getString(value) : "");
}

async function start(source: string, width: number, height: number) {
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  vm = engine.newContext();
  vm.runtime.setMemoryLimit(48 << 20);
  vm.runtime.setMaxStackSize(512 << 10);
  vm.runtime.setInterruptHandler(() => performance.now() > deadline);
  deadline = performance.now() + 2000;
  vm.runtime.setModuleLoader(name => name === "dom" ? dom : { error: new Error() });
  run(boot);
  run(guest, "module");
  vm.runtime.removeModuleLoader();
  const args = JSON.stringify([source, width, height]);
  const scripts: string[] = JSON.parse(run(`__weft.mount(...${args})`, "read"));
  run(`__weft.clock(${performance.now()})`);
  for (const script of scripts) run(script);
}

// Even the serializer can be replaced by the guest. Bound markup before
// it reaches the WebView's parser, including streams of tiny tags/attributes.
function snapshot() {
  const output = run("__weft.snapshot()", "read");
  if (output.length > 512_000) throw new Error();
  const { html, delay } = JSON.parse(output);
  if (typeof html !== "string" || html.length > 256_000 ||
      !(delay === null || Number.isFinite(delay))) throw new Error();
  let tags = 0, attrs = 0;
  for (let i = 0; i < html.length; i++) {
    if (html[i] === "<" && ++tags > 1600 || html[i] === "=" && ++attrs > 4000) throw new Error();
  }
  return { html, delay };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "ready") await start(data.source, data.width, data.height);
    deadline = performance.now() + 120;
    const event = data.type === "ready" ? { type: "ready" } : data;
    run(`__weft.dispatch(${JSON.stringify(event)},${performance.now()})`);
    const jobs = vm.runtime.executePendingJobs(100);
    if (jobs.error || vm.runtime.hasPendingJob()) throw new Error();
    self.postMessage(snapshot());
  } catch {
    self.postMessage(null);
  }
};
