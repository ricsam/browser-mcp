import { constants, createWriteStream } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Download } from 'playwright-core';
import type { DownloadSettlement } from '../browser/download-guard.js';
import { LIMITS } from './contracts.js';

/** Allowlisted, scope-private evidence only: no URL, path, browser error text or content. */
export interface CaptureEvidence {
  method: 'completed-browser-file';
  stage: 'completion' | 'browser-file' | 'copy' | 'verification' | 'verified';
  browserCompletion: 'pending' | 'completed' | 'failed';
  browser?: { size: number; sha256?: string };
  retained?: { size: number; sha256: string };
  comparison: 'pending' | 'matched' | 'mismatched';
  cleanup?: 'retained' | 'deleted' | 'browser-context';
  diagnostic?: { id: string; operation: 'completion' | 'path' | 'open' | 'stat' | 'copy' | 'verification'; reason: CaptureReason };
  sourceAvailability?: 'present' | 'unavailable' | 'unconfirmed' | 'unsafe';
}
export type CaptureReason = 'ENOENT' | 'EACCES' | 'EPERM' | 'ELOOP' | 'ENOTDIR' | 'EMFILE' | 'ENFILE' | 'EIO' | 'ENOSPC' |
  'not-regular-file' | 'unsafe-path' | 'source-changed' | 'outside-spool' | 'quota-exceeded' | 'browser-failed' | 'cancelled' | 'unknown';
const filesystemReasons = new Set(['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EIO', 'ENOSPC']);
/** What capture uses of a browser download: a Playwright Download or a guard-adopted one. */
export type DownloadHandle = Pick<Download, 'failure' | 'path' | 'cancel' | 'delete'>;
/** Browser-level download guard and quota hooks. All optional: capture still works without them. */
export interface CaptureHooks {
  /** Confirms this capture owns the exact Chrome GUID; false if another capture does. */
  claim?(guid: string): boolean;
  /** The download failed before confirming its GUID: undo its tentative match. */
  release?(): void;
  /** Chrome's own settlement for a GUID, including where it wrote the file. */
  settlement?(guid: string): Promise<DownloadSettlement> | undefined;
  isSpoolPath?(filePath: string, guid: string): boolean;
  /** Reserves capacity for the measured completed source and its copy; throws CaptureError. */
  reserve?(size: number): void;
  /** Chrome reported the download complete; copying and verification start now. */
  completed?(): void;
}
/** Private runtime object, never serialized. The source stays in the owned Chrome spool. */
export interface CaptureSource {
  download: DownloadHandle;
  directory: string;
  path?: string;
  identity?: { dev: number; ino: number };
  /** Size of the completed source whenever it was measured. */
  size?: number;
  hooks?: CaptureHooks;
}
const SETTLEMENT_WAIT_MS = 5000;
/** Resolves with the promise's value, or undefined after ms or on rejection. */
function within<T>(promise: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!promise) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
  });
}
export function captureEvidence(): CaptureEvidence {
  return { method: 'completed-browser-file', stage: 'completion', browserCompletion: 'pending', comparison: 'pending' };
}
function reasonFor(error: unknown): CaptureReason {
  if (error instanceof CaptureError) return error.reason;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && filesystemReasons.has(code) ? code as CaptureReason : 'unknown';
}
/** Presence is not readability or successful capture. Never follow a symlink. */
export async function sourceAvailability(source: CaptureSource): Promise<NonNullable<CaptureEvidence['sourceAvailability']>> {
  if (!source.path) return 'unconfirmed';
  try {
    const stat = await lstat(source.path);
    if (!stat.isFile() || stat.isSymbolicLink()) return 'unsafe';
    if (source.identity && (source.identity.dev !== stat.dev || source.identity.ino !== stat.ino)) return 'unsafe';
    source.identity ??= { dev: stat.dev, ino: stat.ino };
    source.size ??= stat.size;
    return 'present';
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(reasonFor(error)) ? 'unavailable' : 'unconfirmed';
  }
}
export interface ContentValidation {
  status: 'not-validated' | 'empty-file' | 'empty-document';
  code?: 'empty_file' | 'empty_document';
  warning?: string;
}
export class CaptureError extends Error {
  constructor(readonly code: string, readonly reason: CaptureReason = 'unknown') { super(code); }
}

