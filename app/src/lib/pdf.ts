import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import worker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

import type { Reader } from "./documents";

GlobalWorkerOptions.workerSrc = worker;

export async function pdf(data: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<Reader> {
  signal.throwIfAborted();
  const load = getDocument({
    data, useWorkerFetch: false, useWasm: false, enableXfa: false, maxImageSize: 16_000_000,
    canvasMaxAreaInBytes: 32_000_000,
  });
  const close = () => { void load.destroy().catch(() => {}); };
  signal.addEventListener("abort", close, { once: true });
  try {
    const doc = await load.promise;
    return {
      pages: doc.numPages,
      async render(index, _sheet, width, cancel) {
        const page = await doc.getPage(index + 1);
        cancel.throwIfAborted();
        const unit = page.getViewport({ scale: 1 });
        const scale = Math.min(width * Math.min(devicePixelRatio, 3) / unit.width,
          4096 / Math.max(unit.width, unit.height), Math.sqrt(8_000_000 / (unit.width * unit.height)));
        const viewport = page.getViewport({ scale });
        if (!(viewport.width > 0 && viewport.height > 0)) throw new Error();
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = width + "px";
        const task = page.render({ canvas, viewport });
        const stop = () => task.cancel();
        cancel.addEventListener("abort", stop, { once: true });
        try {
          await task.promise;
          return canvas;
        } finally {
          cancel.removeEventListener("abort", stop);
          page.cleanup();
        }
      },
    };
  } catch (error) {
    if (!signal.aborted) close();
    throw error;
  }
}
