// Read local bytes only. A reader owns the resources for one visible tab.
export type Format = "pdf" | "docx" | "pptx" | "sheet" | "html";

export function formatOf(suffix: string): Format | undefined {
  switch (suffix) {
    case "pdf": case "docx": case "pptx": return suffix;
    case "xls": case "xlsx": case "xlsm": case "ods": case "csv": case "tsv": return "sheet";
    case "html": case "htm": return "html";
  }
}

export interface Reader {
  sheets?: { name: string; pages: number; partial?: boolean }[];
  pages: number;
  render: (page: number, sheet: number, width: number, signal: AbortSignal) => Promise<HTMLElement>;
  live?: (signal: AbortSignal, fail: () => void) => Promise<HTMLIFrameElement>;
  close?: () => void;
}

export async function openDocument(blob: Blob, suffix: string, signal: AbortSignal): Promise<Reader> {
  const format = formatOf(suffix);
  if (format === "html") {
    if (blob.size > 2_000_000) throw new Error();
    const { htmlPage } = await import("./htmlPage");
    const source = await blob.text();
    return {
      pages: 1, render: async () => htmlPage(source),
      live: async (signal, fail) => {
        const { livePage } = await import("./htmlLive");
        signal.throwIfAborted();
        return livePage(source, signal, fail);
      },
    };
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal.throwIfAborted();
  if (format === "pdf") return (await import("./pdf")).pdf(bytes, signal);
  if (format === "sheet") return (await import("./sheets")).spreadsheet(bytes, suffix, signal);
  if (format === "docx" || format === "pptx") return (await import("./office")).office(bytes, format);
  throw new Error();
}
