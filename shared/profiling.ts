/**
 * browser_profile and browser_performance_metrics: what the server's preflight and the runtime
 * share. Recordings follow r5d-browser's browser_profile (start, stop, status; cpu and trace), with
 * a sampled heap profile (type heap) besides.
 */
export const PROFILE_MODES = ['start', 'stop', 'status'] as const
export const PROFILE_TYPES = ['cpu', 'trace', 'heap'] as const
export type ProfileMode = (typeof PROFILE_MODES)[number]
export type ProfileType = (typeof PROFILE_TYPES)[number]

/** Recording bounds. Durations are wall time from start. */
export const PROFILE_INPUT_LIMITS = Object.freeze({
  minDurationMs: 1_000,
  maxDurationMs: 300_000,
  defaultDurationMs: 60_000,
  minSamplingIntervalUs: 100,
  maxSamplingIntervalUs: 10_000,
  defaultSamplingIntervalUs: 1_000,
})
/** How long a finished recording's result and its file are kept for the agent session that made it. */
export const PROFILE_RETENTION_MS = 30 * 60_000
/**
 * How long browser_profile stop waits for Chrome to deliver what it recorded before it answers
 * collection_in_progress: the runtime runs one operation at a time, so a longer wait would hold every
 * other tool call of the browser (as browser_wait_for's 25 seconds do at most). Collection goes on.
 */
export const PROFILE_STOP_WAIT_MS = 20_000

/** A problem with browser_profile's arguments that the caller can correct, or undefined. */
export function profileInputProblem(input: Readonly<Record<string, unknown>>): string | undefined {
  const mode = input.mode
  if (!PROFILE_MODES.includes(mode as ProfileMode)) return 'mode must be start, stop or status.'
  if (mode === 'start') {
    if (input.recordingId !== undefined) return 'recordingId names a recording for stop or status; start returns a new one, so omit it.'
    const type = input.type ?? 'cpu'
    if (!PROFILE_TYPES.includes(type as ProfileType)) return 'type must be cpu, trace or heap.'
    if (input.samplingIntervalUs !== undefined) {
      if (type !== 'cpu') return 'samplingIntervalUs applies only to type cpu.'
      if (!Number.isInteger(input.samplingIntervalUs) || (input.samplingIntervalUs as number) < PROFILE_INPUT_LIMITS.minSamplingIntervalUs || (input.samplingIntervalUs as number) > PROFILE_INPUT_LIMITS.maxSamplingIntervalUs)
        return `samplingIntervalUs must be an integer from ${PROFILE_INPUT_LIMITS.minSamplingIntervalUs} to ${PROFILE_INPUT_LIMITS.maxSamplingIntervalUs}.`
    }
    if (input.includeCollected !== undefined) {
      if (type !== 'heap') return 'includeCollected applies only to type heap.'
      if (typeof input.includeCollected !== 'boolean') return 'includeCollected must be true or false.'
    }
    if (input.maxDurationMs !== undefined && (!Number.isInteger(input.maxDurationMs) || (input.maxDurationMs as number) < PROFILE_INPUT_LIMITS.minDurationMs || (input.maxDurationMs as number) > PROFILE_INPUT_LIMITS.maxDurationMs))
      return `maxDurationMs must be an integer from ${PROFILE_INPUT_LIMITS.minDurationMs} to ${PROFILE_INPUT_LIMITS.maxDurationMs}.`
    return undefined
  }
  for (const name of ['type', 'samplingIntervalUs', 'includeCollected', 'maxDurationMs'])
    if (input[name] !== undefined) return `${name} applies only to mode start; ${mode} takes tabId and optionally recordingId.`
  if (input.recordingId !== undefined && (typeof input.recordingId !== 'string' || !input.recordingId.trim() || input.recordingId.length > 100))
    return 'recordingId must be the recordingId that browser_profile start returned.'
  return undefined
}
