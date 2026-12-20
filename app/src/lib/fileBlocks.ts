import { UPLOAD_LIMIT } from "../proto";
import type { FileReply } from "./fileWorker";
import { hex } from "./bytes";

/** One request owns this buffer until the trailing file metadata is verified. */
export class FileBlocks {
  private data?: Uint8Array<ArrayBuffer>;
  private offset = 0;

  private progress: (received: number, size: number) => void;

  constructor(progress: (received: number, size: number) => void) {
    this.progress = progress;
  }

  append(bytes: Uint8Array, size: number, last: boolean) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > UPLOAD_LIMIT || !bytes.length) return false;
    const end = this.offset + bytes.length;
    if (end > size || last !== (end === size) || this.data && this.data.length !== size) return false;
    this.data ??= new Uint8Array(size);
    this.data.set(bytes, this.offset);
    this.offset = end;
    this.progress(end, size);
    return true;
  }

  async finish(file: FileReply) {
    if (!this.data) return;
    // The inline decoder replaces data with a prepared blob. Neither
    // representation may accompany an independently verified raw payload.
    if (file.data !== null || file.decoded !== undefined || !file.digest ||
        this.offset !== file.size || this.data.length !== file.size ||
        hex(new Uint8Array(await crypto.subtle.digest("SHA-256", this.data))) !== file.digest) {
      throw new Error("invalid file response");
    }
    return this.data.buffer;
  }
}
