import { comparePaper, hintPaper, type Level, type Paper } from "./paper";

type Analysis = { board: Paper; level: Level } | { local: Paper; remote: Paper };
self.onmessage = ({ data }: MessageEvent<Analysis>) => {
  self.postMessage("board" in data ? hintPaper(data.board, data.level) : comparePaper(data.local, data.remote));
};
