// Read the document parts and relationships in an OOXML package. Construct
// new elements from text and bounded style values. No document markup, field
// code, embedded application or external relationship enters the live DOM.
import type { Reader } from "./documents";
import { officeZip } from "./officeZip";

const children = (node: Element, name: string) => Array.from(node.children).filter((e) => e.localName === name);
const index = new WeakMap<Element, Map<string, Element>>();
function child(node: Element | undefined, name: string) {
  if (!node) return;
  let parts = index.get(node);
  if (!parts) {
    parts = new Map();
    for (const entry of node.children) if (!parts.has(entry.localName)) parts.set(entry.localName, entry);
    index.set(node, parts);
  }
  return parts.get(name);
}

// Count actual page complexity, including nested tables and text runs.
// Bound nesting so overlapping descendant walks cannot amplify it without limit.
function checkPage(blocks: Element[]) {
  let budget = 14_000;
  const walk = (node: Element, depth: number) => {
    if (--budget < 0 || depth > 32 || node.attributes.length > 64) throw new Error();
    for (const item of node.children) walk(item, depth + 1);
  };
  for (const block of blocks) walk(block, 0);
}
const first = (node: Element | undefined, name: string) => node?.getElementsByTagNameNS("*", name)[0];
const attr = (node: Element | undefined, name: string) =>
  node && Array.from(node.attributes).find((a) => a.localName === name)?.value;
const val = (node: Element | undefined, name: string) => attr(child(node, name), "val");
const colour = (value?: string) => value && /^[0-9a-f]{6}$/i.test(value) ? "#" + value : "";
const alignment: Record<string, string> = { l: "left", left: "left", center: "center", ctr: "center", r: "right", right: "right" };

