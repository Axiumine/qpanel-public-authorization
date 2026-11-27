/**
 * What goes to the log about a failure: its name and message, one line, never a stack and never an attached object. The
 * drivers' messages name hosts and constraints, not secrets; a value a caller put in an error could be one, so no code of this
 * service puts one there.
 */
export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'a value that is not an Error was thrown'
}

/** One line on stderr: what was being done, and what failed. */
export function logError(what: string, error: unknown): void {
  console.error(`${what}: ${describeError(error)}`)
}
