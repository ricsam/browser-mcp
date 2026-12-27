/**
 * Exit codes. They follow the outcome a Browser MCP result reports (_meta "dev.r5d/outcome"):
 * a refusal before admission means nothing reached the page, an unknown outcome means the
 * action may have taken effect.
 */
export const EXIT = {
  /** The call completed. */
  ok: 0,
  /** The call completed and failed (isError): the browser or server reported a definite failure. */
  failed: 1,
  /** The command line or the connection settings are wrong; nothing was sent. */
  usage: 2,
  /** Refused before anything was dispatched: correct the call and run it again. */
  refused: 3,
  /** Unknown outcome: the action may have taken effect, so never repeat it blindly. */
  unknown: 4,
  /** Interrupted (Ctrl-C) while waiting for a result. */
  interrupted: 130,
} as const

/** A mistake on the command line or in the connection settings. */
export class UsageError extends Error {}

/** Nothing was done: the server refused the request, or it never reached the server. */
export class RefusedError extends Error {}

/**
 * No result arrived for a request that reached, or may have reached, the server. For a call that
 * can change the page the outcome is then unknown; for a read it only failed.
 */
export class NoResultError extends Error {
  constructor(message: string, readonly mayHaveTakenEffect: boolean, readonly interrupted = false) { super(message) }
}

export function exitCodeOf(error: unknown): number {
  if (error instanceof UsageError) return EXIT.usage
  if (error instanceof RefusedError) return EXIT.refused
  if (error instanceof NoResultError) return error.interrupted ? EXIT.interrupted : error.mayHaveTakenEffect ? EXIT.unknown : EXIT.failed
  return EXIT.failed
}
