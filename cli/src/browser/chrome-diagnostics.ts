import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, rmdir } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const CHROME_DIAGNOSTIC_LIMITS = Object.freeze({ lineCharacters: 4096, eventCount: 32 });
export const CHROME_INCIDENT_LIMITS = Object.freeze({ bytes: 32768, count: 20, ageMs: 30 * 24 * 60 * 60 * 1000 });
const classifications = ['display', 'sandbox', 'profile-lock', 'disk', 'crashpad', 'fatal-check', 'process-crash'] as const;
const severities = ['info', 'warning', 'error', 'fatal', 'unknown'] as const;
type Classification = typeof classifications[number];
type Severity = typeof severities[number];
export interface ChromeDiagnosticSnapshot {
  schemaVersion: 1;
  severityCounts: Record<Severity, number>;
  classifications: Record<Classification, number>;
  unknownLines: number;
  overlongLines: number;
  droppedEvents: number;
  lastEvents: { classification: Classification; severity: Severity }[];
  limits: typeof CHROME_DIAGNOSTIC_LIMITS;
}
const increment = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, n + 1);
const counts = <T extends string>(keys: readonly T[]): Record<T, number> => Object.fromEntries(keys.map(k => [k, 0])) as Record<T, number>;

/** No captured text ever leaves this bounded streaming classifier. */
export class ChromeDiagnostics {
  private pending = '';
  private discarding = false;
  private ended = false;
  private state: ChromeDiagnosticSnapshot = {
    schemaVersion: 1, severityCounts: counts(severities), classifications: counts(classifications),
    unknownLines: 0, overlongLines: 0, droppedEvents: 0, lastEvents: [], limits: CHROME_DIAGNOSTIC_LIMITS,
  };
  push(chunk: string): void {
    if (this.ended) return;
    // Never split or concatenate a whole chunk: even a single huge line stays bounded.
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline < 0 ? chunk.length : newline;
      if (!this.discarding) {
        if (this.pending.length + end - start > CHROME_DIAGNOSTIC_LIMITS.lineCharacters) {
          this.pending = '';
          this.discarding = true;
          this.state.overlongLines = increment(this.state.overlongLines);
        } else this.pending += chunk.slice(start, end);
      }
      if (newline < 0) break;
      if (!this.discarding) this.line(this.pending);
      this.pending = '';
      this.discarding = false;
      start = newline + 1;
    }
  }
  finish(): void {
    if (this.ended) return;
    if (!this.discarding && this.pending) this.line(this.pending);
    this.pending = '';
    this.discarding = false;
    this.ended = true;
  }
  snapshot(): ChromeDiagnosticSnapshot { return structuredClone(this.state); }
  private line(line: string): void {
    if (!line.trim()) return;
    const severity: Severity = /\bFATAL\b|Check failed[.:]|Received signal (?:6|11)\b/.test(line) ? 'fatal'
      : /\bERROR\b/.test(line) ? 'error' : /\bWARNING\b/.test(line) ? 'warning'
        : /\bINFO\b/.test(line) ? 'info' : 'unknown';
    this.state.severityCounts[severity] = increment(this.state.severityCounts[severity]);
    // These expressions only select constants; matches/captures are never retained.
    const classification: Classification | undefined = /Check failed[.:]|CHECK failed|DCHECK failed/.test(line) ? 'fatal-check'
      : /Missing X server|cannot open display|Failed to connect to (?:Wayland|X server)|ozone_platform_x11|WAYLAND_DISPLAY/.test(line) ? 'display'
        : /No usable sandbox|SUID sandbox|sandbox_linux|Failed to move to new namespace|zygote_host_impl_linux/.test(line) ? 'sandbox'
          : /ProcessSingleton|SingletonLock|profile.*(?:in use|locked)|user data directory is already in use/i.test(line) ? 'profile-lock'
            : /No space left on device|Disk quota exceeded|ENOSPC/.test(line) ? 'disk'
              : /crashpad|crash_report_database/i.test(line) ? 'crashpad'
                : /Received signal (?:6|11)\b|Segmentation fault|Trace\/breakpoint trap/.test(line) ? 'process-crash' : undefined;
    if (!classification) { this.state.unknownLines = increment(this.state.unknownLines); return; }
    this.state.classifications[classification] = increment(this.state.classifications[classification]);
    if (this.state.lastEvents.length === CHROME_DIAGNOSTIC_LIMITS.eventCount) {
      this.state.lastEvents.shift();
      this.state.droppedEvents = increment(this.state.droppedEvents);
    }
    this.state.lastEvents.push({ classification, severity });
  }
}

