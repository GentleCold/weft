// The only browser script in this opaque frame. Its exact bytes are
// pinned by the shell policy. Never compile or parse markup here.
(() => {
  function attributes(node, attrs) {
    for (const attr of [...node.attributes]) {
      if (!Object.hasOwn(attrs, attr.name)) node.removeAttribute(attr.name);
    }
    for (const [key, value] of Object.entries(attrs)) {
      if (node.getAttribute(key) !== value) node.setAttribute(key, value);
    }
  }
  function patch(parent, children) {
    let node = parent.firstChild;
    for (const child of children) {
      const text = typeof child === "string";
      if (!node || (text ? node.nodeType !== 3 : node.localName !== child.name)) {
        const copy = text ? document.createTextNode(child) : document.createElement(child.name);
        if (node) node.replaceWith(copy);
        else parent.append(copy);
        node = copy;
      }
      if (text) {
        if (node.data !== child) node.data = child;
      } else {
        attributes(node, child.attrs);
        patch(node, child.children);
        if (child.name === "input") {
          if (child.attrs.value !== undefined && node.value !== child.attrs.value) node.value = child.attrs.value;
          node.checked = Object.hasOwn(child.attrs, "checked");
        } else if (child.name === "select") {
          const selected = [...node.options].findIndex(el => el.hasAttribute("selected"));
          if (selected !== -1 && node.selectedIndex !== selected) node.selectedIndex = selected;
        } else if (child.name === "textarea" && node.value !== node.textContent) {
          node.value = node.textContent;
        }
      }
      node = node.nextSibling;
    }
    while (node) {
      const next = node.nextSibling;
      node.remove();
      node = next;
    }
  }
  window.addEventListener("message", event => {
    if (event.source !== parent || !event.ports.length) return;
    const port = event.ports[0];
    // Ignore any snapshot that predates an edit still in flight.
    let revision = 0;
    port.onmessage = ({ data }) => {
      if (data.revision !== revision) return;
      try {
        const root = data.children.shift();
        if (root.name !== "div") throw new Error();
        attributes(document.body, root.attrs);
        patch(document.body, data.children);
      } catch { port.postMessage(null); }
    };
    for (const type of ["click", "change", "input", "keydown", "keyup", "pointerdown", "pointerup"]) {
      document.addEventListener(type, e => {
        const node = e.target;
        const id = node.getAttribute?.("data-weft");
        if (!id && !e.key) return;
        const edit = type === "input" || type === "change";
        if (edit) revision++;
        port.postMessage({
          type, id, revision, key: e.key, code: e.code, x: e.clientX, y: e.clientY,
          value: edit && typeof node.value === "string" ? node.value.slice(0, 16384) : undefined,
          checked: (edit || type === "click") && /^(?:radio|checkbox)$/.test(node.type) ? node.checked : undefined,
        });
      }, true);
    }
    port.postMessage({ type: "connected" });
  }, { once: true });
})();
