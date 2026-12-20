// This module is loaded as text only inside QuickJS. Never import the
// prototype, its handlers or its virtual DOM into the browser's JS realm.
import {
  parseHTML, Event, EventTarget, CustomEvent, HTMLElement, HTMLInputElement, HTMLSelectElement, Node,
} from "dom";

const timers = new Map();
const nodes = new Map();
let serial = 0, now = 0;
const events = new EventTarget();
function schedule(fn, ms, repeat, args) {
  const delay = Math.max(16, Number(ms) || 0);
  timers.set(++serial, { fn, args, due: now + delay, repeat: repeat ? delay : 0 });
  return serial;
}
const cancel = id => timers.delete(id);
Object.assign(globalThis, {
  window: globalThis, self: globalThis,
  Event, EventTarget, CustomEvent, HTMLElement, HTMLInputElement, HTMLSelectElement, Node,
  console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
  addEventListener: events.addEventListener.bind(events),
  removeEventListener: events.removeEventListener.bind(events),
  dispatchEvent: events.dispatchEvent.bind(events),
  setTimeout: (fn, ms, ...args) => schedule(fn, ms, false, args),
  setInterval: (fn, ms, ...args) => schedule(fn, ms, true, args),
  clearTimeout: cancel, clearInterval: cancel, cancelAnimationFrame: cancel,
  requestAnimationFrame: fn => schedule(() => fn(now), 0, false, []),
  performance: { now: () => now },
});

// LinkeDOM does not reflect input.checked. Keep the serialized state
// and the properties observed by scripts in sync, including radio peers.
Object.defineProperty(HTMLInputElement.prototype, "checked", {
  get() { return this.hasAttribute("checked"); },
  set(checked) {
    if (checked && this.type === "radio" && this.name) {
      for (const peer of document.querySelectorAll('input[type="radio"][checked]')) {
        if (peer !== this && peer.name === this.name) peer.removeAttribute("checked");
      }
    }
    this.toggleAttribute("checked", !!checked);
  },
});

Object.defineProperty(HTMLSelectElement.prototype, "value", {
  get() {
    const match = this.querySelector("option[selected]") ?? this.options[0];
    return match?.getAttribute("value") ?? match?.textContent ?? "";
  },
  set(value) {
    for (const option of this.options) {
      option.toggleAttribute("selected", (option.getAttribute("value") ?? option.textContent) === String(value));
    }
  },
});

function identify() {
  nodes.clear();
  for (const el of document.querySelectorAll("*")) {
    if (el.localName === "script") continue;
    const id = el.getAttribute("data-weft");
    const key = id && !nodes.has(id) ? id : String(++serial);
    el.setAttribute("data-weft", key);
    nodes.set(key, el);
  }
}

const bridge = globalThis.__weft = { clock(time) { now = time; } };
bridge.mount = (html, width, height) => {
  globalThis.innerWidth = width;
  globalThis.innerHeight = height;
  const page = /<html[\s>]/i.test(html) ? html : "<html><head></head><body>" + html + "</body></html>";
  globalThis.document = parseHTML(page).document;
  const sources = [];
  for (const script of document.querySelectorAll("script")) {
    const js = /^(?:|text\/javascript|application\/javascript|module)$/i.test(script.type || "");
    if (js && !script.hasAttribute("src")) {
      sources.push(script.textContent);
    }
    script.remove();
  }
  for (const el of document.querySelectorAll("*")) {
    el.removeAttribute("data-weft");
    if (el.id && !(el.id in globalThis)) globalThis[el.id] = el;
    for (const { name, value } of [...el.attributes]) {
      if (!/^on(click|input|change|keydown|keyup|pointerdown|pointerup)$/i.test(name)) continue;
      el.addEventListener(name.slice(2), new Function("event", value));
      el.removeAttribute(name);
    }
  }
  return JSON.stringify(sources);
};

bridge.dispatch = (event, time) => {
  now = time;
  if (event.type === "ready") {
    document.dispatchEvent(new Event("DOMContentLoaded"));
    dispatchEvent(new Event("DOMContentLoaded"));
    dispatchEvent(new Event("load"));
    globalThis.onload?.();
  } else if (event.type === "resize") {
    globalThis.innerWidth = event.width;
    globalThis.innerHeight = event.height;
    dispatchEvent(new Event("resize"));
  } else if (event.type !== "tick") {
    const el = event.id ? nodes.get(event.id) : document.body;
    if (!el) return;
    if (event.value !== undefined) el.value = event.value;
    if (event.checked !== undefined) el.checked = event.checked;
    const input = new Event(event.type, { bubbles: true });
    input.key = event.key;
    input.code = event.code;
    input.clientX = event.x;
    input.clientY = event.y;
    el.dispatchEvent(input);
    if (event.key) dispatchEvent(Object.assign(new Event(event.type), { key: event.key, code: event.code }));
  }
  // Frequent input must not starve frames or intervals.
  for (const [id, task] of [...timers]) {
    if (now < task.due || !timers.has(id)) continue;
    if (task.repeat) task.due = now + task.repeat;
    else timers.delete(id);
    task.fn(...task.args);
  }
};

bridge.snapshot = () => {
  identify();
  let due = Infinity;
  for (const timer of timers.values()) due = Math.min(due, timer.due - now);
  // A browser template drops the body tag. Send its presentation attributes
  // through the same sanitizer as the other nodes so body themes survive.
  const root = document.createElement("div");
  const body = document.body;
  for (const key of ["data-weft", "id", "class", "style", "dir", "lang"]) {
    if (body.hasAttribute(key)) root.setAttribute(key, body.getAttribute(key));
  }
  const html = root.outerHTML + document.documentElement.outerHTML;
  return JSON.stringify({ html, delay: Number.isFinite(due) ? due : null });
};
