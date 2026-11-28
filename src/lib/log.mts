import { captureException } from '@sentry/node'

const NOT_AN_ERROR = 'a value that is not an Error was thrown'

/**
 * What goes to the log about a failure: its name and message, one line, never a stack and never an attached object. The
 * drivers' messages name hosts and constraints, not secrets; a value a caller put in an error could be one, so no code of this
 * service puts one there.
 */
export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : NOT_AN_ERROR
}

/** What an error nothing caught says in the log: its name and its code. Where it came from is unknown, so its message may hold anything. */
function nameAndCode(error: unknown): string {
  if (!(error instanceof Error)) return NOT_AN_ERROR

  const { code } = error as NodeJS.ErrnoException

  return typeof code === 'string' ? `${error.name} (${code})` : error.name
}

/**
 * Where an unexpected failure is reported: one line on stderr, what was being done and what failed, and the error to Sentry. An
 * expected refusal (a 4xx) never comes here.
 *
 * ⚠️ **Only the error goes to Sentry**: no tag, no extra, nothing of the request, and `withholdText` (`observability.mts`) takes
 * every word out of the event before it leaves. Without a `DSN` the SDK is never started and the capture does nothing.
 */
export function logError(what: string, error: unknown): void {
  console.error(`${what}: ${describeError(error)}`)
  captureException(error)
}

/** `logError` for an error nothing caught (`watchUncaught`): its line holds the name and the code, nothing it says. */
export function logUncaught(error: unknown): void {
  console.error(`Uncaught error: ${nameAndCode(error)}`)
  captureException(error)
}