export interface ChromeIncident {
  schemaVersion: 1;
  timestamp: string;
  startedAt: string;
  profile: string;
  instanceId: string;
  pid: number | null;
  cliVersion: string;
  chromeVersion: string | null;
  outcome: 'abnormal-exit' | 'startup-failure' | 'disconnected';
  stage: string;
  reason: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  shutdownRequested: boolean;
  shutdownReason: string | null;
  disconnectObserved: boolean;
  exitDuringCleanup: boolean;
  diagnostics: ChromeDiagnosticSnapshot;
}
const fail = (): never => { throw new Error('Chrome incident storage unavailable'); };
const safeCount = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail();
function safeSnapshot(input: ChromeDiagnosticSnapshot): ChromeDiagnosticSnapshot {
  if (input.schemaVersion !== 1 || !Array.isArray(input.lastEvents) || input.lastEvents.length > CHROME_DIAGNOSTIC_LIMITS.eventCount) fail();
  return {
    schemaVersion: 1,
    severityCounts: Object.fromEntries(severities.map(k => [k, safeCount(input.severityCounts[k])])) as Record<Severity, number>,
    classifications: Object.fromEntries(classifications.map(k => [k, safeCount(input.classifications[k])])) as Record<Classification, number>,
    unknownLines: safeCount(input.unknownLines), overlongLines: safeCount(input.overlongLines), droppedEvents: safeCount(input.droppedEvents),
    lastEvents: input.lastEvents.map(e => {
      if (!classifications.includes(e.classification) || !severities.includes(e.severity)) fail();
      return { classification: e.classification, severity: e.severity };
    }), limits: CHROME_DIAGNOSTIC_LIMITS,
  };
}
function metadata(record: ChromeIncident): ChromeIncident {
  const text = (s: string): string => typeof s === 'string' && s.length <= 256 && /^[\x20-\x7e]*$/.test(s) ? s : fail();
  const date = (s: string): string => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s)) ? s : fail();
  const integer = (n: number | null): number | null => n === null || Number.isSafeInteger(n) ? n : fail();
  const bool = (b: boolean): boolean => typeof b === 'boolean' ? b : fail();
  if (record.schemaVersion !== 1 || !['abnormal-exit', 'startup-failure', 'disconnected'].includes(record.outcome)) fail();
  return {
    schemaVersion: 1, timestamp: date(record.timestamp), startedAt: date(record.startedAt),
    profile: text(record.profile), instanceId: text(record.instanceId), pid: integer(record.pid),
    cliVersion: text(record.cliVersion), chromeVersion: record.chromeVersion === null ? null : text(record.chromeVersion),
    outcome: record.outcome, stage: text(record.stage), reason: text(record.reason), exitCode: integer(record.exitCode),
    signal: record.signal === null ? null : /^SIG[A-Z0-9]+$/.test(record.signal) ? record.signal : fail(),
    shutdownRequested: bool(record.shutdownRequested), shutdownReason: record.shutdownReason === null ? null : text(record.shutdownReason),
    disconnectObserved: bool(record.disconnectObserved), exitDuringCleanup: bool(record.exitDuringCleanup), diagnostics: safeSnapshot(record.diagnostics),
  };
}
async function ancestors(path: string): Promise<void> {
  let current = parse(path).root;
  for (const segment of path.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, segment);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
  }
}
async function privateDirectory(path: string): Promise<void> {
  await ancestors(dirname(path));
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) fail();
}
const filenamePattern = /^incident-\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;
async function retained(path: string): Promise<{ ino: number; dev: number; timestamp: number } | null> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > CHROME_INCIDENT_LIMITS.bytes) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await handle.stat();
    if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1 || actual.size > CHROME_INCIDENT_LIMITS.bytes || actual.uid !== process.getuid?.() || (actual.mode & 0o777) !== 0o600) return null;
    const buffer = Buffer.alloc(CHROME_INCIDENT_LIMITS.bytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await handle.read(buffer, length, buffer.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length > CHROME_INCIDENT_LIMITS.bytes) return null;
    const input = JSON.parse(buffer.subarray(0, length).toString('utf8'));
    if (input.diagnosticFile !== path) return null;
    const clean = metadata(input);
    // Unknown records, including extra fields, are not ours to scavenge.
    if (JSON.stringify(input) !== JSON.stringify({ ...clean, diagnosticFile: path })) return null;
    return { ino: stat.ino, dev: stat.dev, timestamp: Date.parse(clean.timestamp) };
  } catch { return null; } finally { await handle.close(); }
}

