import fs from "node:fs";
import path from "node:path";
import { createHash, type Hash } from "node:crypto";
import { decodeUploadChunk, validateUploadFile, type BrowserUploadFile } from "./upload-input";

type StagedFile = BrowserUploadFile & { path: string; offset: number; hash: Hash };
type Upload<T> = {
  tabId: string;
  directory: string;
  files: StagedFile[];
  target: T;
  attached: boolean;
  timer: ReturnType<typeof setTimeout>;
};

/** Owns only private, generated directories. Source paths are never accepted on the browser host. */
export class BrowserUploadStore<T> {
  private readonly directory: string;
  private readonly uploads = new Map<string, Upload<T>>();

  constructor(
    root: string,
    private readonly releaseTarget: (target: T) => void = () => undefined,
  ) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    this.directory = fs.mkdtempSync(path.join(root, "run-"));
  }

  begin(id: string, tabId: string, files: unknown, target: T): void {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || this.uploads.has(id)) throw new Error("Invalid or duplicate upload id.");
    if (!Array.isArray(files) || files.length === 0 || files.length > 100) throw new Error("Upload requires between 1 and 100 files.");
    const metadata = files.map(validateUploadFile);
    const directory = fs.mkdtempSync(path.join(this.directory, "upload-"));
    try {
      const staged = metadata.map((file, index) => {
        const parent = path.join(directory, String(index));
        fs.mkdirSync(parent, { mode: 0o700 });
        const filePath = path.join(parent, file.filename);
        fs.closeSync(fs.openSync(filePath, "wx", 0o600));
        return { ...file, path: filePath, offset: 0, hash: createHash("sha256") };
      });
      const timer = setTimeout(() => this.abort(id, tabId), 5 * 60 * 1000);
      timer.unref();
      this.uploads.set(id, { tabId, directory, files: staged, target, attached: false, timer });
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private get(id: unknown, tabId: string): Upload<T> {
    const upload = typeof id === "string" ? this.uploads.get(id) : undefined;
    if (!upload || upload.tabId !== tabId) throw new Error("Upload is missing, expired, or belongs to another tab.");
    if (upload.attached) throw new Error("Upload has already been attached.");
    upload.timer.refresh();
    return upload;
  }

  append(id: unknown, tabId: string, index: unknown, offset: unknown, base64: unknown): void {
    const upload = this.get(id, tabId);
    const file = typeof index === "number" && Number.isInteger(index) ? upload.files[index] : undefined;
    if (!file || offset !== file.offset) throw new Error("Invalid upload file index or chunk offset.");
    const bytes = decodeUploadChunk(base64);
    if (bytes.length === 0 || file.offset + bytes.length > file.size)
      throw new Error("Upload chunk does not match the declared file size.");
    const fd = fs.openSync(file.path, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
      let written = 0;
      while (written < bytes.length) {
        const count = fs.writeSync(fd, bytes, written, bytes.length - written, file.offset + written);
        if (!count) throw new Error("Could not write upload chunk.");
        written += count;
      }
    } finally {
      fs.closeSync(fd);
    }
    file.hash.update(bytes);
    file.offset += bytes.length;
  }

  ready(id: unknown, tabId: string, hashes: unknown): { target: T; paths: string[]; files: BrowserUploadFile[] } {
    const upload = this.get(id, tabId);
    if (!Array.isArray(hashes) || hashes.length !== upload.files.length) throw new Error("Upload requires a checksum for every file.");
    for (const [index, file] of upload.files.entries()) {
      if (file.offset !== file.size || file.hash.copy().digest("hex") !== hashes[index])
        throw new Error("Upload is incomplete or its checksum does not match.");
    }
    return {
      target: upload.target,
      paths: upload.files.map((file) => file.path),
      files: upload.files.map(({ filename, size }) => ({ filename, size })),
    };
  }

  attached(id: string, tabId: string): void {
    const upload = this.get(id, tabId);
    upload.attached = true;
    clearTimeout(upload.timer);
    // Keep bytes alive for File objects and delayed form submissions until tab close or process exit.
  }

  abort(id: string, tabId: string): void {
    const upload = this.uploads.get(id);
    if (!upload || upload.tabId !== tabId || upload.attached) return;
    this.remove(id, upload);
  }

  private remove(id: string, upload: Upload<T>): void {
    clearTimeout(upload.timer);
    this.uploads.delete(id);
    this.releaseTarget(upload.target);
    fs.rmSync(upload.directory, { recursive: true, force: true });
  }

  closeTab(tabId: string): void {
    for (const [id, upload] of this.uploads) if (upload.tabId === tabId) this.remove(id, upload);
  }

  close(): void {
    for (const [id, upload] of this.uploads) this.remove(id, upload);
    fs.rmSync(this.directory, { recursive: true, force: true });
  }
}