function packageOf(bytes: Uint8Array) {
  const files = officeZip(bytes, (name) =>
    /^(word|ppt)\/(?:document\.xml|presentation\.xml|slides\/slide\d+\.xml|(?:slides\/)?_rels\/[^/]+\.rels|media\/[^/]+\.(png|jpe?g|gif|webp))$/i.test(name));
  const urls = new Map<string, string>();
  const xml = (name: string) => {
    const file = files[name];
    if (!file || file.length > 8_000_000) throw new Error();
    const text = new TextDecoder().decode(file);
    if (/<!DOCTYPE|<\?xml-stylesheet/i.test(text) || text.split("<", 180_001).length > 180_000) throw new Error();
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error();
    return doc.documentElement;
  };
  const relations = (name: string) => {
    const links = new Map<string, string>();
    const folder = name.slice(0, name.lastIndexOf("/") + 1);
    const path = folder + "_rels/" + name.slice(folder.length) + ".rels";
    if (files[path]) {
      for (const rel of children(xml(path), "Relationship")) {
        const id = attr(rel, "Id");
        const target = attr(rel, "Target");
        if (!id || !target || attr(rel, "TargetMode") === "External" || /[:\\?#]|^\/\//.test(target)) continue;
        const resolved = new URL(target, "https://package.invalid/" + folder).pathname.slice(1);
        if (files[resolved]) links.set(id, resolved);
      }
    }
    return links;
  };
  const image = (path?: string) => {
    const type = path && /\.(png|jpe?g|gif|webp)$/i.exec(path)?.[1].toLowerCase();
    if (!path || !type) return;
    if (!urls.has(path)) {
      const blob = new Blob([files[path].slice()], { type: "image/" + (type === "jpg" ? "jpeg" : type) });
      urls.set(path, URL.createObjectURL(blob));
    }
    const img = document.createElement("img");
    img.alt = "";
    img.loading = "lazy";
    img.src = urls.get(path)!;
    return img;
  };
  return { xml, relations, image, close: () => { for (const url of urls.values()) URL.revokeObjectURL(url); } };
}

type Images = (node: Element) => HTMLImageElement | undefined;

function paragraph(p: Element, image: Images, slideWidth = 0) {
  const props = child(p, "pPr");
  const tag = /^heading([1-6])$/i.exec(val(props, "pStyle") ?? "");
  const line = document.createElement(tag ? "h" + tag[1] : "p");
  const align = attr(props, "algn") ?? val(props, "jc") ?? "";
  if (Object.hasOwn(alignment, align)) line.style.textAlign = alignment[align];
  if (child(props, "numPr") || child(props, "buChar")) line.append("• ");
  for (const node of p.getElementsByTagNameNS("*", "*")) {
    if (node.localName === "blip") {
      const img = image(node);
      if (img) line.append(img);
    } else if (node.localName === "br") line.append(document.createElement("br"));
    else if (node.localName === "tab") line.append("\t");
    else if (node.localName === "t") {
      const run = document.createElement("span");
      const style = child(node.parentElement ?? undefined, "rPr");
      run.textContent = node.textContent;
      for (const mark of ["b", "i", "u"]) {
        const flag = attr(style, mark) ?? (child(style, mark) ? val(style, mark) ?? "1" : "");
        if (!flag || /^(0|none|false|off)$/.test(flag)) continue;
        if (mark === "b") run.style.fontWeight = "bold";
        if (mark === "i") run.style.fontStyle = "italic";
        if (mark === "u") run.style.textDecoration = "underline";
      }
      const size = Number(slideWidth ? attr(style, "sz") : val(style, "sz"));
      if (size > 0 && size < (slideWidth ? 16000 : 180)) {
        run.style.fontSize = slideWidth ? (size * 12700 / slideWidth) + "cqw" : (size / 2) + "pt";
      }
      run.style.color = colour(val(style, "color") ?? attr(first(style, "srgbClr"), "val"));
      line.append(run);
    }
  }
  return line;
}

function table(source: Element, image: Images, slideWidth = 0) {
  const grid = document.createElement("table");
  for (const tr of children(source, "tr")) {
    const row = grid.insertRow();
    for (const tc of children(tr, "tc")) {
      const cell = row.insertCell();
      const props = child(tc, "tcPr");
      cell.colSpan = Math.min(128, Number(val(props, "gridSpan") ?? attr(tc, "gridSpan")) || 1);
      cell.style.backgroundColor = colour(attr(child(props, "shd"), "fill"));
      for (const p of tc.getElementsByTagNameNS("*", "p")) cell.append(paragraph(p, image, slideWidth));
    }
  }
  return grid;
}

function slide(root: Element, width: number, height: number, image: Images) {
  const page = document.createElement("div");
  page.className = "document-slide";
  page.style.aspectRatio = width + " / " + height;
  page.style.backgroundColor = colour(attr(first(first(root, "bg"), "srgbClr"), "val"));
  const tree = first(root, "spTree");
  if (!tree) throw new Error();
  for (const shape of tree.getElementsByTagNameNS("*", "*")) {
    if (!["sp", "pic", "graphicFrame"].includes(shape.localName)) continue;
    const box = document.createElement("div");
    const transform = first(shape, "xfrm");
    const origin = child(transform, "off");
    const size = child(transform, "ext");
    const title = ["title", "ctrTitle"].includes(attr(first(shape, "ph"), "type") ?? "");
    if (origin && size) {
      const percent = (value: string | undefined, axis: number) => Math.min(200, Math.max(-100, Number(value) / axis * 100)) + "%";
      box.style.left = percent(attr(origin, "x"), width);
      box.style.top = percent(attr(origin, "y"), height);
      box.style.width = percent(attr(size, "cx"), width);
      box.style.height = percent(attr(size, "cy"), height);
    } else {
      box.className = title ? "slide-title" : "slide-content";
    }
    if (title) box.style.fontSize = "4cqw";
    const fill = child(child(shape, "spPr"), "solidFill");
    box.style.backgroundColor = colour(val(fill, "srgbClr"));
    const picture = first(shape, "blip");
    const grid = first(shape, "tbl");
    if (picture) box.append(image(picture) ?? "");
    else if (grid) box.append(table(grid, image, width));
    else for (const p of shape.getElementsByTagNameNS("*", "p")) box.append(paragraph(p, image, width));
    page.append(box);
  }
  return page;
}

export function office(bytes: Uint8Array, format: "docx" | "pptx"): Reader {
  const pack = packageOf(bytes);
  const main = format === "docx" ? "word/document.xml" : "ppt/presentation.xml";
  const root = pack.xml(main);
  const links = pack.relations(main);
  const images = (rels: Map<string, string>): Images => (node) => pack.image(rels.get(attr(node, "embed") ?? ""));
  if (format === "docx") {
    const body = child(root, "body");
    if (!body) throw new Error();
    const blocks = Array.from(body.children).filter((node) => ["p", "tbl"].includes(node.localName));
    const image = images(links);
    const perPage = 80;
    return {
      close: pack.close, pages: Math.max(1, Math.ceil(blocks.length / perPage)),
      async render(index, _sheet, _width, signal) {
        const page = document.createElement("article");
        page.className = "document-word";
        const visible = blocks.slice(index * perPage, (index + 1) * perPage);
        checkPage(visible);
        let start = performance.now();
        for (const node of visible) {
          if (performance.now() - start > 8) {
            await new Promise<void>((resolve) => setTimeout(resolve));
            signal.throwIfAborted();
            start = performance.now();
          }
          page.append(node.localName === "tbl" ? table(node, image) : paragraph(node, image));
        }
        return page;
      },
    };
  }
  const size = child(root, "sldSz");
  const width = Number(attr(size, "cx")) || 12192000;
  const height = Number(attr(size, "cy")) || 6858000;
  if (!(width / height >= .2 && width / height <= 5)) throw new Error();
  const order = Array.from(first(root, "sldIdLst")?.children ?? [], (node) => {
    const ref = Array.from(node.attributes).find((a) => a.localName === "id" && a.namespaceURI);
    return ref && links.get(ref.value);
  });
  if (!order.length) throw new Error();
  return {
    close: pack.close, pages: order.length,
    async render(index) {
      const path = order[index];
      if (!path) throw new Error();
      const root = pack.xml(path);
      checkPage([root]);
      return slide(root, width, height, images(pack.relations(path)));
    },
  };
}