/** Caller supplies trusted lifecycle metadata, never exception messages or stderr. */
export async function writeChromeIncident(root: string, record: ChromeIncident): Promise<string> {
  try {
    if (process.platform === 'win32' || !process.getuid) fail();
    const base = resolve(root);
    await privateDirectory(base);
    const directory = join(base, 'diagnostics');
    await privateDirectory(directory);
    const lock = join(directory, '.retention-lock');
    let acquired = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await mkdir(lock, { mode: 0o700 }); acquired = true; break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // The current writer may release between EEXIST and lstat. Retry only
        // that known absence; never remove a lock whose ownership is uncertain.
        const stat = await lstat(lock).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
        if (!stat) continue;
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) fail();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    if (!acquired) fail(); // Never remove an uncertain/stale lock.
    const lockStat = await lstat(lock);
    try {
      await privateDirectory(base);
      await privateDirectory(directory);
      const path = join(directory, `incident-${Date.now()}-${randomUUID()}.json`);
      const clean = metadata(record);
      const json = JSON.stringify({ ...clean, diagnosticFile: path });
      if (Buffer.byteLength(json) > CHROME_INCIDENT_LIMITS.bytes) fail();
      const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) fail();
        await handle.chmod(0o600);
        await handle.writeFile(json); await handle.sync();
      } finally { await handle.close(); }
      const entries: { path: string; ino: number; dev: number; timestamp: number }[] = [];
      for (const name of await readdir(directory)) {
        if (!filenamePattern.test(name)) continue;
        const candidate = join(directory, name);
        const entry = await retained(candidate);
        if (entry) entries.push({ path: candidate, ...entry });
      }
      entries.sort((a, b) => b.timestamp - a.timestamp || b.path.localeCompare(a.path));
      let kept = 0;
      for (const entry of entries) {
        // Always preserve the incident just written, even if its clock is old.
        if (entry.path === path) continue;
        kept++;
        if (kept < CHROME_INCIDENT_LIMITS.count && entry.timestamp >= Date.now() - CHROME_INCIDENT_LIMITS.ageMs) continue;
        const stat = await lstat(entry.path);
        if (stat.ino === entry.ino && stat.dev === entry.dev && stat.nlink === 1 && stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600 && stat.isFile() && !stat.isSymbolicLink()) await unlink(entry.path);
      }
      return path;
    } finally {
      const current = await lstat(lock);
      if (current.ino === lockStat.ino && current.dev === lockStat.dev && current.isDirectory() && !current.isSymbolicLink()) await rmdir(lock);
    }
  } catch { return fail(); }
}
