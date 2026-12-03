import { RuntimeFault } from "../runtime/failures";
import { REF_PATTERN } from "../../../shared/browser-refs";

/** Upload bytes travel in bounded RPC messages; no whole-file buffering on the server. */
export const BROWSER_UPLOAD_CHUNK_BYTES = 1024 * 1024;
export const BROWSER_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export type BrowserUploadFile = { filename: string; size: number };
export type BrowserUploadChunk = BrowserUploadFile & {
  type: "browser_upload_read";
  version: string;
  offset: number;
  base64: string;
};
export type BrowserUploadReadInput = { filePath: string; offset: number; version?: string; metadataOnly?: boolean };

export function validateUploadFile(value: unknown): BrowserUploadFile {
  const file = value as BrowserUploadFile | null;
  if (
    !file ||
    typeof file.filename !== "string" ||
    !file.filename ||
    /[\\/\0]/.test(file.filename) ||
    file.filename === "." ||
    file.filename === ".." ||
    Buffer.byteLength(file.filename) > 255
  ) {
    throw new Error("Upload filename must be a single filename of at most 255 bytes.");
  }
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error("Invalid upload file size.");
  return { filename: file.filename, size: file.size };
}

export function decodeUploadChunk(base64: unknown): Buffer {
  if (typeof base64 !== "string" || base64.length > Math.ceil(BROWSER_UPLOAD_CHUNK_BYTES / 3) * 4) {
    throw new Error("Upload chunk exceeds the 1 MiB limit.");
  }
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > BROWSER_UPLOAD_CHUNK_BYTES) throw new Error("Upload chunk exceeds the 1 MiB limit.");
  if (bytes.toString("base64") !== base64) throw new Error("Invalid upload chunk encoding.");
  return bytes;
}

export function parseUploadTarget(input: Record<string, unknown>): { ref?: string; selector?: string; chooserId?: string } {
  const ref = input.ref ?? undefined;
  const selector = input.selector ?? undefined;
  const chooserId = input.chooserId ?? undefined;
  if ([ref, selector, chooserId].filter(value => value !== undefined).length !== 1) throw new Error("Provide exactly one of ref, selector or chooserId for the file input.");
  if (chooserId !== undefined) {
    if (typeof chooserId !== "string" || !/^[a-f0-9-]{36}$/.test(chooserId)) throw new Error("Invalid chooserId; use the current file chooser event id.");
    return { chooserId };
  }
  if (ref !== undefined) {
    if (typeof ref !== "string" || !REF_PATTERN.test(ref))
      throw new Error("Invalid file input ref; use browser_read_page to get a fresh ref.");
    return { ref };
  }
  if (typeof selector !== "string" || !selector.trim()) throw new Error("File input selector must be a non-empty string.");
  return { selector };
}

const refuse = (code: string, recovery: string, details?: Record<string, unknown>) => new RuntimeFault(code, recovery, true, details, true);
/**
 * Refusals before any file is attached (!729): the runtime sent nothing to the
 * page, so they are definite and retry-safe. Codes, messages (failures.ts) and
 * recovery texts are constant.
 */
export const uploadRefusal = {
  notFound: () =>
    refuse(
      "file_input_not_found",
      "Read the page again with browser_read_page (a ref is valid only for the page it was read from), then pass the file input's current ref, a selector that matches it, or the chooserId of an open file chooser. Nothing was attached.",
    ),
  ambiguous: (matchCount: number) =>
    refuse("file_input_ambiguous", "Pass a selector that matches only the intended file input, or its ref from browser_read_page. Nothing was attached.", { matchCount }),
  invalidSelector: () =>
    refuse("invalid_browser_input", "Pass a valid CSS selector, or the file input's ref from browser_read_page. Nothing was attached.", {
      problem: "The file input selector is not a valid selector.",
    }),
  notFileInput: () =>
    refuse(
      "not_a_file_input",
      "Pass the file input itself, an input of type file that pages often hide behind a styled button: find it with browser_read_page or browser_inspect, or click the button and pass the chooserId that browser_events reports. Nothing was attached.",
    ),
  single: (files: number) =>
    refuse("file_input_single", "Attach one file to this input, or use a file input that takes several (one with the multiple attribute). Nothing was attached.", { files }),
  chooserExpired: () =>
    refuse("file_chooser_expired", "Open the file chooser again with the page's own control and pass the new chooserId that browser_events reports. Nothing was attached."),
  changed: () => refuse("target_changed", "Observe the tab again with browser_read_page, then attach the files to its current file input. Nothing was attached."),
};
