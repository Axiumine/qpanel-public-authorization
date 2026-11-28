import { captureException } from '@sentry/node'

/**
 * What goes to the log about a failure: its name and message, one line, never a stack and never an attached object. The
 * drivers' messages name hosts and constraints, not secrets; a value a caller put in an error could be one, so no code of this
 * service puts one there.
 */
export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'a value that is not an Error was thrown'
}

/**
 * The one place an unexpected failure is reported: one line on stderr, what was being done and what failed, and the error to
 * Sentry. An expected refusal (a 4xx) never comes here.
 *
 * ⚠️ **Only the error goes to Sentry**: no tag, no extra, nothing of the request; qpanel-common's `beforeSend` scrubs what it
 * says (`observability.mts`). Without a `DSN` the SDK is never started and the capture does nothing.
 */
export function logError(what: string, error: unknown): void {
  console.error(`${what}: ${describeError(error)}`)
  captureException(error)
}
