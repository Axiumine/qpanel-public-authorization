import { STATUS_CODES } from 'node:http'

/**
 * The HTTP status of an error that reached the Koa error handler: the `status` of a body-parser or Koa error when it is a
 * client or server error (a whole number from 400 to 599), and 500 for anything else. (A GraphQL error never gets here: Apollo answers it itself.)
 */
export function errorStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status

  // A whole number: `res.statusCode = 450.5` throws a RangeError, and there is no name for it in `STATUS_CODES`.
  return Number.isInteger(status) && (status as number) >= 400 && (status as number) <= 599 ? (status as number) : 500
}

/**
 * The body of that answer: the standard name of the status and nothing else. A body-parser error quotes the text that did not
 * parse and a driver error names hosts and constraints, and neither belongs in a response.
 */
export function errorBody(error: unknown): { message: string } {
  return { message: STATUS_CODES[errorStatus(error)] ?? 'Internal Server Error' }
}
