import type { Reader } from "./documents";
import type { Sheet } from "./sheetWorker";
import { t } from "../strings";

const ROWS = 80;

function table(sheet: Sheet, page: number) {
  const grid = document.createElement("table");
  grid.className = "document-grid";
  const heading = grid.createTHead().insertRow();
  heading.append(document.createElement("th"));
  for (let c = 0; c < sheet.columns; c++) {
    const column = document.createElement("th");
    column.textContent = (c >= 26 ? String.fromCharCode(64 + Math.floor(c / 26)) : "") + String.fromCharCode(65 + c % 26);
    heading.append(column);
  }
  const body = grid.createTBody();
  const start = page * ROWS;
  for (const [i, cells] of sheet.rows.slice(start, start + ROWS).entries()) {
    const row = body.insertRow();
    const number = document.createElement("th");
    number.textContent = String(start + i + 1);
    row.append(number);
    for (const value of cells) row.insertCell().textContent = value;
  }
  if (!sheet.rows.length) grid.createCaption().textContent = sheet.partial ? t.viewer.partial : t.viewer.empty;
  return grid;
}

export async function spreadsheet(bytes: Uint8Array<ArrayBuffer>, suffix: string, signal: AbortSignal): Promise<Reader> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./sheetWorker.ts", import.meta.url), { type: "module" });
  let timer = 0;
  let cancel: (() => void) | undefined;
  try {
    const data = await new Promise<Sheet[]>((resolve, reject) => {
      timer = window.setTimeout(() => reject(new Error("spreadsheet timeout")), 15_000);
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      worker.onerror = () => reject(new Error());
      worker.onmessage = (event) => resolve(event.data);
      worker.postMessage({ bytes, suffix }, [bytes.buffer]);
    });
    return {
      pages: 1,
      sheets: data.map(({ name, rows, partial }) => ({ name, pages: Math.max(1, Math.ceil(rows.length / ROWS)), partial })),
      render: async (page, sheet) => table(data[sheet], page),
    };
  } finally {
    window.clearTimeout(timer);
    if (cancel) signal.removeEventListener("abort", cancel);
    worker.terminate();
  }
}
