import { hintPaper, type Level, type Paper } from "./paper";

self.onmessage = ({ data }: MessageEvent<{ board: Paper; level: Level }>) => {
  self.postMessage(hintPaper(data.board, data.level));
};
