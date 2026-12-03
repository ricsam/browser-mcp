import fs from 'node:fs'
import type { RuntimeAccess, RuntimePlugin } from '../runtime/plugins'
import { RuntimeFault } from '../runtime/failures'
import { profileInputProblem, type ProfileType } from '../../../shared/profiling'
import { BrowserProfiler, type ProfileFiles } from './profiler'
import { PerformanceMetrics } from './metrics'

/**
 * browser_profile (operation profile) and browser_performance_metrics (performance_metrics): recordings
 * and counters of one tab over CDP sessions of their own, which never read or change the page's
 * document. Recordings' files are kept by the data store as downloads of the agent session (files).
 */
export function createProfilingPlugin(access: RuntimeAccess, options: { directory: string; files: ProfileFiles }): RuntimePlugin {
  fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 })
  const profiler = new BrowserProfiler(options.directory, options.files)
  const metrics = new PerformanceMetrics()
  const invalid = (problem: string) => new RuntimeFault('invalid_browser_input', 'Correct the arguments and call again. Nothing was started or changed.', true, { problem }, true)
  return {
    operations: ['profile', 'performance_metrics'],
    async execute(op, args, scope) {
      if (typeof args.tabId !== 'string') throw invalid('tabId is required: the tabId returned by browser_list_tabs or browser_open_tab.')
      const tabId = args.tabId
      if (op === 'profile') {
        const problem = profileInputProblem(args)
        if (problem) throw invalid(problem)
        const recordingId = typeof args.recordingId === 'string' ? args.recordingId : undefined
        if (args.mode === 'status') return { tabId, ...profiler.status(tabId, scope, recordingId) }
        if (args.mode === 'stop') return { tabId, ...(await profiler.stop(tabId, scope, recordingId)) }
        const page = await access.tabPage(tabId, scope)
        return {
          tabId,
          ...(await profiler.start({
            tabId,
            type: (args.type ?? 'cpu') as ProfileType,
            samplingIntervalUs: typeof args.samplingIntervalUs === 'number' ? args.samplingIntervalUs : undefined,
            includeCollected: args.includeCollected === true,
            maxDurationMs: typeof args.maxDurationMs === 'number' ? args.maxDurationMs : undefined,
          }, page, scope)),
        }
      }
      if (op === 'performance_metrics') {
        if (args.gc !== undefined && typeof args.gc !== 'boolean') throw invalid('gc must be true or false.')
        const page = await access.tabPage(tabId, scope)
        return { tabId, ...(await metrics.snapshot(tabId, page, scope, args.gc === true)), untrusted: true }
      }
      throw new Error('Unsupported profiling operation')
    },
    describe() {
      return {
        profiling: BrowserProfiler.capabilities(),
        performanceMetrics: { supported: true, groups: ['memory', 'dom', 'work'], comparesWith: 'this agent session\'s previous snapshot of the tab', garbageCollection: 'gc: true collects garbage first' },
      }
    },
    onTabClose(tabId) { profiler.tabClosed(tabId); metrics.tabClosed(tabId) },
    onHandoff(tabId, scope) { profiler.tabHandedOff(tabId, scope) },
    onSessionEnd(scope) { profiler.sessionEnded(scope); metrics.sessionEnded(scope) },
    onDisconnect() { profiler.disconnected(); metrics.disconnected() },
  }
}
