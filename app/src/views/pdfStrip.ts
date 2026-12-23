import { documentWindow, SCROLL_LIMIT, type Reader } from "../lib/documents";
import { t } from "../strings";

// Retain only page dimensions and a reading position across zoom and tab
// changes. A page index and a fraction also work for mixed orientations.
export function pdfStrip(area: HTMLElement, showPage: (page: number) => void) {
  const ratios = new Map<number, number>();
  let page = 0;
  let fraction = 0;
  let left = 0;
  let bottom = false;
  let requested: number | undefined;
  let jump: ((index: number) => void) | undefined;

  function open(book: Reader, width: number) {
    const strip = document.createElement("div");
    strip.className = "pdf-strip";
    strip.style.width = width + "px";
    area.replaceChildren(strip);
    const slots = new Map<number, { node: HTMLElement; job: AbortController }>();
    const gap = 12;
    // Even a very wide banner needs room for the loading or retry control.
    const height = (i: number) => Math.max(64, Math.round(width * (ratios.get(i) ?? ratios.get(0) ?? Math.SQRT2)));
    // Never allocate a node or fetch geometry for every page of a large PDF.
    const corrections = new Map<number, number>();
    const measure = (i: number) => {
      const delta = height(i) - height(0);
      if (delta) corrections.set(i, delta);
      else corrections.delete(i);
    };
    for (const i of ratios.keys()) measure(i);
    const top = (index: number) => {
      let offset = index * (height(0) + gap);
      for (const [i, delta] of corrections) if (i < index) offset += delta;
      return offset;
    };
    let origin = 0;
    const offset = () => origin + area.scrollTop;
    const total = () => top(book.pages) + gap;
    // An estimated short last page can clamp scrollTop. Keep positioning
    // the requested page as nearby dimensions resolve, until the reader moves.
    let placed = 0;
    const locate = () => {
      if (Math.abs(area.scrollTop - placed) > 1) requested = undefined;
      let lo = 0, hi = book.pages;
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (top(mid) <= offset() + gap / 2) lo = mid;
        else hi = mid;
      }
      page = lo;
      fraction = Math.max(0, offset() - top(page)) / (height(page) + gap);
      left = area.scrollLeft / width;
      bottom = offset() > 0 && offset() + area.clientHeight >= total() - 1;
      showPage(requested ?? (bottom ? book.pages - 1 : page));
    };
    const position = () => {
      // Several pages can fit at low zoom. Keep the end in view when
      // zooming back in, unless a page-number jump owns the position.
      const y = requested !== undefined ? top(requested) : bottom ? total() :
        top(page) + fraction * (height(page) + gap);
      const bounds = documentWindow(total(), y);
      origin = bounds.origin;
      strip.style.height = bounds.height + "px";
      for (const [index, { node }] of slots) {
        node.style.top = top(index) - origin + gap + "px";
        node.style.height = height(index) + "px";
      }
      area.scrollTop = y - origin;
      placed = area.scrollTop;
      area.scrollLeft = width * left;
    };
    const remove = (index: number) => {
      const slot = slots.get(index)!;
      slots.delete(index);
      slot.job.abort();
      const canvas = slot.node.querySelector("canvas");
      if (canvas) canvas.width = canvas.height = 0;
      slot.node.remove();
    };
    const add = (index: number) => {
      const job = new AbortController();
      const node = document.createElement("div");
      node.dataset.page = String(index + 1);
      node.style.top = top(index) - origin + gap + "px";
      node.style.height = height(index) + "px";
      node.textContent = t.chat.loading;
      strip.append(node);
      slots.set(index, { node, job });
      void book.render(index, 0, width, job.signal).then((canvas) => {
        if (job.signal.aborted || !(canvas instanceof HTMLCanvasElement)) return;
        node.replaceChildren(canvas);
        const ratio = canvas.height / canvas.width;
        if (ratios.get(index) !== ratio) {
          locate();
          ratios.set(index, ratio);
          if (!index) for (const i of ratios.keys()) measure(i);
          else measure(index);
          position();
          refresh();
        }
      }, () => {
        if (job.signal.aborted) return;
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "link";
        retry.textContent = t.attach.retry;
        retry.onclick = () => { remove(index); add(index); };
        node.replaceChildren(t.viewer.previewFailed, retry);
      });
    };
    let viewport = area.clientHeight;
    const refresh = () => {
      if (!area.clientHeight) return;
      if (viewport !== area.clientHeight && bottom) position();
      viewport = area.clientHeight;
      locate();
      if ((origin > 0 && area.scrollTop < SCROLL_LIMIT / 4) ||
          (origin + SCROLL_LIMIT < total() && area.scrollTop > SCROLL_LIMIT * .75)) position();
      let end = page + 1;
      while (end < book.pages && top(end) < offset() + area.clientHeight) end++;
      const first = Math.max(0, page - 1);
      const last = Math.min(end + 1, book.pages);
      for (const index of slots.keys()) if (index < first || index >= last) remove(index);
      for (let i = page; i < last; i++) if (!slots.has(i)) add(i);
      if (!slots.has(first)) add(first);
    };
    jump = (index) => {
      requested = index;
      position();
      refresh();
    };
    position();
    refresh();
    const resize = new ResizeObserver(refresh);
    resize.observe(area);
    area.addEventListener("scroll", refresh, { passive: true });
    return () => {
      jump = undefined;
      resize.disconnect();
      area.removeEventListener("scroll", refresh);
      for (const index of slots.keys()) remove(index);
      strip.remove();
    };
  }
  return { open, go: (index: number) => jump?.(index) };
}