/** Stop waiting on browser IPC when capture is revoked; never retry the website. */
export async function duringCapture<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new CaptureError('download_capture_cancelled', 'cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

export function contentValidation(name: string, size: number): ContentValidation {
  // Integrity is not semantic/document validation. Nonempty bytes may still be invalid.
  if (size !== 0) return { status: 'not-validated' };
  if (/\.(pdf|eml)$/i.test(name)) return {
    status: 'empty-document', code: 'empty_document',
    warning: 'The completed browser file is empty. These are not usable document bytes. Do not automatically repeat the website action.',
  };
  return {
    status: 'empty-file', code: 'empty_file',
    warning: 'The completed browser file is empty. This may be intentional; no document validity is implied.',
  };
}

export async function captureDownload(browserSource: CaptureSource, destination: string, signal: AbortSignal, evidence: CaptureEvidence) {
  const { download } = browserSource;
  const hooks = browserSource.hooks ?? {};
  let operation: NonNullable<CaptureEvidence['diagnostic']>['operation'] = 'completion';
  let source: FileHandle | undefined;
  let retained: FileHandle | undefined;
  try {
    // Both APIs wait for browser completion. Never accept createReadStream EOF as
    // proof of success: Playwright's stream dispatcher can turn a file read error
    // into EOF. The CLI owns a local CDP browser, so an unavailable local path is a
    // verification failure, not permission to fall back to an unchecked stream.
    const failure = await duringCapture(download.failure(), signal);
    evidence.browserCompletion = failure === null ? 'completed' : 'failed';
    if (failure !== null) throw new CaptureError('download_capture_browser_failed', 'browser-failed');
    hooks.completed?.();
    operation = 'path';
    const path = await duringCapture(download.path(), signal);
    signal.throwIfAborted();
    evidence.stage = 'browser-file';
    // No host-path API or alternate-path/stream fallback. CDP and Playwright must
    // agree on the private spool; a caller can only select the original download.
    if (dirname(resolve(path)) !== resolve(browserSource.directory) || (browserSource.path && path !== browserSource.path))
      throw new CaptureError('download_capture_source_unavailable', 'unsafe-path');
    browserSource.path = path;
    const guid = basename(path);
    if (hooks.claim && !hooks.claim(guid)) throw new CaptureError('download_capture_source_unavailable', 'source-changed');
    // Download.path() is computed from the GUID, not from where Chrome wrote the
    // bytes. Chrome reports its actual target on completion: if routing ever
    // escaped the private spool, say so instead of reporting a bare ENOENT.
    const settled = await duringCapture(within(hooks.settlement?.(guid), SETTLEMENT_WAIT_MS), signal);
    if (settled?.state === 'completed' && settled.filePath && hooks.isSpoolPath && !hooks.isSpoolPath(settled.filePath, guid))
      throw new CaptureError('download_capture_source_unavailable', 'outside-spool');
    operation = 'open';
    // NONBLOCK prevents a substituted FIFO from hanging before stat rejects it.
    source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    operation = 'stat';
    const before = await source.stat();
    if (!before.isFile()) throw new CaptureError('download_capture_source_unavailable', 'not-regular-file');
    if (browserSource.identity && (before.dev !== browserSource.identity.dev || before.ino !== browserSource.identity.ino))
      throw new CaptureError('download_capture_source_unavailable', 'source-changed');
    browserSource.identity = { dev: before.dev, ino: before.ino };
    browserSource.size = before.size;
    evidence.sourceAvailability = 'present';
    evidence.browser = { size: before.size };
    if (before.size > LIMITS.file) throw new CaptureError('download_quota_exceeded', 'quota-exceeded');
    // Capacity is reserved for measured bytes at completion, not for the
    // largest possible file at download start.
    hooks.reserve?.(before.size);
    signal.throwIfAborted();
    evidence.stage = 'copy';
    operation = 'copy';
    let size = 0;
    const hash = createHash('sha256');
    const bound = new Transform({ transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > LIMITS.file) return callback(new CaptureError('download_quota_exceeded', 'quota-exceeded'));
      hash.update(chunk);
      callback(null, chunk);
    } });
    await pipeline(
      source.createReadStream({ start: 0, autoClose: false }), bound,
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal },
    );
    const sourceHash = hash.digest('hex');
    evidence.browser.sha256 = sourceHash;
    evidence.stage = 'verification';
    operation = 'verification';
    retained = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
    const disk = await retained.stat();
    if (!disk.isFile() || disk.size > LIMITS.file) throw new CaptureError('download_capture_mismatch');
    let diskSize = 0;
    const diskHash = createHash('sha256');
    for await (const chunk of retained.createReadStream({ start: 0, autoClose: false, signal })) {
      diskSize += chunk.length;
      if (diskSize > LIMITS.file) throw new CaptureError('download_quota_exceeded', 'quota-exceeded');
      diskHash.update(chunk);
    }
    evidence.retained = { size: diskSize, sha256: diskHash.digest('hex') };
    const after = await source.stat();
    const diskAfter = await retained.stat();
    if (size !== before.size || disk.size !== size || diskSize !== size || evidence.retained.sha256 !== sourceHash ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        diskAfter.size !== disk.size || diskAfter.mtimeMs !== disk.mtimeMs || diskAfter.ctimeMs !== disk.ctimeMs) {
      evidence.comparison = 'mismatched';
      throw new CaptureError('download_capture_mismatch', 'source-changed');
    }
    signal.throwIfAborted();
    evidence.comparison = 'matched';
    evidence.stage = 'verified';
    return { size, sha256: sourceHash };
  } catch (error) {
    const reason = signal.aborted ? 'cancelled' : reasonFor(error);
    evidence.diagnostic = { id: randomUUID(), operation, reason };
    evidence.sourceAvailability = ['unsafe-path', 'source-changed', 'not-regular-file', 'ELOOP'].includes(reason)
      ? 'unsafe' : await sourceAvailability(browserSource);
    throw error instanceof CaptureError ? error : new CaptureError(
      signal.aborted ? 'download_capture_cancelled' : ['path', 'open', 'stat'].includes(operation)
        ? 'download_capture_source_unavailable' : 'download_capture_failed', reason);
  } finally {
    // A close error must not replace the allowlisted failure evidence.
    await retained?.close().catch(() => {});
    await source?.close().catch(() => {});
  }
}

