import DOMPurify from "dompurify";
import { t } from "../strings";

// Parse only in an inert template. Apply the same restrictions to the
// initial document and to every update from the untrusted interpreter.
export function cleanPage(source: string) {
  const template = document.createElement("template");
  template.innerHTML = source;
  const inert = template.content.ownerDocument.createElement("div");
  inert.append(template.content);
  if (inert.querySelectorAll("*").length > 8000) throw new Error();
  DOMPurify.sanitize(inert, {
    IN_PLACE: true,
    ALLOWED_TAGS: ("div style span article section main header footer aside nav h1 h2 h3 h4 h5 h6 p pre blockquote " +
      "a b i code em strong s del ins kbd samp u small sub sup mark br hr wbr ul ol li dl dt dd details summary " +
      "table caption thead tbody tfoot tr td th col colgroup figure figcaption img time address abbr cite q " +
      "button label input textarea select optgroup option output progress meter fieldset legend").split(" "),
    ALLOWED_ATTR: ("class id style title lang dir align colspan rowspan start width height alt src open data-weft " +
      "type name value min max step checked selected placeholder disabled readonly hidden for rows cols").split(" "),
    ALLOW_DATA_ATTR: false,
  });
  for (const el of inert.querySelectorAll("[name]")) {
    if (el.matches('input[type="radio"]')) el.setAttribute("name", "radio-" + el.getAttribute("name"));
    else el.removeAttribute("name");
  }
  for (const el of inert.querySelectorAll("[src]")) {
    if (el.localName !== "img" || !/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(el.getAttribute("src")!)) {
      el.removeAttribute("src");
    }
  }
  for (const input of inert.querySelectorAll("input")) {
    if (!/^(?:text|number|range|radio|checkbox|button|color|date|time)$/.test(input.type)) input.type = "text";
    input.setAttribute("autocomplete", "off");
  }
  const staticStyle = (css: string) => css.split(/([{};])/).map((part) =>
    /url\s*\(|image-set\s*\(|@import/i.test(part) ? "" : part).join("");
  for (const style of inert.querySelectorAll("style")) style.textContent = staticStyle(style.textContent ?? "");
  for (const el of inert.querySelectorAll("[style]")) el.setAttribute("style", staticStyle(el.getAttribute("style")!));
  return inert;
}

export function previewFrame(hash?: string) {
  const frame = document.createElement("iframe");
  frame.title = t.viewer.preview;
  frame.setAttribute("sandbox", hash ? "allow-scripts" : "");
  frame.referrerPolicy = "no-referrer";
  const script = hash ? "'" + hash + "'" : "'none'";
  const policy = "default-src 'none'; script-src " + script +
    "; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  frame.srcdoc = '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy +
    '"><meta name="viewport" content="width=device-width">' +
    '<style>body{overflow-wrap:anywhere}img{max-width:100%}</style><body>';
  return frame;
}

export function htmlPage(source: string) {
  const frame = previewFrame();
  frame.srcdoc += cleanPage(source).innerHTML;
  return frame;
}
