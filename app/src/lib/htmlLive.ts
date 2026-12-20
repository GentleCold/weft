import { cleanPage, previewFrame } from "./htmlPage";
import shell from "./htmlFrame.js?raw";

// The saved prototype never enters srcdoc. Grant only the fixed renderer
// permission to run, without a same-origin, network or native API grant.
const hash = "sha256-UtGeEnkrWLXRwTPqdV7E14pjKbGLBqobox2NsODKsTs=";

interface ElementData { name: string; attrs: Record<string, string>; children: Tree }
type Tree = (string | ElementData)[];
function tree(el: Element, depth = 0): Tree {
  if (depth > 96) throw new Error();
  const children: Tree = [];
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) children.push(node.nodeValue ?? "");
    if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as Element;
      const attrs = Object.fromEntries([...child.attributes].map(a => [a.name, a.value]));
      children.push({ name: child.localName, attrs, children: tree(child, depth + 1) });
    }
  }
  return children;
}

export function livePage(source: string, signal: AbortSignal, fail: () => void) {
  const frame = previewFrame(hash);
  const { port1: port, port2 } = new MessageChannel();
  frame.srcdoc += "<script>" + shell.replace(/\r\n/g, "\n") + "</script>";
  const worker = new Worker(new URL("./htmlWorker.ts", import.meta.url), { type: "module" });
  let timer = 0, watchdog = 0;
  let active = true, busy = false;
  let previous = "", revision = 0;
  let edited = false, nextPaint = 0;
  const pending: { type: string; [key: string]: unknown }[] = [];
  const resize = new ResizeObserver(() => {
    if (frame.clientWidth) send({ type: "resize", width: frame.clientWidth, height: frame.clientHeight });
  });
  const stop = () => {
    active = false;
    resize.disconnect();
    worker.terminate();
    port.close();
    clearTimeout(timer);
    clearTimeout(watchdog);
    pending.length = 0;
  };
  const error = () => {
    if (!active) return;
    stop();
    fail();
  };
  signal.addEventListener("abort", stop, { once: true });
  function send(event: typeof pending[number]) {
    if (!active) return;
    if (busy) {
      if (pending.length >= 64) return error();
      pending.push(event);
      return;
    }
    busy = true;
    edited = event.type === "input" || event.type === "change";
    if (edited) revision = Number(event.revision);
    clearTimeout(timer);
    watchdog = window.setTimeout(error, event.type === "ready" ? 6000 : 1500);
    worker.postMessage(event);
  }
  worker.onerror = error;
  worker.onmessage = ({ data }) => {
    if (!active) return;
    clearTimeout(watchdog);
    if (!data) return error();
    const start = performance.now();
    if (edited || data.html !== previous) {
      try {
        port.postMessage({ revision, children: tree(cleanPage(data.html)) });
        previous = data.html;
      } catch { return error(); }
      // Allow at most one update per frame. Spend less time parsing
      // expensive documents by slowing their subsequent updates.
      const painted = performance.now() - start;
      if (painted > 100) return error();
      nextPaint = start + Math.max(16, painted * 5);
    }
    timer = window.setTimeout(() => {
      busy = false;
      const next = pending.shift();
      if (next) send(next);
      else if (data.delay !== null) {
        const remaining = Math.min(data.delay, 60_000) - (performance.now() - start);
        timer = window.setTimeout(() => send({ type: "tick" }), Math.max(0, remaining));
      }
    }, Math.max(0, nextPaint - performance.now()));
  };
  watchdog = window.setTimeout(error, 5000);
  frame.addEventListener("load", () => {
    frame.contentWindow?.postMessage(null, "*", [port2]);
  }, { once: true, signal });
  port.onmessage = ({ data }) => {
    if (!data) return error();
    if (data.type === "connected") {
      clearTimeout(watchdog);
      send({ type: "ready", source, width: frame.clientWidth, height: frame.clientHeight });
      resize.observe(frame);
    } else if (["click", "change", "input", "keydown", "keyup", "pointerdown", "pointerup"].includes(data.type)) {
      send(data);
    }
  };
  return frame;
}