/** Playwright swallows unlink errors. Only local absence proves cleanup. */
export async function cleanupDownload(source: CaptureSource, evidence?: CaptureEvidence) {
  const hooks = source.hooks ?? {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      (async () => {
        let failed = false;
        if (!source.path) {
          const path = await source.download.path().catch(() => { failed = true; return undefined; });
          if (path && dirname(resolve(path)) === resolve(source.directory)) source.path = path;
        }
        // Another capture (a download the guard adopted as shared) owns this exact
        // file, so it is not this capture's to delete. Claiming also keeps a
        // rejected or discarded download from being adopted later.
        if (source.path && hooks.claim && !hooks.claim(basename(source.path))) return true;
        await source.download.delete().catch(() => {});
        if (!source.path) {
          // Failed or cancelled before completion, so no completed file exists.
          // The download guard removes the GUID's partial file when Chrome settles
          // it; undo this download's tentative match. Without a guard, leave the
          // conservative reservation to context/run cleanup instead of guessing.
          if (!failed || !hooks.release) return false;
          hooks.release();
          return true;
        }
        // This is an exact file inside our exclusive spool, not a host-path API.
        // unlink removes the leaf itself, including a refused symlink, never its target.
        await unlink(source.path).catch(() => {});
        try { await lstat(source.path); return false; }
        catch (error) { return reasonFor(error) === 'ENOENT'; }
      })(),
      new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 2000); timer.unref?.(); }),
    ]);
    // A slow cancellation is not unconfirmed cleanup: a download that has not
    // completed has no file of its own, and with the guard whatever Chrome leaves
    // is removed when it settles (this cleanup also finishes in the background).
    // Only a completed file whose removal is unconfirmed keeps its reservation.
    const deleted = outcome === 'timeout' ? !source.path && !!hooks.release : outcome;
    if (evidence) evidence.cleanup = deleted ? 'deleted' : 'browser-context';
    return deleted;
  } finally { clearTimeout(timer); }
}
