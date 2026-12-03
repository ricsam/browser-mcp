import { CLI_VERSION as cliVersion } from '../version'
import { ChromeDiagnostics, writeChromeIncident, type ChromeIncident } from './chrome-diagnostics'

export type ChromeStage = 'discovery' | 'artifacts' | 'port' | 'spawn' | 'endpoint' | 'connection' | 'context' | 'webdriver' | 'running'
export type ShutdownReason = 'signal' | 'local-stop' | 'group-stop' | 'owner-close'
export type ChromeFailureReason = 'chrome-not-found' | 'preparation-failed' | 'spawn-failed' | 'child-exited-before-ready' | 'unexpected-endpoint' | 'timeout' | 'connection-failed' | 'missing-context' | 'context-setup-failed' | 'missing-blank-page' | 'webdriver-check-failed'
type Observation = { timestamp: string; stage: ChromeStage }
type Exit = Observation & { code: number | null; signal: NodeJS.Signals | null; cleanup: boolean }
export type ChromeResult = { outcome: ChromeIncident['outcome'] | 'requested-shutdown' | 'normal-exit'; failed: boolean; summary: string }

/** Only typed lifecycle facts enter reports; never retain exceptions or CDP URLs. */
export class ChromeLifecycle {
  readonly diagnostics = new ChromeDiagnostics()
  readonly startedAt = new Date().toISOString()
  readonly ended: Promise<void>
  private wake!: () => void
  private stage: ChromeStage = 'discovery'
  private pid: number | null = null
  private chromeVersion: string | null = null
  private ready = false
  private exit?: Exit
  private disconnect?: Observation
  private failure?: Observation & { reason: ChromeFailureReason }
  private shutdown?: ShutdownReason
  private requestedBeforeEnd = false
  private cleanup = false
  private reporting?: Promise<ChromeResult>

  constructor(private readonly identity: { root?: string; profile: string; instanceId: string }) {
    this.ended = new Promise(resolve => { this.wake = resolve })
  }
  setStage(stage: ChromeStage) { this.stage = stage }
  setPid(pid: number | undefined) { this.pid = pid ?? null }
  setVersion(version: string) { if (/^\d{1,5}\.\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) this.chromeVersion = version }
  started() { this.ready = true; this.stage = 'running' }
  private observation(): Observation { return { timestamp: new Date().toISOString(), stage: this.stage } }
  childExited(code: number | null, signal: NodeJS.Signals | null) {
    this.exit ??= { ...this.observation(), code, signal, cleanup: this.cleanup }
    this.wake()
  }
  disconnected() { this.disconnect ??= this.observation(); this.wake() }
  fail(reason: ChromeFailureReason) {
    if (!this.exit || this.exit.cleanup) this.failure ??= { ...this.observation(), reason }
    this.wake()
  }
  requestShutdown(reason: ShutdownReason) {
    // Internal cleanup is not an operator stop. A late operator stop is recorded,
    // but must not reclassify an already observed exit/disconnect/startup failure.
    const ended = this.hasEnded
    if (reason === 'owner-close' && ended) return
    if (!this.shutdown) { this.shutdown = reason; this.requestedBeforeEnd = !ended }
  }
  beginCleanup() { this.cleanup = true }
  get needsExitGrace() { return !!this.disconnect && !this.exit && !this.failure && !this.requestedBeforeEnd }
  get hasEnded() { return !!(this.exit || this.disconnect || this.failure) }

  report(): Promise<ChromeResult> { return this.reporting ??= this.makeReport() }
  private async makeReport(): Promise<ChromeResult> {
    this.diagnostics.finish()
    const nativeExit = this.exit && !this.exit.cleanup
    const abnormal = nativeExit && (this.exit!.code !== 0 || this.exit!.signal !== null)
    const outcome: ChromeResult['outcome'] = this.requestedBeforeEnd ? 'requested-shutdown'
      : this.failure ? 'startup-failure'
      : nativeExit && !this.ready ? 'startup-failure'
      : abnormal ? 'abnormal-exit'
      : nativeExit ? 'normal-exit'
      : 'disconnected'
    const observation = this.failure ?? (nativeExit ? this.exit : this.disconnect) ?? this.observation()
    const reason = this.failure?.reason ?? (outcome === 'disconnected' ? 'transport-or-context-closed-without-child-exit' : outcome === 'startup-failure' ? 'child-exited-before-ready' : outcome)
    const failed = outcome !== 'requested-shutdown' && outcome !== 'normal-exit'
    let location = ''
    if (failed) {
      if (this.identity.root) {
        try {
          const file = await writeChromeIncident(this.identity.root, {
            schemaVersion: 1, ...observation, startedAt: this.startedAt,
            profile: this.identity.profile, instanceId: this.identity.instanceId, pid: this.pid,
            cliVersion, chromeVersion: this.chromeVersion, outcome, reason,
            exitCode: this.exit?.code ?? null, signal: this.exit?.signal ?? null,
            shutdownRequested: !!this.shutdown, shutdownReason: this.shutdown ?? null,
            disconnectObserved: !!this.disconnect, exitDuringCleanup: this.exit?.cleanup ?? false,
            diagnostics: this.diagnostics.snapshot(),
          })
          // JSON quoting prevents terminal control sequences from local home paths.
          location = ` Diagnostics: ${JSON.stringify(file)}.`
        } catch { location = ' Diagnostics could not be saved (private storage unavailable); original failure retained.' }
      } else location = ' Diagnostics storage was not configured.'
    }
    const label = outcome === 'abnormal-exit' ? 'Chrome terminated abnormally'
      : outcome === 'startup-failure' ? 'Chrome startup failed'
      : outcome === 'disconnected' ? 'Chrome transport/context disconnected (not proof of a Chrome crash)'
      : outcome === 'normal-exit' ? 'Chrome exited normally' : 'Chrome shutdown requested'
    const summary = `${observation.timestamp} ${label}; profile=${this.identity.profile} instance=${this.identity.instanceId} PID=${this.pid ?? 'unavailable'} exitCode=${this.exit?.code ?? 'none'} signal=${this.exit?.signal ?? 'none'} shutdownRequested=${!!this.shutdown}${this.shutdown ? ` (${this.shutdown})` : ''} stage=${observation.stage} reason=${reason}.${this.exit?.cleanup ? ' Child exit observed during cleanup.' : ''}${location}`
    return { outcome, failed, summary }
  }
}
