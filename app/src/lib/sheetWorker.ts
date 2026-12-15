// Parse in a short-lived worker. Return plain cell values only, never HTML,
// macros, hyperlinks or a live formula evaluator.
import { read, utils } from "@e965/xlsx";
import { officeZip } from "./officeZip";

export interface Sheet {
  name: string;
  rows: string[][];
  columns: number;
  partial: boolean;
}

self.onmessage = ({ data }: MessageEvent<{ bytes: Uint8Array; suffix: string }>) => {
  const { bytes, suffix } = data;
  const delimited = suffix === "csv" || suffix === "tsv";
  if (bytes[0] === 80 && bytes[1] === 75) officeZip(bytes, () => false);
  const input = delimited ? new TextDecoder().decode(bytes) : bytes;
  const book = read(input, {
    type: delimited ? "string" : "array", raw: true, cellHTML: false, cellStyles: false,
    sheetRows: 5000, FS: suffix === "tsv" ? "\t" : undefined,
  });
  if (!book.SheetNames.length || book.SheetNames.length > 128) throw new Error();
  let cells = 0;
  let chars = 0;
  const sheets: Sheet[] = book.SheetNames.map((name) => {
    const sheet = book.Sheets[name];
    const rows: string[][] = [];
    const range = sheet["!ref"] && utils.decode_range(sheet["!ref"]);
    if (!range) return { name, rows, columns: 0, partial: false };
    const columns = Math.min(128, range.e.c + 1);
    let partial = !!sheet["!fullref"] || columns <= range.e.c || range.e.r >= 5000;
    for (let r = 0; r <= Math.min(range.e.r, 4999); r++) {
      if ((cells += columns) > 500_000 || chars >= 4_000_000) { partial = true; break; }
      const row: string[] = [];
      for (let c = 0; c < columns; c++) {
        const cell = sheet[utils.encode_cell({ r, c })];
        const text = cell?.v != null ? utils.format_cell(cell) : cell?.f ? "=" + cell.f : "";
        if (text.length > 4096) partial = true;
        row.push(text.slice(0, 4096));
        chars += text.length;
      }
      rows.push(row);
    }
    return { name, rows, columns, partial };
  });
  self.postMessage(sheets);
};
