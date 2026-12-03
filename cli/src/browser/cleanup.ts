/** Attempt every independent cleanup stage, and report failures only afterwards. */
export async function cleanupSteps(steps: Array<[string, () => void | Promise<void>]>) {
  const errors: Error[] = []
  for (const [name, step] of steps) {
    try { await step() } catch (cause) { errors.push(new Error(`${name}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })) }
  }
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('\n'))
}

/** Memoize the promise, not a boolean: concurrent callers must await cleanup. */
export function onceAsync(action: () => Promise<void>) {
  let result: Promise<void> | undefined
  return () => result ??= Promise.resolve().then(action)
}
